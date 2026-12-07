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
    setText("mode-pause", snapshot.paused ? "New entries paused" : "Entries active");
    const button = $("pause-button");
    button.disabled = false;
    button.dataset.action = snapshot.paused ? "resume" : "pause";
    button.textContent = snapshot.paused ? "Resume paper entries" : "Pause entries";
    setText("updated-at", `Updated ${time(snapshot.updatedAt || Date.now())}`);
    const lag = snapshot.execution?.latencyMs;
    setText("feed-lag", Number.isFinite(Number(lag)) ? `Mark feed lag ~${num(lag, 0)} ms` : "Feed lag —");
  }

  function renderRisk(snapshot) {
    const risk = snapshot.risk || {};
    const stress = risk.stress || {};
    const hardCapPct = Number(risk.shockLossCapPct);
    const entryCapPct = Number(risk.pairEntryStressCapPct);
    setText("risk-limit-chip", `${snapshot.strategy?.marginMode === "CROSS" ? "CROSS MARGIN" : "MARGIN"} · ${Number.isFinite(hardCapPct) ? `${num(hardCapPct * 100, 0)}% STRESS CAP` : "—"}`);
    setText("stress-loss", stress.ready ? usd(stress.loss) : "—");
    setText("stress-cap", stress.ready ? usd(stress.cap) : "—");
    const ratio = stress.ready && Number(stress.cap) > 0
      ? Math.min(1, Math.max(0, Number(stress.loss) / Number(stress.cap))) : 0;
    const fill = $("risk-meter-fill");
    fill.style.width = `${ratio * 100}%`;
    fill.classList.toggle("over", Boolean(stress.ready && !stress.withinCap));
    const note = stress.ready
      ? `${stress.withinCap ? "Within modeled cap." : "Over cap; new adds pause, open tranches stay open."} Shock assumes BTC ±$${num(stress.btcShockUsd, 0)} and beta/residual-based ETH movement. New adds stop at ${Number.isFinite(entryCapPct) ? num(entryCapPct * 100, 0) : "—"}% aggregate stress.`
      : "Waiting for aligned BTC/ETH history.";
    setText("stress-note", note);
  }

  function estimateTrancheNet(tranche, snapshot) {
    const positions = (snapshot.positions || []).filter((position) => position.trancheId === tranche.id);
    const allOpenNotional = Number(snapshot.account?.openNotional) || 0;
    let pairOpenNotional = 0;
    let unrealized = 0;
    for (const position of positions) {
      const mark = Number(snapshot.market?.assets?.[position.baseAsset]?.mark);
      if (!(mark > 0)) continue;
      pairOpenNotional += Number(position.quantity || 0) * mark;
      const direction = position.direction === "LONG" ? 1 : -1;
      unrealized += direction * Number(position.quantity || 0) * (mark - Number(position.entryPrice || 0));
    }
    const exitFeeShare = allOpenNotional > 0
      ? (Number(snapshot.account?.estimatedExitFees) || 0) * pairOpenNotional / allOpenNotional : 0;
    return Number(tranche.realizedPnl || 0) - Number(tranche.fees || 0)
      + Number(tranche.fundingPnl || 0) + unrealized - exitFeeShare;
  }

  function renderCurrentAction(snapshot) {
    const round = snapshot.currentRound;
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const signal = snapshot.currentSignal || {};
    const maxTranches = Number(snapshot.strategy?.maxTranches || snapshot.risk?.maxPairTranches || 10);
    const usedTranches = round
      ? Math.max(Number(round.trancheCounter) || 0, Array.isArray(round.tranches) ? round.tranches.length : 0)
      : 0;
    const tranches = Array.isArray(round?.tranches) ? round.tranches : [];
    const openTranches = tranches.filter((tranche) => tranche.status !== "CLOSED");
    const activeTranches = openTranches.filter((tranche) =>
      positions.some((position) => position.trancheId === tranche.id));
    const stateBadge = $("action-state");
    let title = "Waiting for BTC and ETH data";
    let copy = "The bot needs fresh prices and enough aligned history before it can open a pair.";
    let badge = "WAITING";
    let badgeClass = "waiting";

    if (snapshot.paused) {
      title = positions.length ? "Holding the open pair" : "New entries are paused";
      copy = positions.length
        ? "The current pair stays open; pausing only stops new entries and adds."
        : "The bot will not start a new pair until entries are resumed.";
      badge = "PAUSED";
      badgeClass = "paused";
    } else if (activeTranches.length) {
      title = `Holding ${activeTranches.length} matched pair${activeTranches.length === 1 ? "" : "s"}`;
      copy = `${usedTranches}/${maxTranches} total pairs used · shared cross margin. A tranche closes only after a full-depth exit is projected to meet its fee-adjusted net target. Risk or time limits pause new adds; they do not close a losing tranche.`;
      badge = "PAIR OPEN";
      badgeClass = "open";
    } else if (positions.length || (round && round.status === "CLOSING")) {
      title = "Closing the open pair";
      copy = "An exit is in progress. Any remaining filled quantity stays visible until the simulated close completes.";
      badge = "EXIT IN PROGRESS";
      badgeClass = "closing";
    } else if (signal.ready) {
      title = "Ready to open the next pair";
      copy = "BTC and ETH data are ready. The bot still checks its risk limits and visible order-book depth before opening.";
      badge = "READY";
      badgeClass = "ready";
    }
    setText("action-title", title);
    setText("action-copy", copy);
    stateBadge.className = `action-state ${badgeClass}`;
    stateBadge.textContent = badge;

    const nextLevel = $("next-add-level");
    const nextNote = $("next-add-note");
    if (activeTranches.length && usedTranches >= maxTranches) {
      nextLevel.textContent = `${usedTranches} / ${maxTranches} tranches used`;
      nextNote.textContent = "Maximum reached; existing pairs are still managed for exits.";
    } else if (activeTranches.length && Number.isFinite(Number(round?.nextAddSpread))) {
      const threshold = Number(round.nextAddSpread);
      const current = Number(signal.spread);
      const thresholdFromSeed = Number(signal.nextAddSpreadPct);
      const currentFromSeed = Number(signal.spreadPct);
      if (Number.isFinite(thresholdFromSeed)) {
        nextLevel.textContent = `At ${percent(thresholdFromSeed, 2)} from seed or lower`;
      } else {
        nextLevel.textContent = `At or below ${num(threshold, 6)}`;
      }
      if (Number.isFinite(current) && Number.isFinite(currentFromSeed) && Number.isFinite(thresholdFromSeed)) {
        const distance = Math.max(0, thresholdFromSeed - currentFromSeed);
        nextNote.textContent = current <= threshold
          ? "Level reached; the bot still checks risk and fill quality."
          : `Now ${percent(currentFromSeed, 2)} from seed · about ${percent(distance, 2)} more adverse to trigger.`;
      } else if (Number.isFinite(current) && current <= threshold) {
        nextNote.textContent = "Level reached; the bot still checks risk and fill quality.";
      } else {
        nextNote.textContent = "This add level is based on the live BTC/ETH spread, not a candle.";
      }
    } else if (snapshot.paused) {
      nextLevel.textContent = "No add while paused";
      nextNote.textContent = "Resume entries before the bot can add another pair.";
    } else {
      nextLevel.textContent = "After a pair opens";
      nextNote.textContent = signal.ready
        ? "A new pair still needs to pass risk and order-book checks."
        : "Fresh marks and rolling BTC/ETH data are required first.";
    }

    const targetCard = $("pair-target-card");
    if (activeTranches.length) {
      const net = activeTranches.reduce((sum, tranche) => sum + estimateTrancheNet(tranche, snapshot), 0);
      const target = activeTranches.reduce((sum, tranche) => sum + Number(tranche.targetNetUsd || 0), 0);
      const progress = target > 0 ? Math.max(0, Math.min(100, net / target * 100)) : 0;
      setText("pair-net-now", `${usd(net)} / ${usd(target)}`);
      setText("close-target", usd(target));
      setText("pair-progress-note", activeTranches.length === 1
        ? "Current estimate after entry fees, funding and estimated exit fees."
        : `${activeTranches.length} open pairs; each closes independently at its own target.`);
      const progressFill = $("pair-progress-fill");
      progressFill.style.width = `${progress}%`;
      progressFill.parentElement.setAttribute("aria-valuenow", String(Math.round(progress)));
      targetCard.classList.remove("hidden");
    } else {
      setText("pair-net-now", "No pair open");
      setText("close-target", "—");
      setText("pair-progress-note", "A net target appears after a pair opens.");
      const progressFill = $("pair-progress-fill");
      progressFill.style.width = "0%";
      progressFill.parentElement.setAttribute("aria-valuenow", "0");
      targetCard.classList.add("hidden");
    }
    setText("round-stop", round?.stopNetUsd != null ? usd(round.stopNetUsd) : "—");
    const risk = snapshot.risk || {};
    setText("action-foot", round
      ? `The ${percent(risk.dailyStopPct, 0)} loss threshold, ${percent(risk.shockLossCapPct, 0)} stress cap, fill mismatch, or 12-hour limit pauses new adds; none can close an unprofitable tranche. That can leave positions open indefinitely. Paper only; this is not a liquidation guarantee.`
      : "Each pair is one BTC leg plus one ETH leg. No live orders are submitted.");
  }

  function renderMarket(snapshot) {
    const market = snapshot.market || {};
    setText("market-asof", market.asOf ? `Marks ${time(market.asOf)} · reference ${market.referenceStatus || "—"}` : "No market snapshot yet");
    const cards = $("market-cards");
    cards.replaceChildren();
    const assets = market.assets || {};
    const instruments = market.instruments || {};
    for (const asset of ["BTC", "ETH"]) {
      const row = assets[asset];
      const meta = instruments[asset];
      if (!row) continue;
      const card = document.createElement("article");
      card.className = "market-card";
      const top = document.createElement("div");
      top.className = "market-top";
      const identity = document.createElement("div");
      identity.innerHTML = `<span class="asset-icon ${asset.toLowerCase()}">${asset.slice(0, 1)}</span><span><b>${asset}-USD</b><small>Perpetual · ${row.stale ? "STALE" : "LIVE"}</small></span>`;
      const price = document.createElement("strong");
      price.className = "market-price mono";
      price.textContent = usd(row.mark, asset === "BTC" ? 1 : asset === "ETH" ? 2 : 3);
      top.append(identity, price);
      card.append(top);
      const facts = document.createElement("div");
      facts.className = "market-facts";
      facts.innerHTML = `<div><span>Funding / hr</span><b>${percent(row.fundingRate, 4)}</b></div><div><span>Max tier</span><b>${num(meta?.maxLeverage, 0)}×</b></div><div><span>Beta to BTC</span><b>${asset === "BTC" ? "1.00×" : `${num(row.beta, 2)}×`}</b></div><div><span>Mark age</span><b>${row.markAt ? `${num(Date.now() - row.markAt, 0)} ms` : "—"}</b></div>`;
      card.append(facts);
      cards.append(card);
    }
    if (!cards.children.length) cards.innerHTML = '<div class="empty-card">Waiting for Polymarket marks and reference candles…</div>';
  }

  function renderSignal(snapshot) {
    const signal = snapshot.currentSignal || {};
    const active = Boolean(signal.ready);
    const badge = $("signal-badge");
    badge.className = `signal-badge ${active ? "long" : "neutral"}`;
    badge.textContent = active ? (snapshot.currentRound ? "PAIR OPEN" : "PAIR READY") : "WAIT";
    setText("signal-title", active ? "LONG BTC / SHORT ETH" : "Waiting for fresh BTC/ETH data");
    setText("signal-reason", signal.reason || snapshot.statusMessage || "Waiting for BTC/ETH marks and beta.");
    setText("signal-5m", percent(signal.spreadPct, 3));
    setText("signal-15m", percent(signal.nextAddSpreadPct, 3));
    const round = snapshot.currentRound;
    const used = round
      ? Math.max(Number(round.trancheCounter) || 0, Array.isArray(round.tranches) ? round.tranches.length : 0)
      : 0;
    const max = Number(snapshot.strategy?.maxTranches || snapshot.risk?.maxPairTranches || 10);
    setText("signal-edge", `${num(used, 0)} / ${num(max, 0)}`);
    setText("signal-beta", Number.isFinite(Number(signal.hedgeNotionalRatio))
      ? `${num(signal.hedgeNotionalRatio, 2)}×` : "—");
  }

  function renderPositions(snapshot) {
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const container = $("positions-list");
    const trancheCount = new Set(positions.map((position) => position.trancheId || position.id)).size;
    setText("position-count", `${positions.length} legs · ${trancheCount} matched pairs`);
    container.replaceChildren();
    if (!positions.length) {
      container.innerHTML = '<div class="empty-card">No open pair yet. A seed tranche starts when BTC/ETH marks and beta are ready.</div>';
      return;
    }
    for (const position of positions) {
      const asset = snapshot.market?.assets?.[position.baseAsset] || {};
      const meta = snapshot.market?.instruments?.[position.baseAsset] || {};
      const signValue = position.direction === "LONG" ? 1 : -1;
      const gross = signValue * position.quantity * (Number(asset.mark) - Number(position.entryPrice));
      const exitRate = 0.0005;
      const net = gross - Number(position.entryFee || 0) - Number(position.exitFees || 0)
        + Number(position.fundingPnl || 0) - Number(position.quantity) * Number(asset.mark || 0) * exitRate;
      const card = document.createElement("article");
      card.className = `position-card ${position.direction.toLowerCase()}`;
      const header = document.createElement("div");
      header.className = "position-head";
      header.innerHTML = `<div><span class="position-symbol">${position.baseAsset}-USD</span><span class="direction-pill">${position.direction}</span></div><span class="position-leverage">${position.trancheId ? `Tranche ${position.trancheId.split("-").at(-1)}` : "Legacy"} · ${num(position.leverage, 0)}×</span>`;
      card.append(header);
      const grid = document.createElement("div");
      grid.className = "position-grid";
      const items = [
        ["Entry", usd(position.entryPrice, position.baseAsset === "BTC" ? 1 : 3)],
        ["Mark", usd(asset.mark, position.baseAsset === "BTC" ? 1 : 3)],
        ["Quantity", num(position.quantity, meta.quantityDecimals || 4)],
        ["Notional", usd(position.quantity * Number(asset.mark || 0))],
        ["Unrealized net", usd(net)],
        ["Fees · funding", `${usd(Number(position.entryFee || 0) + Number(position.exitFees || 0))} · ${usd(position.fundingPnl || 0)}`],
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
      const decision = String(position.lastDecision || "");
      const fillNote = decision.toLowerCase().includes("partial fill")
        ? "Entry partly filled; unfilled remainder expired."
        : decision.toLowerCase().includes("fill completed") ? "Entry filled." : "Position is open.";
      foot.textContent = `Opened ${time(position.entryAt)} · ${fillNote}`;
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
    const rows = trades.filter((trade) => trade.action === action && trade.asset === asset);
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
      TRANCHE_NET_AFTER_FEES: "Pair reached its after-cost profit target",
      ROUND_STOP: "Round loss stop",
      STRESS_CAP: "Modeled stress guard",
      MAX_HOLD: "12-hour time limit",
      PAIR_FILL_MISMATCH: "Pair-fill mismatch; adds paused",
      ALL_TRANCHES_REALIZED: "All pairs in the round closed",
    };
    return labels[reason] || (reason ? String(reason).replaceAll("_", " ").toLowerCase() : "Closed");
  }

  function renderPairHistory(snapshot) {
    const container = $("pair-history");
    const trades = Array.isArray(snapshot.trades) ? snapshot.trades : [];
    const rounds = [...(Array.isArray(snapshot.rounds) ? snapshot.rounds : [])];
    if (snapshot.currentRound && !rounds.some((round) => round.id === snapshot.currentRound.id)) {
      rounds.unshift(snapshot.currentRound);
    }
    const records = [];
    for (const round of rounds) {
      for (const tranche of Array.isArray(round.tranches) ? round.tranches : []) {
        records.push({ round, tranche });
      }
    }
    records.sort((a, b) => Number(b.tranche.openedAt || b.round.openedAt || 0)
      - Number(a.tranche.openedAt || a.round.openedAt || 0));
    const visible = records.slice(0, 12);
    container.replaceChildren();
    const openCount = visible.filter(({ tranche }) => tranche.status !== "CLOSED").length;
    const closedCount = visible.length - openCount;
    setText("transaction-summary", `${closedCount} closed · ${openCount} open`);
    if (!visible.length) {
      container.innerHTML = '<div class="empty-card">No matched pairs yet.</div>';
      return;
    }

    for (const { round, tranche } of visible) {
      const pairTrades = trades.filter((trade) => trade.trancheId === tranche.id);
      const isOpen = tranche.status !== "CLOSED";
      const closedNet = tranche.netPnl !== null && tranche.netPnl !== undefined
        && Number.isFinite(Number(tranche.netPnl))
        ? Number(tranche.netPnl)
        : Number(tranche.realizedPnl || 0) - Number(tranche.fees || 0) + Number(tranche.fundingPnl || 0);
      const net = isOpen ? estimateTrancheNet(tranche, snapshot) : closedNet;
      const stateClass = isOpen ? "open" : net > 0 ? "profit" : net < 0 ? "loss" : "flat";
      const card = document.createElement("article");
      card.className = `pair-transaction ${stateClass}`;

      const header = document.createElement("div");
      header.className = "pair-transaction-head";
      const identity = document.createElement("div");
      const title = document.createElement("strong");
      const roundNumber = String(round.id || "").replace(/^round-/i, "");
      const pairNumber = String(tranche.id || "").split("-").at(-1)?.replace(/^t/i, "") || tranche.number || "1";
      title.textContent = `Round ${roundNumber || "—"} · Pair ${pairNumber}`;
      const dates = document.createElement("small");
      const openedAt = Number(tranche.openedAt || round.openedAt);
      const closedAt = Number(tranche.closedAt || 0);
      dates.textContent = `Opened ${time(openedAt, false)}${closedAt ? ` · closed ${time(closedAt, false)}` : ""}`;
      identity.append(title, dates);
      const badge = document.createElement("span");
      badge.className = `transaction-badge ${stateClass}`;
      badge.textContent = isOpen ? "OPEN NOW" : net > 0 ? "CLOSED · PROFIT" : net < 0 ? "CLOSED · LOSS" : "CLOSED · FLAT";
      header.append(identity, badge);
      card.append(header);

      const result = document.createElement("div");
      result.className = "pair-result";
      const resultLabel = document.createElement("span");
      resultLabel.textContent = isOpen ? "Current pair estimate · after costs" : "Combined pair result · after costs";
      const resultValue = document.createElement("strong");
      resultValue.textContent = usd(net);
      if (signed(net)) resultValue.classList.add(signed(net));
      result.append(resultLabel, resultValue);
      card.append(result);

      const legs = document.createElement("div");
      legs.className = "pair-legs";
      for (const asset of ["BTC", "ETH"]) {
        const entry = fillSummary(pairTrades, "OPEN_FILL", asset);
        const exit = fillSummary(pairTrades, "CLOSE_FILL", asset);
        const position = (snapshot.positions || []).find((row) => row.trancheId === tranche.id && row.baseAsset === asset);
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
          ? `Entry ${num(entry.quantity, asset === "BTC" ? 5 : 4)} @ ${usd(entry.price, asset === "BTC" ? 1 : 2)}${entry.partial ? " · partial fill" : ""}`
          : "Entry fill details unavailable";
        const exitLine = document.createElement("small");
        exitLine.textContent = exit
          ? `Exit ${num(exit.quantity, asset === "BTC" ? 5 : 4)} @ ${usd(exit.price, asset === "BTC" ? 1 : 2)}`
          : isOpen ? "Still open" : "No exit fill recorded";
        leg.append(legHeader, entryLine, exitLine);
        legs.append(leg);
      }
      card.append(legs);

      const footer = document.createElement("div");
      footer.className = "pair-transaction-foot";
      footer.textContent = isOpen
        ? `Net target ${usd(tranche.targetNetUsd)} · ${exitReasonText("TRANCHE_NET_AFTER_FEES")} to close this pair.`
        : exitReasonText(tranche.exitReason || round.exitReason);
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
      const tr = document.createElement("tr");
      tr.className = trade.action === "OPEN_FILL" ? "fill-row-open" : "fill-row-close";
      const values = [
        time(trade.timestamp), trade.asset || trade.symbol || "—", trade.action,
        trade.side || trade.direction, num(trade.quantity, 5), usd(trade.price, 4),
        usd(trade.fee), usd(trade.netPnl), trade.orderType || "—",
      ];
      for (let i = 0; i < values.length; i += 1) {
        const td = document.createElement("td");
        if (i === 2) {
          const action = document.createElement("span");
          action.className = `fill-action ${trade.action === "OPEN_FILL" ? "open" : "close"}`;
          action.textContent = trade.action === "OPEN_FILL" ? "ENTRY" : "EXIT";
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
      top.innerHTML = `<b>${trade.asset || trade.symbol || "—"}</b><span class="fill-action ${trade.action === "OPEN_FILL" ? "open" : "close"}">${trade.action === "OPEN_FILL" ? "ENTRY" : "EXIT"} · ${trade.side || trade.direction || "—"}</span>`;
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
    const connection = snapshot.market?.feedStatus === "connected" ? "connected" : "";
    setConnection(connection, snapshot.market?.feedStatus === "connected" ? "Feeds live" : "Waiting for feeds");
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
