// Tideline Basis Desk — live trader for predicted-crypto-week-02 on predicted.gg.
//
// Cycle (every POLL_SEC): read equity and positions, read hourly closes for each perp from
// Hyperliquid's public candles, turn each into a vol-scaled drift weight (node/drift.mjs), then
// bring the book to that target with tagged orders. Every order carries client_order_id
// "mf1.<commit8>.<n>" (n monotone across restarts, kept in the state file). No key is ever written
// in this repo: CT_API_KEY comes from the environment (a 600 file outside the tree).
process.env.NO_COLOR = '1';

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { analyse, weightFor, floorToIncrement } from './drift.mjs';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const HL = 'https://api.hyperliquid.xyz/info';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) tideline-basis-desk/1';

const CFG = {
  sigmaTarget: Number(process.env.SIGMA_TARGET ?? 0.014), // daily equity noise a sleeve aims for
  maxWeight: Number(process.env.MAX_WEIGHT ?? 0.24), // per asset, fraction of equity
  maxGross: Number(process.env.MAX_GROSS ?? 1.2), // sum of |weights| after scaling
  fullConviction: Number(process.env.FULL_CONVICTION ?? 1.2),
  deadband: Number(process.env.DEADBAND ?? 0.2), // |score| below this holds no position
  crashVol: Number(process.env.CRASH_VOL ?? 0.09), // daily sigma above which a sleeve stands down
  band: Number(process.env.REBALANCE_BAND ?? 0.04), // rebalance when target drifts this much of equity
  minOrderNotional: Number(process.env.MIN_ORDER_NOTIONAL ?? 250),
  maxOrderFrac: Number(process.env.MAX_ORDER_FRAC ?? 0.24), // venue caps one order at 25% of equity
  tradeGapSec: Number(process.env.TRADE_GAP_SEC ?? 900),
  ddHalf: Number(process.env.DD_HALF ?? 0.07),
  ddFlat: Number(process.env.DD_FLAT ?? 0.15),
};

// symbol -> Hyperliquid coin, and the qty increment the venue takes.
const UNIVERSE = [
  { symbol: 'BTC-PERP.HYPERLIQUID', coin: 'BTC', qtyIncrement: '0.00001' },
  { symbol: 'ETH-PERP.HYPERLIQUID', coin: 'ETH', qtyIncrement: '0.0001' },
  { symbol: 'SOL-PERP.HYPERLIQUID', coin: 'SOL', qtyIncrement: '0.01' },
  { symbol: 'HYPE-PERP.HYPERLIQUID', coin: 'HYPE', qtyIncrement: '0.01' },
  { symbol: 'ZEC-PERP.HYPERLIQUID', coin: 'ZEC', qtyIncrement: '0.01' },
];

const key = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
if (!key) throw new Error('CT_API_KEY is not set');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters of the submitted commit');
const statePath = process.env.STATE_PATH || `${process.env.HOME}/.makefun/cw02-bot-state.json`;
const logPath = process.env.LOG_PATH || `${process.env.HOME}/makefun-hunt/runs/cw02/bot.log`;
const pollSec = Math.max(60, Number(process.env.POLL_SEC ?? 300));
const once = process.env.ONCE === '1';

function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${line}\n`);
  } catch {
    /* log is best effort */
  }
  console.log(line);
}

function loadState() {
  if (existsSync(statePath)) {
    const s = JSON.parse(readFileSync(statePath, 'utf8'));
    s.seq = Number.isFinite(s.seq) ? s.seq : Math.floor(Date.now() / 1000);
    return s;
  }
  return { seq: Math.floor(Date.now() / 1000), peakEquity: 0, bootstrapped: false, lastTradeAt: 0 };
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(s)}\n`, 'utf8');
}

async function req(url, init, timeoutMs = 30000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : null;
}

function api(path, init = {}) {
  return req(
    `${API}${path}`,
    { ...init, headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}`, 'user-agent': UA, ...(init.headers ?? {}) } },
  );
}

async function hourCloses(coin) {
  const start = Date.now() - 200 * 3600 * 1000;
  const rows = await req(HL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start } }),
  }, 20000);
  if (!Array.isArray(rows)) throw new Error(`no candles for ${coin}`);
  return rows.map((r) => Number(r.c)).filter((c) => Number.isFinite(c) && c > 0);
}

class IdempotentConflict extends Error {}

async function place(order) {
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
    return {
      orderId: accepted?.receipt?.order_id ?? accepted?.order?.id ?? '',
      status: accepted?.order?.status ?? 'accepted',
    };
  } catch (err) {
    if (String(err.message).includes('idempotency_conflict')) throw new IdempotentConflict(err.message);
    throw err;
  }
}

// The counter lives in the state file, not only in memory: a helper script or a restart may have
// advanced it, and reusing a value with a different body is refused as an idempotency conflict.
function nextClientId(state) {
  if (existsSync(statePath)) {
    const onDisk = Number(JSON.parse(readFileSync(statePath, 'utf8')).seq);
    if (Number.isFinite(onDisk) && onDisk > state.seq) state.seq = onDisk;
  }
  state.seq += 1;
  return `mf1.${commit8}.${state.seq}`;
}

/** Send an order, taking a fresh counter value if this one was already burned. */
async function send(template, state) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const order = { ...template, client_order_id: nextClientId(state) };
    try {
      const r = await place(order);
      saveState(state);
      return { order, r };
    } catch (err) {
      saveState(state); // a burned id must stay burned on disk, or every cycle retries the same one
      if (!(err instanceof IdempotentConflict)) throw err;
    }
  }
  throw new Error('could not find a free client_order_id');
}

async function openLegs(plan, state) {
  // Bootstrap: walk each fresh sleeve in over LEGS small orders so the tape carries genuine fills
  // from the opening minutes instead of one all-in print.
  const maxLegs = Math.max(1, Number(process.env.BOOTSTRAP_LEGS ?? 6));
  for (const leg of plan) {
    // Fewer legs for small sleeves: never send a leg under the order minimum.
    const affordable = Math.floor(Math.abs(leg.delta) / (CFG.minOrderNotional * 1.2));
    const legs = Math.max(1, Math.min(maxLegs, affordable));
    const per = leg.delta / legs;
    if (Math.abs(per) < CFG.minOrderNotional) continue;
    for (let i = 0; i < legs; i += 1) {
      const template = {
        symbol: leg.symbol,
        asset_class: 'crypto',
        side: per >= 0 ? 'buy' : 'sell',
        type: 'market',
        notional: Math.abs(per).toFixed(2),
        time_in_force: 'gtc',
      };
      try {
        const { order, r } = await send(template, state);
        log({ event: 'leg', symbol: leg.symbol, side: order.side, notional: order.notional, id: order.client_order_id, order: r.orderId, status: r.status });
      } catch (err) {
        log({ event: 'leg_refused', symbol: leg.symbol, error: String(err.message).slice(0, 300) });
      }
      saveState(state);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
}

/** Send one net delta in chunks no bigger than maxOrderFrac of equity (venue caps one order at 25%). */
async function tradeLeg(leg, state, equity) {
  const cap = CFG.maxOrderFrac * equity;
  let remaining = leg.delta;
  let sent = 0;
  for (let chunk = 0; chunk < 8 && Math.abs(remaining) > 1e-6; chunk += 1) {
    const piece = Math.sign(remaining) * Math.min(Math.abs(remaining), cap);
    const side = piece > 0 ? 'buy' : 'sell';
    const closing = leg.pos.qty !== 0 && Math.sign(piece) !== Math.sign(leg.pos.qty);
    const template = { symbol: leg.symbol, asset_class: 'crypto', side, type: 'market', time_in_force: 'gtc' };
    if (closing && Math.abs(piece) >= Math.abs(leg.posNotional) * 0.98) {
      // Close the whole sleeve: send exactly what is held so no dust is left behind.
      template.qty = leg.pos.qtyText;
      remaining = 0;
    } else if (leg.price > 0) {
      const qty = floorToIncrement(Math.abs(piece) / leg.price, leg.qtyIncrement);
      if (!(Number(qty) > 0)) break;
      template.qty = qty;
      remaining -= Number(qty) * leg.price;
    } else {
      break;
    }
    try {
      const { order, r } = await send(template, state);
      sent += 1;
      log({ event: 'order', symbol: leg.symbol, side, qty: order.qty, id: order.client_order_id, order: r.orderId, status: r.status, targetWeight: Number(leg.w.toFixed(4)) });
    } catch (err) {
      log({ event: 'order_refused', symbol: leg.symbol, side, error: String(err.message).slice(0, 300) });
      break;
    }
    state.lastTradeAt = Date.now();
    saveState(state);
    await new Promise((r) => setTimeout(r, 800));
  }
  return sent;
}

async function cycle(state) {
  const [account, posPage] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unreadable');
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  const brake = drawdown >= CFG.ddFlat ? 0 : drawdown >= CFG.ddHalf ? 0.5 : 1;

  const held = new Map();
  for (const p of posPage.items ?? []) {
    held.set(p.symbol, { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0'), value: Number(p.market_value ?? 0) });
  }

  const targets = [];
  for (const inst of UNIVERSE) {
    const closes = await hourCloses(inst.coin);
    const sig = analyse(closes);
    const w = weightFor(sig, CFG) * brake;
    const price = sig?.last ?? 0;
    targets.push({ ...inst, sig, w, price, notional: w * equity });
    log({
      event: 'signal',
      symbol: inst.symbol,
      score: sig ? Number(sig.score.toFixed(3)) : null,
      sigmaDay: sig ? Number(sig.sigmaDay.toFixed(4)) : null,
      weight: Number(w.toFixed(4)),
      price,
    });
  }

  // Gross cap: five sleeves can each be respectable and the book still be too big. Scale the whole
  // target vector down so the sum of absolute weights stays inside the variance budget.
  let gross = 0;
  for (const t of targets) gross += Math.abs(t.w);
  if (gross > CFG.maxGross && gross > 0) {
    const scale = CFG.maxGross / gross;
    for (const t of targets) {
      t.w *= scale;
      t.notional = t.w * equity;
    }
    log({ event: 'gross_cap', gross: Number(gross.toFixed(4)), scale: Number(scale.toFixed(4)) });
  }

  const plan = [];
  const now = Date.now();
  for (const t of targets) {
    const pos = held.get(t.symbol) ?? { qty: 0, qtyText: '0', value: 0 };
    const posNotional = pos.qty * t.price;
    const delta = t.notional - posNotional;
    if (Math.abs(delta) < Math.max(CFG.minOrderNotional, CFG.band * equity)) continue;
    plan.push({ ...t, pos, posNotional, delta });
  }

  if (!plan.length) {
    log({ event: 'hold', equity: Number(equity.toFixed(2)), drawdown: Number(drawdown.toFixed(4)), brake });
    return;
  }
  if (state.lastTradeAt && now - state.lastTradeAt < CFG.tradeGapSec * 1000 && state.bootstrapped) {
    log({ event: 'gap_wait', equity: Number(equity.toFixed(2)), pending: plan.length });
    return;
  }

  // Fresh sleeves are walked in with legs; trims and full exits go out through tradeLeg.
  if (!state.bootstrapped) {
    await openLegs(plan, state);
    state.bootstrapped = true;
  } else {
    for (const leg of plan) {
      await tradeLeg(leg, state, equity);
    }
  }
  state.lastTradeAt = Date.now();
  saveState(state);
  log({ event: 'cycle_done', equity: Number(equity.toFixed(2)), drawdown: Number(drawdown.toFixed(4)), brake, orders: plan.length });
}

async function main() {
  const state = loadState();
  log({ event: 'start', commit8, symbols: UNIVERSE.map((u) => u.symbol), pollSec, cfg: CFG });
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      log({ event: 'cycle_error', error: String(err.message).slice(0, 400) });
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

main().catch((err) => {
  log({ event: 'fatal', error: String(err.message).slice(0, 400) });
  process.exit(1);
});
