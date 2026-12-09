(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const state = { snapshot: null, stream: null, toastTimer: null, refreshTimer: null };
  const usd = (value, digits = 2) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    const n = Number(value);
    return `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString(undefined, {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    })}`;
  };
  const num = (value, digits = 2) => value !== null && value !== undefined && value !== ""
    && Number.isFinite(Number(value))
    ? Number(value).toLocaleString(undefined, { maximumFractionDigits: digits }) : "—";
  const percent = (value, digits = 2) => value !== null && value !== undefined && value !== ""
    && Number.isFinite(Number(value))
    ? `${(Number(value) * 100).toFixed(digits)}%` : "—";
  const time = (value, seconds = true) => {
    if (!value) return "—";
    const date = new Date(Number(value));
    if (Number.isNaN(date.getTime())) return "—";
    return new Intl.DateTimeFormat(undefined, {
      month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit",
      ...(seconds ? { second: "2-digit" } : {})
    }).format(date);
  };
  const signed = (value) => Number(value) > 0 ? "positive" : Number(value) < 0 ? "negative" : "";
  const safe = (value, fallback = "—") => value === null || value === undefined || value === "" ? fallback : String(value);

  function setText(id, value) {
    const node = $(id);
    if (node) node.textContent = safe(value);
  }

  function setClassValue(id, value) {
    const node = $(id);
    if (!node) return;
    node.classList.remove("positive", "negative");
    const c = signed(value);
    if (c) node.classList.add(c);
  }

  function showToast(message) {
    const toast = $("toast");
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
  }

  function setConnection(mode, label) {
    const node = $("connection");
    node.classList.remove("connected", "disconnected");
    if (mode) node.classList.add(mode);
    node.querySelector("span").textContent = label;
  }

  function renderReset(snapshot) {
    const marker = snapshot.historyReset || {};
    if (marker.archived) {
      setText("reset-title", "Previous paper ledger archived · fresh ledger started");
      const archivedAt = marker.archivedAt ? `Archived ${time(marker.archivedAt, false)}.` : "Previous history retained.";
      const counts = [
        marker.previousOpenPositions != null && Number.isFinite(Number(marker.previousOpenPositions)) ? `${num(marker.previousOpenPositions, 0)} prior positions` : null,
        marker.previousTradeCount != null && Number.isFinite(Number(marker.previousTradeCount)) ? `${num(marker.previousTradeCount, 0)} trades` : null,
        marker.previousRoundCount != null && Number.isFinite(Number(marker.previousRoundCount)) ? `${num(marker.previousRoundCount, 0)} rounds` : null,
      ].filter(Boolean);
      const archiveNote = counts.length ? ` Archived ${counts.join(" · ")}.` : "";
      setText("reset-detail", `${archivedAt}${archiveNote} New paper history starts from the balance shown.`);
    } else {
      setText("reset-title", "Existing paper ledger preserved");
      setText("reset-detail", "This strategy change does not clear the account, trades, or reset marker.");
    }
    setText("reset-balance", usd(snapshot.account?.startingCapital));
  }

  function renderAccount(snapshot) {
    const account = snapshot.account || {};
    setText("equity", usd(account.equity));
    setText("total-pnl", usd(account.totalPnl));
    setText("realized-pnl", usd(account.realizedPnl));
    setText("floating-pnl", usd(account.floatingPnl - (account.estimatedExitFees || 0)));
    setText("fees", usd(account.fees));
    setClassValue("total-pnl", account.totalPnl);
    setClassValue("realized-pnl", account.realizedPnl);
    setClassValue("floating-pnl", account.floatingPnl - (account.estimatedExitFees || 0));
    const estimatedFees = snapshot.execution?.feeStatus === "estimated"
      || Boolean(snapshot.execution?.feeEstimates?.crypto);
    setText("fee-status", estimatedFees ? "crypto taker rate is estimated" : "see fee details below");
    setText("gross-notional", usd(account.openNotional));
    setText("gross-leverage", Number.isFinite(Number(account.grossLeverage))
      ? `${Number(account.grossLeverage).toFixed(2)}×` : "—");
    setText("initial-margin", usd(account.initialMargin));
    setText("free-margin", usd(account.freeMarginEstimate));
    setText("drawdown", percent(account.maxDrawdown));
    const lev = Object.entries(snapshot.market?.instruments || {})
      .map(([asset, row]) => `${asset} ${num(row.maxLeverage, 0)}×`)
      .join(" · ");
    setText("leverage-tier", lev || "Awaiting instrument metadata");
  }

  function renderMode(snapshot) {
    const status = $("bot-status");
    status.textContent = String(snapshot.status || "waiting").replaceAll("_", " ").toUpperCase();
    status.className = `status-chip ${snapshot.status === "running" ? "good" : "waiting"}`;
    setText("mode-pause", snapshot.paused ? "Grid entries paused" : "Grid entries active");
    const button = $("pause-button");
    button.disabled = false;
    button.dataset.action = snapshot.paused ? "resume" : "pause";
    button.textContent = snapshot.paused ? "Resume paper grid" : "Pause paper grid";
    setText("updated-at", `Updated ${time(snapshot.updatedAt || Date.now())}`);
    const lag = snapshot.execution?.latencyMs;
    setText("feed-lag", Number.isFinite(Number(lag)) ? `Mark feed lag ~${num(lag, 0)} ms` : "Feed lag —");
  }

  function renderRisk(snapshot) {
    const risk = snapshot.risk || {};
    const account = snapshot.account || {};
    const capPct = Number(risk.initialMarginUseCapPct);
    const usedPct = Number(risk.marginUsePct);
    const capUsd = Number.isFinite(capPct) && Number(account.equity) > 0
      ? Number(account.equity) * capPct : null;
    setText("risk-limit-chip", `${snapshot.strategy?.marginMode === "CROSS" ? "CROSS MARGIN" : "MARGIN"} · ${Number.isFinite(capPct) ? `${num(capPct * 100, 0)}% MARGIN-USE LIMIT` : "—"}`);
    setText("stress-loss", usd(account.initialMargin));
    setText("stress-cap", usd(capUsd));
    const ratio = Number.isFinite(usedPct) && Number.isFinite(capPct) && capPct > 0
      ? Math.min(1, Math.max(0, usedPct / capPct)) : 0;
    const fill = $("risk-meter-fill");
    fill.style.width = `${ratio * 100}%`;
    fill.classList.toggle("over", Boolean(Number.isFinite(usedPct) && Number.isFinite(capPct) && usedPct > capPct));
    const note = Number.isFinite(usedPct)
      ? `Using ${num(usedPct * 100, 1)}% of equity as initial margin. New entries/adds pause at ${num(capPct * 100, 0)}%; open positions remain managed. This guard does not prevent liquidation.`
      : "Waiting for fresh marks to calculate shared cross-margin use.";
    setText("stress-note", note);

    const estimates = risk.liquidationEstimates || {};
    for (const asset of ["BTC", "ETH"]) {
      const estimate = estimates[asset] || {};
      const prefix = asset.toLowerCase();
      const label = estimate.available
        ? usd(estimate.estimatedPrice, 2)
        : estimate.reason || "Waiting for open position";
      setText(`${prefix}-liq-price`, label);
      const side = estimate.direction || (asset === "BTC" ? "LONG" : "SHORT");
      const adverse = estimate.adverseDirection || (asset === "BTC" ? "DOWN" : "UP");
      const movement = adverse === "DOWN" ? "falls" : "rises";
      const detail = estimate.available
        ? estimate.alreadyAtThreshold
          ? `At modeled threshold now · ${side} · other leg held at current mark`
          : `${side} · if ${asset} ${movement}; other leg held at current mark · ${num(Number(estimate.distancePct) * 100, 1)}% away`
        : "Indicative only; requires fresh marks and an open position.";
      setText(`${prefix}-liq-detail`, detail);
    }
    const model = risk.liquidationModel || {};
    setText("liq-model-note",
      `${model.caveat || "Model estimate only; not a venue-confirmed liquidation price."} ${model.maintenanceProxy || ""}; ${model.liquidationFee || ""}. ${model.scenario || ""}`);
  }

  function renderCurrentAction(snapshot) {
    const round = snapshot.currentRound;
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const signal = snapshot.currentSignal || {};
    const maxAdds = Number(snapshot.strategy?.maxAddsPerLeg || 20);
    const gridAdds = round?.gridAdds || { BTC: 0, ETH: 0 };
    const stateBadge = $("action-state");
    let title = "Waiting for BTC and ETH spot data";
    let copy = "The grid needs fresh Coinbase spot trades and Polymarket Perps marks before seeding.";
    let badge = "WAITING";
    let badgeClass = "waiting";

    if (snapshot.paused) {
      title = positions.length ? "Holding the current grid round" : "New entries are paused";
      copy = positions.length
        ? "The positions stay open; pausing stops new seed entries and grid additions."
        : "The bot will not seed a new BTC/ETH round until entries are resumed.";
      badge = "PAUSED";
      badgeClass = "paused";
    } else if (round && !round.seedComplete) {
      title = "Filling the starting BTC/ETH legs";
      copy = "The bot records actual paper fills and waits for both initial leg sizes before activating grid levels.";
      badge = "SEEDING";
      badgeClass = "ready";
    } else if (round) {
      const recovery = round.recoveryMode;
      title = recovery
        ? (recovery.trailArmed
          ? `${recovery.heavyAsset} recovery trailing TP is active`
          : `${recovery.heavyAsset} reached the five-add recovery rule`)
        : "BTC long / ETH short grid is active";
      const activeTarget = Number(round.targetNetUsd || snapshot.strategy?.roundNetTargetUsd);
      const targetPct = Number(round.targetNetPct);
      const targetDescription = Number.isFinite(targetPct) && targetPct > 0
        ? `${num(targetPct * 100, 1)}% of actual filled margin (${usd(activeTarget)})`
        : `its saved ${usd(activeTarget)} target`;
      copy = recovery
        ? `${recovery.oppositeAsset} opposite leg: ${String(recovery.oppositeCloseStatus || "pending").toLowerCase()} · closed-leg net P&L is excluded from target progress · trail ${recovery.trailArmed ? `armed; stop ${usd(recovery.trailStopPrice)}` : "arms at +0.20% from average"}.`
        : `BTC ${Number(gridAdds.BTC) || 0}/${maxAdds} adverse adds · ETH ${Number(gridAdds.ETH) || 0}/${maxAdds} adverse adds · shared net target ${targetDescription}.`;
      badge = recovery ? "5+ ADD RECOVERY" : "ROUND OPEN";
      badgeClass = "open";
    } else if (signal.ready) {
      title = "Ready to seed the next round";
      copy = "BTC/ETH spot and perps feeds are fresh; the starting pair uses 2% of closed equity total, split across both legs.";
      badge = "READY";
      badgeClass = "ready";
    }
    setText("action-title", title);
    setText("action-copy", copy);
    stateBadge.className = `action-state ${badgeClass}`;
    stateBadge.textContent = badge;

    const btcNext = Number(signal.btcNextAddSpot);
    const ethNext = Number(signal.ethNextAddSpot);
    $("btc-next-add").textContent = Number.isFinite(btcNext) ? usd(btcNext, 2) : round ? `${maxAdds}/${maxAdds} used` : "After seed";
    $("eth-next-add").textContent = Number.isFinite(ethNext) ? usd(ethNext, 2) : round ? `${maxAdds}/${maxAdds} used` : "After seed";
    const btcSpot = Number(signal.btcSpot);
    const ethSpot = Number(signal.ethSpot);
    $("next-add-note").textContent = signal.btcSpot != null && signal.ethSpot != null
      && Number.isFinite(btcSpot) && Number.isFinite(ethSpot)
      ? `Coinbase spot now: BTC ${usd(btcSpot, 2)} · ETH ${usd(ethSpot, 2)}. Levels are fixed from round start.`
      : "Waiting for fresh Coinbase spot prices.";

    const targetCard = $("pair-target-card");
    if (round) {
      const netValue = Number(signal.roundNetPnl);
      const net = signal.roundNetPnl != null && Number.isFinite(netValue) ? netValue : null;
      const progressValue = Number(signal.targetProgressNetPnl);
      const targetProgress = signal.targetProgressNetPnl != null && Number.isFinite(progressValue)
        ? progressValue : net;
      const target = Number(round.targetNetUsd || snapshot.strategy?.roundNetTargetUsd || 0);
      const activeTargetPct = Number(round.targetNetPct);
      setText("pair-target-title", Number.isFinite(activeTargetPct) && activeTargetPct > 0
        ? `${round.recoveryMode ? "Target-eligible net" : "Combined round net"} · ${num(activeTargetPct * 100, 1)}% filled-margin target`
        : `Combined round net · saved ${usd(target)} target`);
      const progress = target > 0 && targetProgress != null
        ? Math.max(0, Math.min(100, targetProgress / target * 100)) : 0;
      setText("pair-net-now", `${usd(targetProgress)} / ${usd(target)}`);
      setText("close-target", usd(target));
      setText("pair-progress-note", round.recoveryMode
        ? `Whole-round estimate ${usd(net)}; closed ${round.recoveryMode.oppositeAsset} net P&L is booked to equity but excluded from target progress.`
        : "One combined result across both legs, after entry fees, funding and estimated exit fees.");
      const progressFill = $("pair-progress-fill");
      progressFill.style.width = `${progress}%`;
      progressFill.parentElement.setAttribute("aria-valuenow", String(Math.round(progress)));
      targetCard.classList.remove("hidden");
    } else {
      setText("pair-target-title", "Combined round net · 4% of filled margin");
      setText("pair-net-now", "No pair open");
      setText("close-target", usd(snapshot.strategy?.roundNetTargetUsd));
      setText("pair-progress-note", "Estimate uses the 2% seed-margin plan; the target scales with actual fills, net of modeled costs.");
      const progressFill = $("pair-progress-fill");
      progressFill.style.width = "0%";
      progressFill.parentElement.setAttribute("aria-valuenow", "0");
      targetCard.classList.add("hidden");
    }
    setText("round-stop", round
      ? `BTC ${Number(gridAdds.BTC) || 0}/${maxAdds} · ETH ${Number(gridAdds.ETH) || 0}/${maxAdds}`
      : `${maxAdds} adds per leg`);
    const target = Number(round?.targetNetUsd || snapshot.strategy?.roundNetTargetUsd);
    const targetPct = round ? Number(round.targetNetPct) : Number(snapshot.strategy?.roundNetTargetPct);
    const targetDescription = Number.isFinite(targetPct) && targetPct > 0
      ? `${num(targetPct * 100, 1)}% of filled margin (${usd(target)})`
      : `the saved ${usd(target)} target`;
    const recovery = round?.recoveryMode;
    setText("action-foot", recovery
      ? `At ${recovery.triggerAdds}+ ${recovery.heavyAsset} adds, the ${recovery.oppositeAsset} leg closes and its net P&L is excluded from target progress. The ${recovery.heavyAsset} trail arms at +0.20% from average entry and exits on a 0.20% pullback from its best favorable mark; it may close before the 4% target. New adds stop after the trail arms. Paper only.`
      : `Both legs close together only when projected net P&L reaches ${targetDescription} after costs. The 80% margin-use guard stops new adds; it is not a liquidation guarantee. Paper only; no live orders are submitted.`);
  }

  function renderMarket(snapshot) {
    const market = snapshot.market || {};
    setText("market-asof", market.asOf
      ? `Coinbase spot + Polymarket Perps · ${time(market.asOf)}`
      : "Waiting for live prices");
    const cards = $("market-cards");
    cards.replaceChildren();
    const assets = market.assets || {};
    const spotRows = market.spot || {};
    const instruments = market.instruments || {};
    for (const asset of ["BTC", "ETH"]) {
      const row = assets[asset];
      const spot = spotRows[asset];
      const meta = instruments[asset];
      if (!row && !spot) continue;
      const card = document.createElement("article");
      card.className = "market-card";
      const top = document.createElement("div");
      top.className = "market-top";
      const identity = document.createElement("div");
      identity.innerHTML = `<span class="asset-icon ${asset.toLowerCase()}">${asset.slice(0, 1)}</span><span><b>${asset}-USD</b><small>Spot trigger · ${spot ? (spot.stale ? "STALE" : "LIVE") : "WAITING"}</small></span>`;
      const price = document.createElement("strong");
      price.className = "market-price mono";
      price.textContent = usd(spot?.price, asset === "BTC" ? 2 : 3);
      top.append(identity, price);
      card.append(top);
      const facts = document.createElement("div");
      facts.className = "market-facts";
      const spotAge = spot?.sourceAt ? Math.max(0, Date.now() - Number(spot.sourceAt)) : null;
      const markAge = row?.markAt ? Math.max(0, Date.now() - Number(row.markAt)) : null;
      facts.innerHTML = `<div><span>Perps mark</span><b>${usd(row?.mark, asset === "BTC" ? 2 : 3)}</b></div><div><span>Funding / hr</span><b>${percent(row?.fundingRate, 4)}</b></div><div><span>Spot trade age</span><b>${spotAge == null ? "—" : `${num(spotAge / 1000, 1)}s`}</b></div><div><span>Perps mark age</span><b>${markAge == null ? "—" : `${num(markAge / 1000, 1)}s`}</b></div><div><span>Max leverage tier</span><b>${num(meta?.maxLeverage, 0)}×</b></div>`;
      card.append(facts);
      cards.append(card);
    }
    if (!cards.children.length) cards.innerHTML = '<div class="empty-card">Waiting for Coinbase spot trades and Polymarket Perps marks…</div>';
  }

  function renderSignal(snapshot) {
    const signal = snapshot.currentSignal || {};
    const active = Boolean(signal.ready);
    const badge = $("signal-badge");
    badge.className = `signal-badge ${active ? "long" : "neutral"}`;
    badge.textContent = active ? (snapshot.currentRound ? "GRID ACTIVE" : "READY") : "WAIT";
    setText("signal-title", active ? "LONG BTC / SHORT ETH" : "Waiting for fresh spot/perps data");
    setText("signal-reason", signal.reason || snapshot.statusMessage || "Waiting for Coinbase spot trades.");
    const round = snapshot.currentRound;
    setText("signal-5m", percent(signal.btcMoveFromSeed, 3));
    setText("signal-15m", percent(signal.ethMoveFromSeed, 3));
    const adds = round?.gridAdds || {};
    const max = Number(snapshot.strategy?.maxAddsPerLeg || 20);
    setText("signal-edge", `${num(adds.BTC || 0, 0)} / ${num(max, 0)}`);
    setText("signal-beta", `${num(adds.ETH || 0, 0)} / ${num(max, 0)}`);
  }

  function renderPositions(snapshot) {
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const container = $("positions-list");
    const adds = snapshot.currentRound?.gridAdds || {};
    const maxAdds = Number(snapshot.strategy?.maxAddsPerLeg || 20);
    setText("position-count", `${positions.length} open legs · BTC ${adds.BTC || 0}/${maxAdds} adds · ETH ${adds.ETH || 0}/${maxAdds} adds`);
    container.replaceChildren();
    if (!positions.length) {
      container.innerHTML = '<div class="empty-card">No open grid legs. A new round starts when Coinbase spot and Polymarket Perps feeds are fresh.</div>';
      return;
    }
    const openNotional = Number(snapshot.account?.openNotional) || 0;
    const totalExitFees = Number(snapshot.account?.estimatedExitFees) || 0;
    for (const position of positions) {
      const asset = snapshot.market?.assets?.[position.baseAsset] || {};
      const spot = snapshot.market?.spot?.[position.baseAsset] || {};
      const meta = snapshot.market?.instruments?.[position.baseAsset] || {};
      const signValue = position.direction === "LONG" ? 1 : -1;
      const gross = signValue * position.quantity * (Number(asset.mark) - Number(position.entryPrice));
      const positionNotional = Number(position.quantity) * Number(asset.mark || 0);
      const exitFeeShare = openNotional > 0 ? totalExitFees * positionNotional / openNotional : 0;
      const net = gross - Number(position.entryFee || 0) - Number(position.exitFees || 0)
        + Number(position.fundingPnl || 0) - exitFeeShare;
      const card = document.createElement("article");
      card.className = `position-card ${position.direction.toLowerCase()}`;
      const header = document.createElement("div");
      header.className = "position-head";
      header.innerHTML = `<div><span class="position-symbol">${position.baseAsset}-USD</span><span class="direction-pill">${position.direction}</span></div><span class="position-leverage">${num(position.addCount || 0, 0)} grid adds · ${num(position.leverage, 0)}×</span>`;
      card.append(header);
      const grid = document.createElement("div");
      grid.className = "position-grid";
      const items = [
        ["Entry", usd(position.entryPrice, position.baseAsset === "BTC" ? 1 : 3)],
        ["Mark", usd(asset.mark, position.baseAsset === "BTC" ? 1 : 3)],
        ["Spot", usd(spot.price, position.baseAsset === "BTC" ? 2 : 3)],
        ["Quantity", num(position.quantity, meta.quantityDecimals || 4)],
        ["Notional", usd(positionNotional)],
        ["Unrealized net", usd(net)],
        ["Fees · funding", `${usd(Number(position.entryFee || 0) + Number(position.exitFees || 0) + exitFeeShare)} · ${usd(position.fundingPnl || 0)}`],
      ];
      for (const [label, value] of items) {
        const cell = document.createElement("div");
        cell.innerHTML = `<span>${label}</span><b>${value}</b>`;
        if (label === "Unrealized net" && signed(net)) cell.querySelector("b").classList.add(signed(net));
        grid.append(cell);
      }
      card.append(grid);
      const foot = document.createElement("div");
      foot.className = "position-foot";
      foot.textContent = `Round ${safe(position.roundId)} · opened ${time(position.entryAt)} · Coinbase spot triggers, Polymarket Perps paper fills.`;
      card.append(foot);
      container.append(card);
    }
  }

  function renderChart(points) {
    const canvas = $("equity-chart");
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    ctx.scale(dpr, dpr);
    const width = rect.width;
    const height = rect.height;
    ctx.clearRect(0, 0, width, height);
    const rows = (Array.isArray(points) ? points : []).filter((row) => Number.isFinite(Number(row.equity)));
    $("chart-empty").classList.toggle("hidden", rows.length > 1);
    if (rows.length < 2) return;
    const values = rows.flatMap((row) => [Number(row.equity), Number(row.settledEquity)])
      .filter(Number.isFinite);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = Math.max(1, max - min);
    const pad = { top: 16, right: 12, bottom: 20, left: 5 };
    const x = (index) => pad.left + index / Math.max(1, rows.length - 1) * (width - pad.left - pad.right);
    const y = (value) => height - pad.bottom - (value - min) / range * (height - pad.top - pad.bottom);
    ctx.strokeStyle = "rgba(173, 193, 196, .17)";
    ctx.lineWidth = 1;
    for (let i = 0; i < 4; i += 1) {
      const yy = pad.top + i / 3 * (height - pad.top - pad.bottom);
      ctx.beginPath(); ctx.moveTo(pad.left, yy); ctx.lineTo(width - pad.right, yy); ctx.stroke();
    }
    const draw = (key, color, lineWidth, dash = []) => {
      ctx.beginPath();
      rows.forEach((row, index) => {
        const value = Number(row[key]);
        if (!Number.isFinite(value)) return;
        if (index === 0) ctx.moveTo(x(index), y(value));
        else ctx.lineTo(x(index), y(value));
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.setLineDash(dash);
      ctx.stroke();
      ctx.setLineDash([]);
    };
    draw("settledEquity", "rgba(250, 182, 82, .72)", 1.5, [4, 4]);
    draw("equity", "#57e0c2", 2.5);
  }

  function fillSummary(trades, action, asset) {
    const allowedActions = Array.isArray(action) ? action : [action];
    const rows = trades.filter((trade) => allowedActions.includes(trade.action) && trade.asset === asset);
    if (!rows.length) return null;
    const quantity = rows.reduce((sum, trade) => sum + Number(trade.quantity || 0), 0);
    const notional = rows.reduce((sum, trade) => sum + Number(trade.notional || 0), 0);
    const weightedValue = rows.reduce((sum, trade) =>
      sum + Number(trade.price || 0) * Number(trade.quantity || 0), 0);
    return {
      quantity,
      price: quantity > 0 ? weightedValue / quantity : notional / Math.max(quantity, 1),
      direction: rows[0].direction || "—",
      timestamp: Math.min(...rows.map((trade) => Number(trade.timestamp || Infinity))),
      partial: rows.some((trade) => trade.fillStatus === "PARTIAL_FILL"),
    };
  }

  function exitReasonText(reason) {
    const labels = {
      ROUND_NET_TARGET: "Both legs closed at the combined net round target",
      FIVE_ADD_TRAILING_TP: "Heavy leg closed by its 0.20% trailing take-profit",
    };
    return labels[reason] || (reason ? String(reason).replaceAll("_", " ").toLowerCase() : "Round still open");
  }

  function renderPairHistory(snapshot) {
    const container = $("pair-history");
    const trades = Array.isArray(snapshot.trades) ? snapshot.trades : [];
    const rounds = [...(Array.isArray(snapshot.rounds) ? snapshot.rounds : [])];
    if (snapshot.currentRound && !rounds.some((round) => round.id === snapshot.currentRound.id)) {
      rounds.unshift(snapshot.currentRound);
    }
    rounds.sort((a, b) => Number(b.openedAt || 0) - Number(a.openedAt || 0));
    const visible = rounds.slice(0, 12);
    container.replaceChildren();
    const openCount = visible.filter((round) => round.status !== "CLOSED").length;
    const closedCount = visible.length - openCount;
    setText("transaction-summary", `${closedCount} closed · ${openCount} open`);
    if (!visible.length) {
      container.innerHTML = '<div class="empty-card">No grid rounds yet.</div>';
      return;
    }

    for (const round of visible) {
      const roundTrades = trades.filter((trade) => trade.roundId === round.id);
      const isOpen = round.status !== "CLOSED";
      const currentNet = Number(snapshot.currentSignal?.roundNetPnl);
      const net = isOpen
        ? (Number.isFinite(currentNet) ? currentNet : Number(round.netPnl || 0))
        : Number(round.netPnl ?? (Number(round.realizedPnl || 0) - Number(round.fees || 0) + Number(round.fundingPnl || 0)));
      const stateClass = isOpen ? "open" : net > 0 ? "profit" : net < 0 ? "loss" : "flat";
      const card = document.createElement("article");
      card.className = `pair-transaction ${stateClass}`;

      const header = document.createElement("div");
      header.className = "pair-transaction-head";
      const identity = document.createElement("div");
      const title = document.createElement("strong");
      const roundNumber = String(round.id || "").replace(/^grid-round-/i, "");
      const adds = round.gridAdds || {};
      title.textContent = `Round ${roundNumber || "—"} · BTC +${adds.BTC || 0} / ETH +${adds.ETH || 0} adds`;
      const dates = document.createElement("small");
      const openedAt = Number(round.openedAt);
      const closedAt = Number(round.closedAt || 0);
      dates.textContent = `Opened ${time(openedAt, false)}${closedAt ? ` · closed ${time(closedAt, false)}` : ""}`;
      identity.append(title, dates);
      const badge = document.createElement("span");
      badge.className = `transaction-badge ${stateClass}`;
      badge.textContent = isOpen ? "OPEN ROUND" : net > 0 ? "CLOSED · PROFIT" : net < 0 ? "CLOSED · LOSS" : "CLOSED · FLAT";
      header.append(identity, badge);
      card.append(header);

      const result = document.createElement("div");
      result.className = "pair-result";
      const resultLabel = document.createElement("span");
      resultLabel.textContent = isOpen ? "Current round estimate · after costs" : "Combined round result · after costs";
      const resultValue = document.createElement("strong");
      resultValue.textContent = usd(net);
      if (signed(net)) resultValue.classList.add(signed(net));
      result.append(resultLabel, resultValue);
      card.append(result);

      const legs = document.createElement("div");
      legs.className = "pair-legs";
      for (const asset of ["BTC", "ETH"]) {
        const entry = fillSummary(roundTrades, ["OPEN_FILL", "GRID_ADD"], asset);
        const exit = fillSummary(roundTrades, "CLOSE_FILL", asset);
        const position = (snapshot.positions || []).find((row) => row.roundId === round.id && row.baseAsset === asset);
        const direction = entry?.direction || position?.direction || (asset === "BTC" ? "LONG" : "SHORT");
        const leg = document.createElement("div");
        leg.className = `pair-leg ${direction.toLowerCase()}`;
        const legHeader = document.createElement("div");
        legHeader.className = "pair-leg-head";
        const legTitle = document.createElement("strong");
        legTitle.textContent = `${asset} ${direction}`;
        const legTag = document.createElement("span");
        legTag.className = `leg-tag ${direction.toLowerCase()}`;
        legTag.textContent = direction === "LONG" ? "BUY" : "SELL";
        legHeader.append(legTitle, legTag);
        const entryLine = document.createElement("small");
        entryLine.textContent = entry
          ? `Total paper buys/sells ${num(entry.quantity, asset === "BTC" ? 5 : 4)} · avg ${usd(entry.price, asset === "BTC" ? 2 : 3)}${entry.partial ? " · partial fill" : ""}`
          : position ? `Open quantity ${num(position.quantity, asset === "BTC" ? 5 : 4)}`
            : "No fill recorded";
        const exitLine = document.createElement("small");
        exitLine.textContent = exit
          ? `Closed ${num(exit.quantity, asset === "BTC" ? 5 : 4)} @ ${usd(exit.price, asset === "BTC" ? 2 : 3)}`
          : isOpen ? "Position remains open"
            : "No exit fill recorded";
        leg.append(legHeader, entryLine, exitLine);
        legs.append(leg);
      }
      card.append(legs);

      const footer = document.createElement("div");
      footer.className = "pair-transaction-foot";
      const seed = round.seedSpot || {};
      footer.textContent = isOpen
        ? `Seed spot: BTC ${usd(seed.BTC?.price, 2)} · ETH ${usd(seed.ETH?.price, 3)} · target ${usd(round.targetNetUsd || 200)} net for the whole round.`
        : exitReasonText(round.exitReason);
      card.append(footer);
      container.append(card);
    }
  }

  function renderTrades(trades) {
    const rows = Array.isArray(trades) ? trades.slice(0, 30) : [];
    const tbody = $("trade-rows");
    const mobile = $("trade-mobile");
    tbody.replaceChildren();
    mobile.replaceChildren();
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-row">No paper fills yet.</td></tr>';
      mobile.innerHTML = '<p class="empty-row">No paper fills yet.</p>';
      return;
    }
    for (const trade of rows) {
      const label = trade.action === "OPEN_FILL" ? "SEED"
        : trade.action === "GRID_ADD" ? `GRID ADD${Array.isArray(trade.gridLevels) && trade.gridLevels.length ? ` L${trade.gridLevels.join(",")}` : ""}`
          : trade.exitReason === "FIVE_ADD_OPPOSITE_CLOSE" ? "OPPOSITE LEG EXIT"
            : trade.exitReason === "FIVE_ADD_TRAILING_TP" ? "TRAILING TP"
              : "ROUND EXIT";
      const isClose = trade.action === "CLOSE_FILL";
      const tr = document.createElement("tr");
      tr.className = isClose ? "fill-row-close" : "fill-row-open";
      const values = [
        time(trade.timestamp), trade.asset || trade.symbol || "—", trade.action,
        trade.side || trade.direction, num(trade.quantity, 5), usd(trade.price, 4),
        usd(trade.fee), usd(trade.netPnl), trade.orderType || "—",
      ];
      for (let i = 0; i < values.length; i += 1) {
        const td = document.createElement("td");
        if (i === 2) {
          const action = document.createElement("span");
          action.className = `fill-action ${isClose ? "close" : "open"}`;
          action.textContent = label;
          td.append(action);
        } else {
          td.textContent = values[i];
        }
        if (i === 7) td.className = signed(trade.netPnl);
        tr.append(td);
      }
      tbody.append(tr);
      const card = document.createElement("article");
      card.className = "trade-card";
      const top = document.createElement("div");
      top.className = "trade-card-top";
      top.innerHTML = `<b>${trade.asset || trade.symbol || "—"}</b><span class="fill-action ${isClose ? "close" : "open"}">${label} · ${trade.side || trade.direction || "—"}</span>`;
      const info = document.createElement("div");
      info.className = "trade-card-info";
      info.textContent = `${time(trade.timestamp)} · ${num(trade.quantity, 5)} @ ${usd(trade.price, 4)} · fee ${usd(trade.fee)} · net ${usd(trade.netPnl)}`;
      card.append(top, info);
      mobile.append(card);
    }
  }

  function renderEvents(events) {
    const container = $("events-list");
    const rows = Array.isArray(events) ? events.slice(0, 12) : [];
    container.replaceChildren();
    if (!rows.length) {
      container.innerHTML = '<p class="empty-row">Waiting for engine events.</p>';
      return;
    }
    for (const event of rows) {
      const row = document.createElement("div");
      row.className = "event-row";
      const timeNode = document.createElement("time");
      timeNode.textContent = time(event.at);
      const type = document.createElement("b");
      type.textContent = String(event.type || "EVENT").replaceAll("_", " ");
      const text = document.createElement("span");
      text.textContent = event.message || "";
      row.append(timeNode, type, text);
      container.append(row);
    }
  }

  function render(snapshot) {
    state.snapshot = snapshot;
    renderReset(snapshot);
    renderAccount(snapshot);
    renderMode(snapshot);
    renderCurrentAction(snapshot);
    renderRisk(snapshot);
    renderMarket(snapshot);
    renderSignal(snapshot);
    renderPositions(snapshot);
    renderChart(snapshot.equityCurve);
    renderPairHistory(snapshot);
    renderTrades(snapshot.trades);
    renderEvents(snapshot.events);
    const perpsLive = snapshot.market?.feedStatus === "connected";
    const spotLive = snapshot.market?.referenceStatus === "connected";
    const connection = perpsLive && spotLive ? "connected" : perpsLive ? "disconnected" : "";
    setConnection(connection, perpsLive && spotLive ? "Spot + perps live"
      : perpsLive ? "Spot feed stale" : "Waiting for feeds");
  }

  async function loadSnapshot() {
    try {
      const response = await fetch("/api/snapshot", { cache: "no-store", headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Snapshot returned ${response.status}`);
      render(await response.json());
    } catch (error) {
      setConnection("disconnected", "Disconnected");
      showToast(`Dashboard refresh failed: ${error.message}`);
    }
  }

  async function togglePause() {
    const button = $("pause-button");
    const action = button.dataset.action;
    if (!action) return;
    button.disabled = true;
    button.textContent = action === "pause" ? "Pausing…" : "Resuming…";
    try {
      const response = await fetch(`/api/perps/${action}`, { method: "POST", headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Request returned ${response.status}`);
      showToast(action === "pause" ? "New paper entries paused; exits and risk checks continue." : "Paper entries resumed.");
      await loadSnapshot();
    } catch (error) {
      showToast(`Control failed: ${error.message}`);
      button.disabled = false;
    }
  }

  function connectEvents() {
    if (!("EventSource" in window)) {
      setInterval(loadSnapshot, 15000);
      return;
    }
    state.stream = new EventSource("/api/events");
    state.stream.onopen = () => setConnection("connected", "Feeds live");
    state.stream.addEventListener("snapshot", () => {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = setTimeout(loadSnapshot, 100);
    });
    state.stream.onerror = () => {
      setConnection("disconnected", "Reconnecting");
      setTimeout(loadSnapshot, 1000);
    };
  }

  $("pause-button").addEventListener("click", togglePause);
  window.addEventListener("resize", () => {
    if (state.snapshot) renderChart(state.snapshot.equityCurve);
  });
  loadSnapshot();
  connectEvents();
  setInterval(loadSnapshot, 30000);
})();
