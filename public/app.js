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
      setText("reset-title", "Wallet-copy history archived · perps ledger reset");
      const archivedAt = marker.archivedAt ? `Archived ${time(marker.archivedAt, false)}.` : "Previous history retained.";
      const positionNote = Number.isFinite(Number(marker.previousOpenPositions))
        ? ` ${num(marker.previousOpenPositions, 0)} prior positions preserved.` : "";
      setText("reset-detail", `${archivedAt}${positionNote} New strategy starts with a clean paper account.`);
    } else {
      setText("reset-title", "Fresh paper ledger");
      setText("reset-detail", "Previous wallet-copy history remains unchanged.");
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
    setText("fee-status", snapshot.execution?.feeStatus === "estimated"
      ? "crypto taker fee estimated at 0.05%" : snapshot.execution?.feeStatus === "live"
        ? "public fee schedule" : "fee schedule pending");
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
    setText("updated-at", `Updated ${time(Date.now())}`);
    const lag = snapshot.execution?.latencyMs;
    setText("feed-lag", Number.isFinite(Number(lag)) ? `Mark feed lag ~${num(lag, 0)} ms` : "Feed lag —");
  }

  function renderRisk(snapshot) {
    const risk = snapshot.risk || {};
    const stress = risk.stress || {};
    setText("stress-loss", stress.ready ? usd(stress.loss) : "—");
    setText("stress-cap", stress.ready ? usd(stress.cap) : "—");
    const ratio = stress.ready && Number(stress.cap) > 0
      ? Math.min(1, Math.max(0, Number(stress.loss) / Number(stress.cap))) : 0;
    const fill = $("risk-meter-fill");
    fill.style.width = `${ratio * 100}%`;
    fill.classList.toggle("over", Boolean(stress.ready && !stress.withinCap));
    const note = stress.ready
      ? `${stress.withinCap ? "Within modeled cap." : "Over cap; bot will flatten."} Shock assumes BTC ±$${num(stress.btcShockUsd, 0)} and beta/residual-based ETH/SOL moves.`
      : "Waiting for aligned BTC/ETH/SOL history.";
    setText("stress-note", note);
  }

  function renderMarket(snapshot) {
    const market = snapshot.market || {};
    setText("market-asof", market.asOf ? `Marks ${time(market.asOf)} · reference ${market.referenceStatus || "—"}` : "No market snapshot yet");
    const cards = $("market-cards");
    cards.replaceChildren();
    const assets = market.assets || {};
    const instruments = market.instruments || {};
    for (const asset of ["BTC", "ETH", "SOL"]) {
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
      const trend = row.trend || {};
      const trendRow = document.createElement("div");
      trendRow.className = `trend-row ${trend.direction > 0 ? "up" : trend.direction < 0 ? "down" : "flat"}`;
      trendRow.innerHTML = `<span>5m ${percent(trend.ret5m)}</span><span>15m context ${percent(trend.ret15m)}</span><b>${trend.directionLabel || "—"}</b>`;
      card.append(trendRow);
      const facts = document.createElement("div");
      facts.className = "market-facts";
      facts.innerHTML = `<div><span>Funding / hr</span><b>${percent(row.fundingRate, 4)}</b></div><div><span>Max tier</span><b>${num(meta?.maxLeverage, 0)}×</b></div><div><span>ATR / price</span><b>${percent(trend.atrPct, 3)}</b></div><div><span>Mark age</span><b>${row.markAt ? `${num(Date.now() - row.markAt, 0)} ms` : "—"}</b></div>`;
      card.append(facts);
      cards.append(card);
    }
    if (!cards.children.length) cards.innerHTML = '<div class="empty-card">Waiting for Polymarket marks and reference candles…</div>';
  }

  function renderSignal(snapshot) {
    const signal = snapshot.currentSignal || {};
    const btc = snapshot.market?.assets?.BTC?.trend || {};
    const hedge = signal.hedgeAsset ? snapshot.market?.assets?.[signal.hedgeAsset] : null;
    const active = signal.direction && signal.direction !== "NEUTRAL";
    const badge = $("signal-badge");
    badge.className = `signal-badge ${active ? signal.direction.includes("LONG") ? "long" : "short" : "neutral"}`;
    badge.textContent = active ? signal.direction : "WAIT";
    setText("signal-title", active
      ? `${signal.direction} · hedge ${signal.hedgeAsset} ${signal.direction.includes("LONG") ? "SHORT" : "LONG"}`
      : "No entry signal");
    setText("signal-reason", signal.reason || snapshot.statusMessage || "Waiting for the next closed candle.");
    setText("signal-5m", percent(btc.ret5m));
    setText("signal-15m", percent(btc.ret15m));
    setText("signal-edge", Number.isFinite(Number(signal.relativeEdge)) ? num(signal.relativeEdge, 2) : "—");
    setText("signal-beta", hedge && Number.isFinite(Number(hedge.beta)) ? `${num(hedge.beta, 2)}×` : "—");
  }

  function renderPositions(snapshot) {
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const container = $("positions-list");
    setText("position-count", `${positions.length} ${positions.length === 1 ? "leg" : "legs"}`);
    container.replaceChildren();
    if (!positions.length) {
      container.innerHTML = '<div class="empty-card">No open positions. The bot is waiting for a strong 5-minute BTC move and enough relative edge.</div>';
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
      header.innerHTML = `<div><span class="position-symbol">${position.baseAsset}-USD</span><span class="direction-pill">${position.direction}</span></div><span class="position-leverage">${num(position.leverage, 0)}× tier cap</span>`;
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
        if (label === "Unrealized net") cell.querySelector("b").classList.add(signed(net));
        grid.append(cell);
      }
      card.append(grid);
      const foot = document.createElement("div");
      foot.className = "position-foot";
      foot.textContent = `Opened ${time(position.entryAt)} · ${position.lastDecision || "Position open"}`;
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
      const values = [
        time(trade.timestamp), trade.asset || trade.symbol || "—", trade.action,
        trade.side || trade.direction, num(trade.quantity, 5), usd(trade.price, 4),
        usd(trade.fee), usd(trade.netPnl), trade.orderType || "—",
      ];
      for (let i = 0; i < values.length; i += 1) {
        const td = document.createElement("td");
        td.textContent = values[i];
        if (i === 7) td.className = signed(trade.netPnl);
        tr.append(td);
      }
      tbody.append(tr);
      const card = document.createElement("article");
      card.className = "trade-card";
      const top = document.createElement("div");
      top.className = "trade-card-top";
      top.innerHTML = `<b>${trade.asset || trade.symbol || "—"}</b><span>${trade.action || "—"} · ${trade.side || trade.direction || "—"}</span>`;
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
    renderRisk(snapshot);
    renderMarket(snapshot);
    renderSignal(snapshot);
    renderPositions(snapshot);
    renderChart(snapshot.equityCurve);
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
