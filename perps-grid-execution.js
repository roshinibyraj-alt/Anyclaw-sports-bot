'use strict';
const EPS = 1e-8;
const roundDown = (n, decimals) => Math.floor((n + 1e-12) * 10 ** decimals) / 10 ** decimals;

function normalizeBook(raw, id, now) {
  const at = Number(raw.timestamp);
  if (Number(raw.instrument_id) !== id || !Number.isFinite(at) || at > now || now - at > 15000)
    throw new Error('Stale, future or mismatched execution book');
  const result = { at };
  for (const side of ['bids', 'asks']) {
    if (!Array.isArray(raw[side])) throw new Error('Missing book side');
    result[side] = raw[side].map(l => ({
      price: Number(Array.isArray(l) ? l[0] : l.price),
      quantity: Number(Array.isArray(l) ? l[1] : l.quantity),
    }));
    if (result[side].some(l => !Number.isFinite(l.price) || !Number.isFinite(l.quantity)
      || l.price <= 0 || l.quantity < 0)
      || new Set(result[side].map(l => l.price)).size !== result[side].length)
      throw new Error('Invalid or duplicated execution depth');
    result[side].sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
  }
  if (result.bids.length && result.asks.length && result.bids[0].price >= result.asks[0].price)
    throw new Error('Crossed execution book');
  return result;
}

function availableBook(leg, book) {
  leg.consumedBook ||= { at: 0, bids: {}, asks: {} };
  const old = leg.consumedBook;
  if (book.at < old.at) throw new Error('Execution book moved backwards');
  if (book.at > old.at) {
    for (const side of ['bids', 'asks']) {
      const levels = {};
      for (const l of book[side]) {
        const prior = old[side][l.price];
        levels[l.price] = { seen: l.quantity, available: prior
          ? Math.min(l.quantity, prior.available + Math.max(0, l.quantity - prior.seen)) : l.quantity };
      }
      old[side] = levels;
    }
    old.at = book.at;
  }
  return old;
}

async function executePending(bot, leg) {
  const pending = leg.pending, now = bot.clock();
  if (!pending || now - pending.createdAt < 500) return;
  const book = normalizeBook(await bot.api.book(leg.instrumentId), leg.instrumentId, bot.clock());
  if (book.at < pending.createdAt || (pending.lastBookAt && book.at <= pending.lastBookAt)) {
    leg.decision = 'Waiting for a later execution book.'; return;
  }
  const reducing = ['REDUCE', 'CYCLE_CLOSE', 'LIQUIDATE'].includes(pending.kind);
  const passive = pending.orderType === 'POST_ONLY_LIMIT';
  const sign = (leg.direction === 'LONG' ? 1 : -1) * (reducing ? -1 : 1);
  const side = sign > 0 ? 'asks' : 'bids';
  const instrument = bot.state.instruments[String(leg.instrumentId)];
  const leverage = Number(bot.state.execution.configuredLeverage);
  const feeRate = bot.feeEngine.feeRate(instrument, passive ? 'MAKER' : 'TAKER')
    + (pending.kind === 'LIQUIDATE' ? Number(instrument.liquidationFee) : 0);
  if (!(leverage > 0) || !(feeRate > -1 && feeRate < 1)) throw new Error('Invalid leverage or execution fee');
  const consumed = availableBook(leg, book);
  let fillLevels = book[side];
  if (passive) {
    const limit = Number(pending.limitPrice);
    if (!(limit > 0) || !Number.isFinite(limit)) throw new Error('Invalid post-only grid limit price');
    if(!bot.gridLevelAllowed(leg,pending.kind,pending.level)
      ||Math.abs(limit-bot.levelPrice(leg,pending.level))>Math.max(1,limit)*1e-10)
      throw new Error('Rejected grid limit outside its fixed-anchor action level');
    if (!pending.placedAt) {
      const bestBid = book.bids[0]?.price, bestAsk = book.asks[0]?.price;
      const marketable = sign > 0
        ? bestAsk != null && limit >= bestAsk
        : bestBid != null && limit <= bestBid;
      if (bestBid == null || bestAsk == null || marketable) {
        pending.lastBookAt = book.at;
        leg.decision = `Post-only ${sign > 0 ? 'BUY' : 'SELL'} not placed: waiting for a non-marketable book at ${limit}.`;
        return;
      }
      pending.placedAt = now;
      pending.lastBookAt = book.at;
      leg.levels[String(pending.level)].status = 'RESTING';
      leg.decision = `Post-only ${sign > 0 ? 'BUY' : 'SELL'} resting at ${limit}; waiting for a full fill.`;
      bot.event('LIMIT_ORDER_POSTED', `${leg.symbol}: post-only ${sign > 0 ? 'BUY' : 'SELL'} limit at ${limit}; full fill required.`);
      return;
    }
    const priceReached = sign > 0 ? leg.mark <= limit : leg.mark >= limit;
    if (!priceReached) {
      pending.lastBookAt = book.at;
      leg.decision = `Post-only ${sign > 0 ? 'BUY' : 'SELL'} resting at ${limit}; waiting for price and a full fill.`;
      return;
    }
    fillLevels = book[side].filter(level => sign > 0
      ? level.price <= limit + 1e-12
      : level.price >= limit - 1e-12);
  }
  for (const l of fillLevels) {
    const depth = consumed[side][l.price];
    let wanted = reducing ? Math.min(pending.quantityRemaining, leg.quantity)
      : passive ? pending.quantityRemaining : pending.notionalRemaining / l.price;
    wanted = Math.min(wanted, depth.available);
    if (!reducing) {
      const a = bot.account();
      if (!a.equityKnown) break;
      const ownReserve = bot.reserve(pending);
      const free = a.freeMargin + ownReserve;
      const direction = leg.direction === 'LONG' ? 1 : -1;
      const unitRequirement = leg.mark / leverage + l.price * feeRate + direction * (l.price - leg.mark);
      wanted = Math.min(wanted, Math.max(0, free) / Math.max(EPS, unitRequirement));
      const nextNotional = (leg.quantity + wanted) * leg.mark;
      const tiers = instrument.riskTiers || [];
      const tier = tiers.filter(t => nextNotional >= Number(t.lower_bound))
        .sort((a, b) => Number(b.lower_bound) - Number(a.lower_bound))[0];
      if (tier && Number(tier.max_leverage) < leverage) { leg.decision = `Market risk tier rejects ${leverage}× leverage.`; break; }
    }
    const quantity = roundDown(wanted, instrument.quantityDecimals);
    if (!(quantity > 0)) continue;
    const notional = quantity * l.price, fee = notional * feeRate;
    let realizedPnl = 0;
    if (reducing) {
      realizedPnl = quantity * (leg.direction === 'LONG' ? 1 : -1) * (l.price - leg.entryPrice);
      leg.quantity = Math.max(0, leg.quantity - quantity);
      pending.quantityRemaining = Math.max(0, pending.quantityRemaining - quantity);
      pending.notionalRemaining = pending.quantityRemaining * leg.mark;
    } else {
      leg.entryPrice = (leg.quantity * (leg.entryPrice || 0) + notional) / (leg.quantity + quantity);
      leg.quantity += quantity;
      if (passive) {
        pending.quantityRemaining = Math.max(0, pending.quantityRemaining - quantity);
        pending.notionalRemaining = pending.quantityRemaining * pending.limitPrice;
      } else {
        pending.notionalRemaining = Math.max(0, pending.notionalRemaining - notional);
      }
    }
    depth.available = Math.max(0, depth.available - quantity);
    pending.filledNotional += notional; pending.filledQuantity += quantity;
    pending.fillCost += notional;
    bot.state.account.cash += realizedPnl - fee;
    bot.state.account.realizedPnl += realizedPnl; bot.state.account.fees += fee;
    const quantityStep = 10 ** -instrument.quantityDecimals;
    const orderComplete = (reducing || passive)
      ? pending.quantityRemaining < quantityStep
      : pending.notionalRemaining < l.price * quantityStep;
    const positionEffect = ['OPEN','ADD'].includes(pending.kind) ? pending.kind
      : leg.quantity <= EPS ? 'CLOSE' : 'REDUCE';
    bot.state.tradeCounter += 1;
    bot.state.trades.unshift({
      id: `grid-${bot.state.tradeCounter}`, timestamp: bot.clock(), symbol: leg.symbol,
      action: pending.kind, side: sign > 0 ? 'BUY' : 'SELL', quantity, price: l.price, notional,
      fee, realizedPnl, netRealizedPnl: realizedPnl - fee, level: pending.level,
      triggerPrice: pending.triggerPrice, limitPrice: passive ? pending.limitPrice : null,
      unitValue: pending.unitValue, positionDirection: leg.direction, positionEffect,
      fillStatus: orderComplete ? 'FULL_FILL' : 'PARTIAL_FILL',
      equityAtSignal: pending.equityAtSignal, reason: pending.reason,
      liquidity: passive ? 'MAKER' : 'TAKER', orderType: pending.orderType || 'TAKER',
    });
    if (pending.level != null) leg.levels[String(pending.level)].filledNotional = pending.filledNotional;
    if (reducing && leg.quantity <= EPS) {
      leg.quantity = 0; leg.closedPermanently = true;
      bot.event('SIDE_CLOSED', pending.kind === 'CYCLE_CLOSE'
        ? `${leg.symbol}: closed for the full-cycle profit reset.`
        : `${leg.symbol}: fully closed and will not reopen.`);
      break;
    }
    if (orderComplete) break;
  }
  pending.lastBookAt = book.at;
  const quantityStep = 10 ** -instrument.quantityDecimals;
  const remainderSmall = reducing || passive
    ? pending.quantityRemaining < quantityStep
    : pending.notionalRemaining < (book[side][0]?.price || leg.mark) * quantityStep;
  if (remainderSmall || leg.closedPermanently) bot.finish(leg);
  else {
    const remaining = reducing || passive ? pending.quantityRemaining
      : pending.notionalRemaining;
    const units = reducing || passive ? 'units' : 'notional';
    const noMargin = !reducing && bot.account().freeMargin + bot.reserve(pending) < 1;
    const partial = pending.filledQuantity > EPS;
    leg.decision = noMargin
      ? `${partial ? 'Partial' : 'Unfilled'} ${pending.kind} remains open; waiting for margin and a full fill (${remaining.toFixed(5)} ${units} remaining).`
      : `${partial ? 'Partial' : 'Unfilled'} ${pending.kind} remains pending; waiting for a full fill (${remaining.toFixed(5)} ${units} remaining).`;
  }
}

module.exports = { executePending, normalizeBook, roundDown };
