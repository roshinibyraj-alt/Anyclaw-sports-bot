'use strict';
const { PaperOrderEngine } = require('./perps-paper-orders');
const { executePending, roundDown, normalizeBook } = require('./perps-grid-execution');
const LEGACY_STRATEGY_ID = 'independent-btc-eth-compound-grid-v2';
const HISTORY_RESET_REQUEST_ID = 'fixed-anchor-adverse-adds-20261130-v1';
const STRATEGY = Object.freeze({
  id: 'independent-btc-eth-compound-grid-v3', name: 'BTC long / ETH short · Compounding maker grid',
  mode: 'PAPER ONLY', leverage: 10, stepPercent: .3, preArmFraction: .5,
  targetProfitPercent: 1, adjustmentUnits: 2,
  anchorPolicy: 'Fixed initial weighted fill per cycle; never average entry or last trade.',
  addPolicy: 'BTC long: below anchor only. ETH short: above anchor only. Each level is 0.30% of the fixed anchor.',
  initialUnits: { BTC: 30, ETH: 20 },
  levelPolicy: 'Fixed original-fill anchored 0.3% levels, armed halfway to each level but filled only at that level or better. BTC adds only below its anchor and reduces only above; ETH short adds only above its anchor and reduces only below. Average entry and pullbacks on the favourable side never move the anchor or trigger adds. Grid orders use post-only limits; partial fills wait for completion during normal trading. The net 1% reset overrides that wait: cancel every unfilled grid balance, close both legs, then reopen at fresh anchors with compounded equity and fixed unit counts.',
});
function fresh(leg, now) { return Number.isFinite(leg.mark) && leg.mark > 0 && leg.markAt <= now && now - leg.markAt <= 15000; }
function initialState(now) {
  return {
    schemaVersion: 1, strategyId: STRATEGY.id, gridModelVersion: 2, historyResetRequestId: HISTORY_RESET_REQUEST_ID, createdAt: now, updatedAt: now,
    status: 'starting', statusMessage: 'Waiting for public Perps metadata and live prices.',
    cycle: { number: 1, phase: 'opening', startEquity: 5000, targetPercent: 1,
      unitValue: 50, startedAt: now, resetCount: 0, targetReachedAt: null },
    account: { startingCapital: 5000, cash: 5000, realizedPnl: 0, fees: 0, fundingPnl: 0,
      peakEquity: 5000, maxDrawdown: 0 },
    legs: ['BTC', 'ETH'].map((symbol, index) => ({
      symbol, direction: index ? 'SHORT' : 'LONG', instrumentId: index ? 7 : 6,
      initialUnits: index ? 20 : 30, quantity: 0, entryPrice: null, originalEntry: null,
      initialized: false, closedPermanently: false, mark: null, markAt: null,
      levels: {}, pending: null, decision: 'Waiting to open initial allocation.',
    })),
    positions: [], trades: [], events: [], equityCurve: [{ at: now, equity: 5000 }],
    instruments: {}, tradeCounter: 0, halted: false,
    execution: { configuredLeverage: 10, latencyMs: 500, feeSchedule: [], feeEstimates: {}, feesUpdatedAt: null,
      fundingNote: 'Estimated hourly settlements using the last public rate and observed mark. Missed hours use last-known inputs and are explicitly flagged; not an exact exchange funding ledger.',
      liquidationNote: 'Cross-margin paper model. Maintenance = notional × 0.5 / market maximum leverage. A breach conservatively unwinds both sides at available books with published liquidation fees; exchange partial recovery, insurance and ADL are not reproduced.' },
  };
}
class PerpsGridBot {
  constructor({ api, store = null, clock = Date.now } = {}) {
    this.api = api; this.store = store; this.clock = clock; this.state = initialState(clock());
    this.persistenceError = null; this.lastSavedAt = null; this.busy = false;
    this.feeEngine = new PaperOrderEngine(this);
  }
  event(type, message) {
    const last = this.state.events[0];
    if (last?.type === type && last.message === message) return;
    this.state.events.unshift({ timestamp: this.clock(), type, message });
    this.state.events.length = Math.min(150, this.state.events.length);
  }
  async initialize() {
    const saved = await this.store?.load();
    if (saved) {
      if (![STRATEGY.id, LEGACY_STRATEGY_ID].includes(saved.strategyId))
        throw new Error('Independent strategy ledger mismatch: refusing to import copy history.');
      if(saved.historyResetRequestId !== HISTORY_RESET_REQUEST_ID){
        if(typeof this.store.archive !== 'function')throw new Error('Cannot reset paper history without archiving the previous ledger.');
        const archivePath=await this.store.archive();
        this.state=initialState(this.clock());
        this.state.historyReset={requestId:HISTORY_RESET_REQUEST_ID,at:this.clock(),archived:true,
          archiveName:require('node:path').basename(archivePath),previousTradeCount:saved.trades.length};
        this.event('HISTORY_RESET','Archived the previous paper ledger and started a fresh $5,000 fixed-anchor BTC/ETH account.');
      }else{
        this.migrateGridModel(saved);
        this.validate(saved); this.state = saved;
        this.state.status = 'starting'; this.state.statusMessage = 'Restored independent positions and used levels; refreshing live prices.';
      }
    }
    await this.persist();
  }
  migrateGridModel(saved) {
    if (saved.strategyId === STRATEGY.id && saved.gridModelVersion === 2) return;
    for (const leg of saved.legs || []) {
      leg.legacyLevels ||= [];
      const oldLevels = Object.values(leg.levels || {});
      const pendingLevel = leg.pending?.level;
      leg.levels = {};
      for (const level of oldLevels) {
        if (pendingLevel != null && String(level.level) === String(pendingLevel)) {
          leg.levels[String(level.level)] = level;
          if (leg.pending) leg.pending.legacyGridOrder = true;
        } else {
          leg.legacyLevels.push({ ...level, status: 'LEGACY' });
        }
      }
      if (leg.pending?.level != null && !leg.levels[String(leg.pending.level)]) {
        leg.levels[String(leg.pending.level)] = {
          level: leg.pending.level, action: leg.pending.kind, status: 'PENDING',
          at: leg.pending.createdAt, filledNotional: leg.pending.filledNotional || 0,
        };
        leg.pending.legacyGridOrder = true;
      }
      // Finish any pre-upgrade order with its original taker semantics.
      if (leg.pending && !leg.pending.orderType) leg.pending.orderType = 'TAKER';
    }
    saved.strategyId = STRATEGY.id;
    saved.gridModelVersion = 2;
    saved.events ||= [];
    saved.events.unshift({ timestamp: this.clock(), type: 'GRID_MODEL_UPDATED',
      message: 'Grid rules upgraded to 0.30% post-only limits; existing positions, fills, cycle and cash were preserved.' });
    saved.events.length = Math.min(150, saved.events.length);
  }
  validate(s) {
    if (!Array.isArray(s.legs) || s.legs.length !== 2 || !Array.isArray(s.trades)
      || s.account?.startingCapital !== 5000 || !Number.isFinite(s.account.cash)
      || !Array.isArray(s.equityCurve) || !Number.isFinite(s.tradeCounter)
      || s.gridModelVersion !== 2
      || !s.cycle || !Number.isFinite(s.cycle.startEquity) || !(s.cycle.startEquity > 0)
      || !['opening','active','target_waiting','closing','reopening','reopening_recovery'].includes(s.cycle.phase)
      || !Number.isFinite(s.cycle.unitValue) || s.cycle.unitValue < 0)
      throw new Error('Invalid independent paper ledger');
    const expected = ['BTC','ETH'];
    for (const [i, l] of s.legs.entries()) {
      if (l.symbol !== expected[i] || l.direction !== (i ? 'SHORT' : 'LONG') || l.instrumentId !== (i ? 7 : 6)
        || !Number.isFinite(l.quantity) || l.quantity < 0 || !l.levels
        || (l.quantity > 0 && !(l.entryPrice > 0))
        || (l.initialized && !(l.originalEntry > 0))
        || (l.closedPermanently && l.quantity > 0)) throw new Error('Invalid independent leg');
      if (l.pending && (!(l.pending.notionalRemaining >= 0) || !Number.isFinite(l.pending.createdAt)))
        throw new Error('Invalid pending adjustment');
    }
    const fees = s.trades.reduce((a,t) => a+t.fee,0), pnl = s.trades.reduce((a,t) => a+t.realizedPnl,0);
    if (new Set(s.trades.map(t=>t.id)).size!==s.trades.length
      || s.trades.some(t=>!['BTC','ETH'].includes(t.symbol) || !['BUY','SELL'].includes(t.side)
        || !(t.quantity>0) || !(t.price>0) || !Number.isFinite(t.fee) || !Number.isFinite(t.realizedPnl)))
      throw new Error('Invalid or duplicated independent fills');
    for (const l of s.legs) {
      const signed=s.trades.filter(t=>t.symbol===l.symbol)
        .reduce((sum,t)=>sum+(t.side==='BUY'?1:-1)*t.quantity,0);
      if (Math.abs(signed-l.quantity*(l.direction==='LONG'?1:-1))>1e-7)
        throw new Error('Independent position quantity reconciliation failed');
    }
    if (!Number.isFinite(fees+pnl+s.account.fundingPnl)
      || Math.abs(fees-s.account.fees)>.0001 || Math.abs(pnl-s.account.realizedPnl)>.0001
      || Math.abs(5000+pnl-fees+s.account.fundingPnl-s.account.cash)>.0001)
      throw new Error('Independent ledger cash reconciliation failed');
  }
  reserve(pending) {
    return pending && ['OPEN','ADD'].includes(pending.kind)
      ? pending.notionalRemaining * (1 / STRATEGY.leverage + .001) : 0;
  }
  account() {
    const base = this.state.account, now = this.clock();
    const unpricedSymbols = this.state.legs.filter(l => l.quantity > 0 && !fresh(l, now)).map(l => l.symbol);
    const known = !unpricedSymbols.length;
    let floatingPnl = 0, openNotional = 0, maintenanceMargin = 0;
    for (const l of this.state.legs) {
      if (!l.quantity || !fresh(l,now)) continue;
      floatingPnl += l.quantity * (l.direction === 'LONG' ? 1 : -1) * (l.mark-l.entryPrice);
      const notional = l.quantity*l.mark; openNotional += notional;
      maintenanceMargin += notional*.5/Number(this.state.instruments[String(l.instrumentId)]?.maxLeverage || 50);
    }
    const equity = known ? base.cash+floatingPnl : null;
    const initialMargin = known ? openNotional/STRATEGY.leverage : null;
    const pendingOrderMargin = this.state.legs.reduce((sum,l) => sum+this.reserve(l.pending),0);
    const cycleNetPnl = known ? equity-this.state.cycle.startEquity : null;
    const cycleTargetAmount = this.state.cycle.startEquity*this.state.cycle.targetPercent/100;
    return { ...base, equityKnown: known, unpricedSymbols, floatingPnl: known ? floatingPnl : null,
      equity, openNotional: known ? openNotional : null, initialMargin, maintenanceMargin: known ? maintenanceMargin : null,
      pendingOrderMargin, freeMargin: known ? equity-initialMargin-pendingOrderMargin : null,
      unitValue: known ? Math.max(0,equity)/100 : null, cycleNetPnl,
      cycleTargetAmount, cycleTargetPercent: this.state.cycle.targetPercent };
  }
  queue(leg, kind, level = null) {
    if(['ADD','REDUCE'].includes(kind)&&!this.gridLevelAllowed(leg,kind,level)){
      leg.decision='Rejected grid action: adds require an adverse fixed-anchor level; reductions require a favourable level.';
      return false;
    }
    const a = this.account(), reducing = ['REDUCE','CYCLE_CLOSE','LIQUIDATE'].includes(kind);
    const instrument = this.state.instruments[String(leg.instrumentId)];
    const orderType = ['ADD','REDUCE'].includes(kind) ? 'POST_ONLY_LIMIT' : 'TAKER';
    const units = kind === 'OPEN' ? leg.initialUnits
      : ['ADD','REDUCE'].includes(kind) ? STRATEGY.adjustmentUnits : null;
    const unitValue = kind === 'OPEN' ? this.state.cycle.unitValue : a.unitValue;
    const nominal = ['CYCLE_CLOSE','LIQUIDATE'].includes(kind)
      ? leg.quantity*leg.mark : units*unitValue*STRATEGY.leverage;
    if (!instrument || (!reducing && (!a.equityKnown || a.equity <= 0))) return false;
    const rate = this.feeEngine.feeRate(instrument,'TAKER');
    if (!reducing && a.freeMargin < nominal*(1/STRATEGY.leverage+Math.max(.001,rate))) {
      leg.decision = 'Addition skipped: insufficient margin; retry if margin frees.'; return false;
    }
    const triggerPrice = level == null ? leg.mark : this.levelPrice(leg,level);
    const quantityPrice = orderType === 'POST_ONLY_LIMIT' ? triggerPrice : leg.mark;
    const quantity = reducing ? Math.min(leg.quantity, roundDown(nominal/quantityPrice,instrument.quantityDecimals)) : null;
    if ((reducing ? quantity*leg.mark : nominal) < Number(instrument.minNotional) && kind !== 'LIQUIDATE') {
      // An entire reduce-only residual is allowed; never create an opposite position.
      if (!(reducing && leg.quantity*leg.mark < Number(instrument.minNotional))) {
        leg.decision = 'Adjustment below exchange minimum notional.'; return false;
      }
    }
    const actualQuantity = reducing && quantity >= leg.quantity ? leg.quantity : quantity;
    const gridLimit = orderType === 'POST_ONLY_LIMIT';
    const gridQuantity = gridLimit && !reducing
      ? roundDown(nominal/triggerPrice,instrument.quantityDecimals) : null;
    leg.pending = { kind, level, orderType, createdAt: this.clock(), units, unitValue, equityAtSignal: a.equity,
      quantityRemaining: reducing ? actualQuantity : gridQuantity,
      notionalRemaining: reducing ? actualQuantity*quantityPrice
        : gridLimit ? gridQuantity*triggerPrice : nominal,
      filledNotional: 0, filledQuantity: 0, fillCost: 0, triggerPrice,
      limitPrice: gridLimit ? triggerPrice : null, placedAt: null,
      reason: kind === 'OPEN' ? `Initial ${units} units at ${STRATEGY.leverage}×.`
        : kind === 'LIQUIDATE' ? 'Conservative paper liquidation: cross maintenance-margin breach.'
        : kind === 'CYCLE_CLOSE' ? 'Full portfolio reset after net cycle target; close at available book depth.'
        : `${Math.abs(level)*STRATEGY.stepPercent}% ${level>0?'favourable':'adverse'} grid level; post-only limit armed before the touch to ${kind==='ADD'?'add':'reduce'} ${STRATEGY.adjustmentUnits} current-equity units.` };
    if (level != null) leg.levels[String(level)] = {
      level, price: triggerPrice, action: kind, status: 'PENDING', at: this.clock(), filledNotional: 0,
    };
    leg.decision = gridLimit
      ? `${kind} limit armed at ${triggerPrice}; waiting for a passive post and a full fill.`
      : `${kind} requested; waiting at least 500ms for a later executable book.`;
    this.event('ORDER_REQUESTED', `${leg.symbol}: ${kind} $${leg.pending.notionalRemaining.toFixed(2)} exposure; ${leg.pending.reason}`);
    return true;
  }
  finish(leg, status='DONE') {
    const p = leg.pending;
    if (p.kind === 'OPEN' && p.filledQuantity > 0) {
      leg.initialized = true; leg.originalEntry = p.fillCost/p.filledQuantity;
    }
    if (p.level != null && leg.levels[String(p.level)]) {
      const level = Object.assign(leg.levels[String(p.level)],{status,at:this.clock(),filledNotional:p.filledNotional});
      if (p.legacyGridOrder) {
        leg.legacyLevels ||= [];
        leg.legacyLevels.push({ ...level, status: 'LEGACY' });
        delete leg.levels[String(p.level)];
      }
    }
    leg.decision = `${p.kind} ${status.toLowerCase()}: filled $${p.filledNotional.toFixed(2)} exposure.`;
    this.event('ORDER_COMPLETED',`${leg.symbol}: ${leg.decision}`);
    leg.pending = null;
  }
  levelPrice(leg,level) {
    return leg.originalEntry*(1+(leg.direction==='LONG'?1:-1)*level*STRATEGY.stepPercent/100);
  }
  gridLevelAllowed(leg,kind,level) {
    return Number.isFinite(leg.originalEntry)&&leg.originalEntry>0
      &&Number.isInteger(level)&&(kind==='ADD'?level<0:kind==='REDUCE'&&level>0)
      &&this.levelPrice(leg,level)>0;
  }
  nextLevel(leg,sign) {
    let i=sign;
    while (leg.levels[String(i)]&&leg.levels[String(i)].status!=='CANCELLED_FOR_RESET') i+=sign;
    const price=this.levelPrice(leg,i);
    return price>0 ? {level:i,price,movePercent:i*STRATEGY.stepPercent} : null;
  }
  consider(leg) {
    if (leg.pending || this.state.halted) return;
    if (['opening','reopening','reopening_recovery'].includes(this.state.cycle.phase)) {
      if (!leg.initialized && !leg.closedPermanently) this.queue(leg,'OPEN');
      return;
    }
    if (this.state.cycle.phase !== 'active' || leg.closedPermanently) return;
    if (!leg.initialized) { this.queue(leg,'OPEN'); return; }
    const a=this.account();
    if (!a.equityKnown || !(a.equity>0)) {leg.decision='Waiting for both fresh marks before equity-based sizing.';return;}
    const move=(leg.direction==='LONG'?1:-1)*(leg.mark/leg.originalEntry-1);
    const sign=move>=0?1:-1;
    const next=this.nextLevel(leg,sign);
    const armAt=next?(Math.abs(next.level)-STRATEGY.preArmFraction)*STRATEGY.stepPercent/100:Infinity;
    if (next && Math.abs(move)+1e-10>=armAt)
      this.queue(leg,sign>0?'REDUCE':'ADD',next.level);
    else leg.decision=`Waiting to arm the next ${STRATEGY.stepPercent}% post-only grid level.`;
  }
  async refreshMetadata() {
    const [rows,fees]=await Promise.all([this.api.instruments(),this.api.fees()]);
    if (!Array.isArray(rows) || !Array.isArray(fees.fee_schedule)) throw new Error('Public metadata or fees unavailable');
    for (const l of this.state.legs) {
      const m=rows.find(x=>Number(x.instrument_id)===l.instrumentId);
      if (!m || m.symbol!==l.symbol+'-USD' || m.close_only || m.post_only || Number(m.max_leverage)<STRATEGY.leverage
        || !Number.isInteger(m.quantity_decimals) || !(Number(m.min_notional)>0)
        || !(Number(m.liquidation_fee)>=0)) throw new Error(`BTC/ETH instrument is unavailable or does not support ${STRATEGY.leverage}× taker orders`);
      this.state.instruments[String(l.instrumentId)]={id:l.instrumentId,symbol:m.symbol,
        quantityDecimals:m.quantity_decimals,minNotional:Number(m.min_notional),maxLeverage:Number(m.max_leverage),
        category:m.category,feeOverride:m.fee_override||null,riskTiers:m.risk_tiers||[],liquidationFee:Number(m.liquidation_fee)};
    }
    this.state.execution.feeSchedule=fees.fee_schedule;this.state.execution.feesUpdatedAt=this.clock();
  }
  updateTickers(rows) {
    if (!Array.isArray(rows)) throw new Error('Public mark prices unavailable');
    const now=this.clock();
    for (const l of this.state.legs) {
      const t=rows.find(x=>Number(x.instrument_id)===l.instrumentId);
      const mark=Number(t?.mark_price),at=Number(t?.timestamp);
      if (!(mark>0) || !Number.isFinite(mark) || !Number.isFinite(at) || at>now || now-at>15000)
        throw new Error(`${l.symbol}: stale, future or missing mark; trading paused`);
    }
    for (const l of this.state.legs) {
      const t=rows.find(x=>Number(x.instrument_id)===l.instrumentId);
      const previous=l.fundingQuote, mark=Number(t.mark_price);
      if (previous && previous.deadline<=now && previous.deadline>(l.lastFundingAt||0)) {
        const hours=Math.floor((now-previous.deadline)/3600000)+1;
        const payment=-(l.direction==='LONG'?1:-1)*l.quantity*mark*previous.rate*hours;
        this.state.account.cash+=payment;this.state.account.fundingPnl+=payment;
        l.lastFundingAt=previous.deadline+(hours-1)*3600000;
        this.event('FUNDING_ESTIMATE',`${l.symbol}: estimated hourly funding ${payment.toFixed(4)} USD${hours>1?' using last-known rate across missed hours':''}.`);
      }
      const rate=Number(t.funding_rate),deadline=Number(t.next_funding);
      if (!Number.isFinite(rate) || Math.abs(rate)>.04 || !Number.isFinite(deadline) || deadline<=now)
        throw new Error(`${l.symbol}: current public hourly funding quote unavailable`);
      l.fundingQuote={rate,deadline,at:Number(t.timestamp)};
      l.mark=mark;l.markAt=Number(t.timestamp);
    }
  }
  async projectedCloseEquity() {
    const a=this.account();
    if(!a.equityKnown)return null;
    let projected=a.equity;
    for(const leg of this.state.legs){
      if(!(leg.quantity>0))continue;
      const instrument=this.state.instruments[String(leg.instrumentId)];
      if(!instrument||!fresh(leg,this.clock()))return null;
      const book=normalizeBook(await this.api.book(leg.instrumentId),leg.instrumentId,this.clock());
      if(book.at<leg.markAt)return null;
      const side=leg.direction==='LONG'?'bids':'asks';
      const old=leg.consumedBook||{at:0,bids:{},asks:{}};
      let remaining=leg.quantity,exitNotional=0;
      for(const level of book[side]){
        const previous=old[side]?.[level.price];
        const available=book.at===old.at
          ? Math.min(level.quantity,previous?.available??level.quantity)
          : previous
            ? Math.min(level.quantity,previous.available+Math.max(0,level.quantity-previous.seen))
            : level.quantity;
        const quantity=Math.min(remaining,available);
        exitNotional+=quantity*level.price;
        remaining-=quantity;
        if(remaining<10**-instrument.quantityDecimals)break;
      }
      if(remaining>=10**-instrument.quantityDecimals)return null;
      const closeFee=exitNotional*this.feeEngine.feeRate(instrument,'TAKER');
      const direction=leg.direction==='LONG'?1:-1;
      projected+=direction*(exitNotional-leg.quantity*leg.mark)-closeFee;
    }
    return projected;
  }
  resetLegForReopen(leg) {
    leg.initialized=false;leg.closedPermanently=false;leg.entryPrice=null;leg.originalEntry=null;
    leg.levels={};leg.pending=null;leg.decision='Waiting for fresh cycle allocation.';
  }
  advanceCycle() {
    const cycle=this.state.cycle;
    if(cycle.phase==='closing'&&this.state.legs.every(l=>l.quantity<=1e-8&&!l.pending)){
      const equity=this.account().equity;
      if(!Number.isFinite(equity))return;
      const target=cycle.startEquity*cycle.targetPercent/100;
      const net=equity-cycle.startEquity;
      const reached=net+1e-8>=target;
      if(reached){
        cycle.number+=1;cycle.resetCount+=1;cycle.startEquity=equity;
        cycle.unitValue=Math.max(0,equity)/100;cycle.lastResetAt=this.clock();
        cycle.lastResetNetPnl=net;cycle.phase='reopening';
        this.event('CYCLE_RESET_COMPLETED',`Cycle ${cycle.number-1} closed at net +$${net.toFixed(2)} after fees and funding; cycle ${cycle.number} is reopening with compounded equity.`);
      }else{
        cycle.unitValue=Math.max(0,equity)/100;cycle.phase='reopening_recovery';
        this.event('CYCLE_TARGET_RECHECK',`Close fills left net cycle P&L at $${net.toFixed(2)}, below the $${target.toFixed(2)} target; positions are reopening and the same target remains active.`);
      }
      for(const leg of this.state.legs)this.resetLegForReopen(leg);
    }
    if(['opening','reopening','reopening_recovery'].includes(cycle.phase)
      &&this.state.legs.every(l=>l.initialized&&l.quantity>0&&!l.pending)){
      const previous=cycle.phase;
      cycle.phase='active';cycle.startedAt=this.clock();cycle.targetReachedAt=null;
      this.event('CYCLE_OPENED',previous==='opening'
        ?`Initial BTC/ETH grid opened; net cycle target is $${(cycle.startEquity*cycle.targetPercent/100).toFixed(2)}.`
        :`Both legs reopened at fresh fill anchors; next net target is $${(cycle.startEquity*cycle.targetPercent/100).toFixed(2)}.`);
    }
  }
  async maybeBeginCycleReset() {
    const cycle=this.state.cycle;
    if(!['active','target_waiting'].includes(cycle.phase)||this.state.halted)return;
    const a=this.account();
    if(!a.equityKnown)return;
    if(a.cycleNetPnl<a.cycleTargetAmount){
      if(cycle.phase==='target_waiting'){
        cycle.phase='active';
        this.event('CYCLE_TARGET_WITHDRAWN','Net cycle P&L fell below the 1% target before close costs were covered; grid activity resumed.');
      }
      return;
    }
    if(cycle.phase==='active'){
      cycle.phase='target_waiting';
      this.event('CYCLE_TARGET_WAITING','Net cycle target reached; cancelling all remaining grid limits, including partial-fill balances, before closing both positions.');
    }
    for(const leg of this.state.legs){
      const pending=leg.pending;
      if(!pending||!['ADD','REDUCE'].includes(pending.kind)||pending.level==null)continue;
      const level=leg.levels[String(pending.level)]||{
        level:pending.level,action:pending.kind,at:pending.createdAt,filledNotional:0,
      };
      Object.assign(level,{status:'CANCELLED_FOR_RESET',at:this.clock(),
        filledNotional:Number(pending.filledNotional||0)});
      leg.levels[String(pending.level)]=level;
      leg.pending=null;
      leg.decision='Remaining grid limit cancelled; prioritizing the 1% full-cycle close.';
      this.event('GRID_ORDER_CANCELLED_FOR_RESET',
        `${leg.symbol}: cancelled remaining ${pending.orderType||'grid'} order at level ${pending.level} for the 1% cycle reset; retained ${Number(pending.filledQuantity||0)} already-filled quantity in the position to close.`);
    }
    if(this.state.legs.some(l=>l.pending))return;
    const projected=await this.projectedCloseEquity();
    if(!Number.isFinite(projected)||projected-cycle.startEquity<a.cycleTargetAmount)return;
    cycle.phase='closing';cycle.targetReachedAt=this.clock();
    cycle.projectedNetPnl=projected-cycle.startEquity;
    this.event('CYCLE_TARGET_REACHED',`Projected close value is net +$${cycle.projectedNetPnl.toFixed(2)} after estimated exit fees and funding; closing both legs.`);
    for(const leg of this.state.legs){
      if(leg.quantity>0)this.queue(leg,'CYCLE_CLOSE');
      else leg.closedPermanently=true;
    }
  }
  async tick() {
    if(this.busy)return;this.busy=true;
    try {
      // Never continue to trade on an unsaved ledger.
      if(this.persistenceError)await this.persist();
      if(!this.state.execution.feesUpdatedAt || this.clock()-this.state.execution.feesUpdatedAt>3600000) await this.refreshMetadata();
      this.updateTickers(await this.api.tickers());
      const a=this.account();
      if(a.equityKnown && a.openNotional>0 && a.equity<a.maintenanceMargin && !this.state.halted) {
        this.state.halted=true;this.event('MAINTENANCE_BREACH','Paper maintenance margin breached; conservative liquidation, no further additions.');
        for(const l of this.state.legs){
          if(l.pending?.level!=null)l.levels[String(l.pending.level)].status='CANCELLED';
          l.pending=null;if(l.quantity>0)this.queue(l,'LIQUIDATE');
        }
      }
      // Profit resets take priority over filling any further grid-order balances.
      await this.maybeBeginCycleReset();
      // Reductions execute first, allowing margin they release to fund later additions.
      const ordered=[...this.state.legs].sort((a,b)=>Number(['REDUCE','CYCLE_CLOSE','LIQUIDATE'].includes(b.pending?.kind))-Number(['REDUCE','CYCLE_CLOSE','LIQUIDATE'].includes(a.pending?.kind)));
      for(const l of ordered)if(l.pending)await executePending(this,l);
      this.advanceCycle();
      if(this.state.cycle.phase==='closing'){
        for(const l of this.state.legs)if(l.quantity>0&&!l.pending)this.queue(l,'CYCLE_CLOSE');
      }else{
        await this.maybeBeginCycleReset();
      }
      for(const l of this.state.legs)this.consider(l);
      this.advanceCycle();
      const end=this.account();
      if(end.equityKnown){this.state.account.peakEquity=Math.max(this.state.account.peakEquity,end.equity);
        this.state.account.maxDrawdown=Math.max(this.state.account.maxDrawdown,this.state.account.peakEquity-end.equity);}
      this.state.status=this.state.halted?'risk_halt':'running';
      this.state.statusMessage=this.state.halted?'Conservative paper liquidation active; strategy will not restart automatically.'
        :`Independent BTC long / ETH short · cycle ${this.state.cycle.number} ${this.state.cycle.phase} · net target $${(this.state.cycle.startEquity*this.state.cycle.targetPercent/100).toFixed(2)}.`;
    }catch(e){this.state.status=this.persistenceError?'persistence_error':'waiting';this.state.statusMessage=e.message;this.event('WAIT',e.message);}
    finally{
      this.state.updatedAt=this.clock();
      const last=this.state.equityCurve.at(-1),equity=this.account().equity;
      if(!last || this.clock()-last.at>=30000 || (equity==null)!==(last.equity==null))
        this.state.equityCurve.push({at:this.clock(),equity});
      // Bound samples, never trade history or used levels.
      if(this.state.equityCurve.length>10000)this.state.equityCurve=this.state.equityCurve.filter((_,i)=>i===0||i%2===1);
      try{await this.persist();}catch(e){this.state.status='persistence_error';this.state.statusMessage=e.message;}
      this.busy=false;
    }
  }
  async persist() {
    if(!this.store)return;
    this.state.positions=this.state.legs.filter(l=>l.quantity>0).map(l=>({symbol:l.symbol,size:l.quantity*(l.direction==='LONG'?1:-1)}));
    try{await this.store.save(this.state);this.persistenceError=null;this.lastSavedAt=this.clock();}
    catch(e){this.persistenceError=e.message;throw e;}
  }
  start(){if(this.timer)return;void this.tick();this.timer=setInterval(()=>void this.tick(),2000);}
  async stopAndFlush(){clearInterval(this.timer);this.timer=null;while(this.busy)await new Promise(r=>setTimeout(r,20));await this.persist();}
  snapshot(){
    const now=this.clock(),a=this.account();
    return{...structuredClone(this.state),strategy:STRATEGY,mode:'PAPER ONLY',now,account:a,
      legs:this.state.legs.map(l=>({...structuredClone(l),
        levels:[...Object.values(l.levels),...(l.legacyLevels||[])],
        size:l.quantity*(l.direction==='LONG'?1:-1),mark:fresh(l,now)?l.mark:null,
        movePercent:fresh(l,now)&&l.originalEntry?(l.direction==='LONG'?1:-1)*(l.mark/l.originalEntry-1)*100:null,
        notional:fresh(l,now)?l.quantity*l.mark:null,margin:fresh(l,now)?l.quantity*l.mark/STRATEGY.leverage:null,
        capitalUnits:fresh(l,now)&&a.unitValue>0?l.quantity*l.mark/STRATEGY.leverage/a.unitValue:null,
        unrealizedPnl:!l.quantity?0:fresh(l,now)?l.quantity*(l.direction==='LONG'?1:-1)*(l.mark-l.entryPrice):null,
        nextFavourable:l.initialized&&!l.closedPermanently?this.nextLevel(l,1):null,
        nextAdverse:l.initialized&&!l.closedPermanently?this.nextLevel(l,-1):null})),
      persistence:{enabled:!!this.store,error:this.persistenceError,lastSavedAt:this.lastSavedAt}};
  }
}
module.exports={PerpsGridBot,STRATEGY,fresh,initialState};
