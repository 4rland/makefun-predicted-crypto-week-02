// Tideline Basis Desk — live book for make.fun predicted-crypto-week-02 (crypto class).
//
// One pass every POLL_SEC: pull equity and open positions from predicted.gg, pull hourly closes for
// five Hyperliquid perps, convert each series into a volatility-scaled drift weight, and walk the
// book toward the target with orders stamped "mf1.<commit8>.<n>". The counter n lives in the state
// file so restarts never reuse one; CT_API_KEY arrives from the environment, never from this tree.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SETTINGS = {
  host: process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg',
  candles: 'https://api.hyperliquid.xyz/info',
  agent: 'Mozilla/5.0 (X11; Linux x86_64) tideline-basis-desk/2',
  // Daily equity noise a sleeve aims for; MPPM pays 365*mu - 1825*sigma^2 so variance is a cost.
  noiseTarget: Number(process.env.SIGMA_TARGET ?? 0.014),
  weightCap: Number(process.env.MAX_WEIGHT ?? 0.24),
  grossCap: Number(process.env.MAX_GROSS ?? 1.2),
  fullScore: Number(process.env.FULL_CONVICTION ?? 1.2),
  flatBelow: Number(process.env.DEADBAND ?? 0.2),
  wildNoise: Number(process.env.CRASH_VOL ?? 0.09),
  tradeBand: Number(process.env.REBALANCE_BAND ?? 0.04),
  orderFloor: Number(process.env.MIN_ORDER_NOTIONAL ?? 250),
  orderCeiling: Number(process.env.MAX_ORDER_FRAC ?? 0.24),
  breatherSec: Number(process.env.TRADE_GAP_SEC ?? 900),
  halfBrake: Number(process.env.DD_HALF ?? 0.07),
  fullBrake: Number(process.env.DD_FLAT ?? 0.15),
  pollSec: Math.max(60, Number(process.env.POLL_SEC ?? 300)),
};

const SLEEVES = [
  { ticker: 'BTC', market: 'BTC-PERP.HYPERLIQUID', grain: '0.00001' },
  { ticker: 'ETH', market: 'ETH-PERP.HYPERLIQUID', grain: '0.0001' },
  { ticker: 'SOL', market: 'SOL-PERP.HYPERLIQUID', grain: '0.01' },
  { ticker: 'HYPE', market: 'HYPE-PERP.HYPERLIQUID', grain: '0.01' },
  { ticker: 'ZEC', market: 'ZEC-PERP.HYPERLIQUID', grain: '0.01' },
];

const token = (process.env.CT_API_KEY ?? '').trim();
const stamp = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
const stateFile = process.env.STATE_PATH ?? `${process.env.HOME}/.makefun/cw02-bot-state.json`;
const journal = process.env.LOG_PATH ?? `${process.env.HOME}/makefun-hunt/runs/cw02/bot.log`;
const singlePass = process.env.ONCE === '1';

if (!token) throw new Error('CT_API_KEY is unset');
if (!/^[0-9a-f]{8}$/.test(stamp)) throw new Error('RACE_COMMIT8 must be eight hex digits');

function note(record) {
  const row = JSON.stringify({ at: new Date().toISOString(), ...record });
  try {
    mkdirSync(dirname(journal), { recursive: true });
    appendFileSync(journal, row + '\n');
  } catch {
    // journal writes are best effort
  }
  console.log(row);
}

// ---------------------------------------------------------------------------------------------
// Signal maths: hourly closes in, a signed weight out.

function average(values) {
  let sum = 0;
  for (const v of values) sum += v;
  return values.length ? sum / values.length : 0;
}

function dispersion(values) {
  if (values.length < 2) return 0;
  const mu = average(values);
  let sq = 0;
  for (const v of values) sq += (v - mu) * (v - mu);
  return Math.sqrt(sq / (values.length - 1));
}

function hourlyLogs(closes) {
  const logs = [];
  for (let k = 1; k < closes.length; k += 1) logs.push(Math.log(closes[k] / closes[k - 1]));
  return logs;
}

function driftT(closes, span) {
  if (closes.length <= span) return 0;
  const base = closes[closes.length - 1 - span];
  const head = closes[closes.length - 1];
  if (!(base > 0) || !(head > 0)) return 0;
  const move = head / base - 1;
  const noise = dispersion(hourlyLogs(closes).slice(-span));
  return noise > 0 ? move / (noise * Math.sqrt(span)) : 0;
}

function readSeries(closes) {
  if (closes.length < 170) return null;
  const hourNoise = dispersion(hourlyLogs(closes).slice(-48));
  return {
    score: 0.5 * driftT(closes, 48) + 0.5 * driftT(closes, 168),
    dayNoise: hourNoise * Math.sqrt(24),
    spot: closes[closes.length - 1],
  };
}

function sizeFor(reading, limits) {
  if (!reading) return 0;
  if (!(reading.dayNoise > 0) || reading.dayNoise > limits.wildNoise) return 0;
  const strength = Math.abs(reading.score);
  if (strength <= limits.flatBelow) return 0;
  const urge = Math.min(1, (strength - limits.flatBelow) / (limits.fullScore - limits.flatBelow));
  const room = Math.min(limits.weightCap, limits.noiseTarget / reading.dayNoise);
  const raw = room * urge;
  return Math.sign(reading.score) * Math.max(0, Math.min(limits.weightCap, raw));
}

function snapQty(amount, grain) {
  const text = String(grain);
  const places = text.includes('.') ? text.split('.')[1].length : 0;
  const scale = 10 ** places;
  const step = Math.max(1, Math.round(Number(grain) * scale));
  const units = Math.floor(amount * scale + 1e-9);
  const aligned = Math.floor(units / step) * step;
  return (aligned / scale).toFixed(places);
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------------------------
// Transport: Hyperliquid candles, predicted.gg account and orders.

async function grab(url, options, limitMs = 30000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(limitMs) });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${raw.slice(0, 240)}`);
  return raw ? JSON.parse(raw) : null;
}

function venue(path, options = {}) {
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'user-agent': SETTINGS.agent,
    ...(options.headers ?? {}),
  };
  return grab(SETTINGS.host + path, { ...options, headers });
}

async function hourBars(ticker) {
  const since = Date.now() - 200 * 3600 * 1000;
  const rows = await grab(
    SETTINGS.candles,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': SETTINGS.agent },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: ticker, interval: '1h', startTime: since } }),
    },
    20000,
  );
  if (!Array.isArray(rows)) throw new Error(`no hourly bars for ${ticker}`);
  const closes = [];
  for (const bar of rows) {
    const px = Number(bar.c);
    if (Number.isFinite(px) && px > 0) closes.push(px);
  }
  return closes;
}

// ---------------------------------------------------------------------------------------------
// State + order counter. The counter lives on disk: a helper or a restart may advance it, and
// reusing a value for a different body comes back as idempotency_conflict.

function readDesk() {
  if (existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!Number.isFinite(saved.seq)) saved.seq = Math.floor(Date.now() / 1000);
    return saved;
  }
  return { seq: Math.floor(Date.now() / 1000), highWater: 0, seeded: false, lastOrderAt: 0 };
}

function writeDesk(book) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(book) + '\n', 'utf8');
}

class SpentId extends Error {}

async function handOff(payload) {
  try {
    const reply = await venue('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
    return { booking: reply?.receipt?.order_id ?? reply?.order?.id ?? '', state: reply?.order?.status ?? 'accepted' };
  } catch (err) {
    if (String(err.message).includes('idempotency_conflict')) throw new SpentId(err.message);
    throw err;
  }
}

function freshId(book) {
  if (existsSync(stateFile)) {
    const stored = Number(JSON.parse(readFileSync(stateFile, 'utf8')).seq);
    if (Number.isFinite(stored) && stored > book.seq) book.seq = stored;
  }
  book.seq += 1;
  return `mf1.${stamp}.${book.seq}`;
}

async function fire(draft, book) {
  for (let tries = 0; tries < 40; tries += 1) {
    const payload = { ...draft, client_order_id: freshId(book) };
    try {
      const outcome = await handOff(payload);
      writeDesk(book);
      return { payload, outcome };
    } catch (err) {
      writeDesk(book); // a burned id must stay burned, or every pass retries the same one
      if (!(err instanceof SpentId)) throw err;
    }
  }
  throw new Error('client_order_id space is exhausted');
}

// ---------------------------------------------------------------------------------------------
// Book keeping: seed a fresh sleeve in legs, otherwise work the net delta in chunks.

async function seedLegs(todo, book) {
  const cap = Math.max(1, Number(process.env.BOOTSTRAP_LEGS ?? 6));
  for (const item of todo) {
    const fits = Math.floor(Math.abs(item.delta) / (SETTINGS.orderFloor * 1.2));
    const pieces = Math.max(1, Math.min(cap, fits));
    const slice = item.delta / pieces;
    if (Math.abs(slice) < SETTINGS.orderFloor) continue;
    for (let j = 0; j < pieces; j += 1) {
      const draft = {
        symbol: item.market,
        asset_class: 'crypto',
        side: slice >= 0 ? 'buy' : 'sell',
        type: 'market',
        notional: Math.abs(slice).toFixed(2),
        time_in_force: 'gtc',
      };
      try {
        const { payload, outcome } = await fire(draft, book);
        note({ event: 'seed', symbol: item.market, side: payload.side, notional: payload.notional, id: payload.client_order_id, order: outcome.booking, state: outcome.state });
      } catch (err) {
        note({ event: 'seed_refused', symbol: item.market, error: String(err.message).slice(0, 280) });
      }
      writeDesk(book);
      await pause(1200);
    }
  }
}

async function workLeg(item, book, equity) {
  const ceiling = SETTINGS.orderCeiling * equity; // the venue refuses one order above 25% of equity
  let left = item.delta;
  let sent = 0;
  for (let step = 0; step < 8 && Math.abs(left) > 1e-6; step += 1) {
    const part = Math.sign(left) * Math.min(Math.abs(left), ceiling);
    const draft = { symbol: item.market, asset_class: 'crypto', side: part > 0 ? 'buy' : 'sell', type: 'market', time_in_force: 'gtc' };
    const exiting = item.held.qty !== 0 && Math.sign(part) !== Math.sign(item.held.qty);
    if (exiting && Math.abs(part) >= Math.abs(item.heldValue) * 0.98) {
      draft.qty = item.held.text; // close whole: send exactly what is held, no dust left behind
      left = 0;
    } else if (item.spot > 0) {
      const qty = snapQty(Math.abs(part) / item.spot, item.grain);
      if (!(Number(qty) > 0)) break;
      draft.qty = qty;
      left -= Number(qty) * item.spot;
    } else {
      break;
    }
    try {
      const { payload, outcome } = await fire(draft, book);
      sent += 1;
      note({ event: 'order', symbol: item.market, side: payload.side, qty: payload.qty, id: payload.client_order_id, order: outcome.booking, state: outcome.state, weight: Number(item.w.toFixed(4)) });
    } catch (err) {
      note({ event: 'order_refused', symbol: item.market, side: draft.side, error: String(err.message).slice(0, 280) });
      break;
    }
    book.lastOrderAt = Date.now();
    writeDesk(book);
    await pause(800);
  }
  return sent;
}

// ---------------------------------------------------------------------------------------------
// One pass of the desk.

async function turn(book) {
  const [purse, open] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
  const equity = Number(purse.equity);
  if (!(equity > 0)) throw new Error('equity unreadable');
  book.highWater = Math.max(book.highWater || 0, equity);
  const drop = book.highWater > 0 ? 1 - equity / book.highWater : 0;
  const brake = drop >= SETTINGS.fullBrake ? 0 : drop >= SETTINGS.halfBrake ? 0.5 : 1;

  const heldMap = new Map();
  for (const row of open.items ?? []) {
    heldMap.set(row.symbol, { qty: Number(row.qty ?? 0), text: String(row.qty ?? '0'), value: Number(row.market_value ?? 0) });
  }

  const wanted = [];
  for (const sleeve of SLEEVES) {
    const closes = await hourBars(sleeve.ticker);
    const reading = readSeries(closes);
    const w = sizeFor(reading, SETTINGS) * brake;
    const spot = reading ? reading.spot : 0;
    wanted.push({ ...sleeve, reading, w, spot, goal: w * equity });
    note({
      event: 'signal',
      symbol: sleeve.market,
      score: reading ? Number(reading.score.toFixed(3)) : null,
      dayNoise: reading ? Number(reading.dayNoise.toFixed(4)) : null,
      weight: Number(w.toFixed(4)),
      spot,
    });
  }

  // Five sleeves can each be modest and the book still be too big; scale the vector so the sum of
  // absolute weights stays inside the variance budget.
  let exposure = 0;
  for (const item of wanted) exposure += Math.abs(item.w);
  if (exposure > SETTINGS.grossCap && exposure > 0) {
    const shrink = SETTINGS.grossCap / exposure;
    for (const item of wanted) {
      item.w *= shrink;
      item.goal = item.w * equity;
    }
    note({ event: 'gross_trim', exposure: Number(exposure.toFixed(4)), shrink: Number(shrink.toFixed(4)) });
  }

  const todo = [];
  for (const item of wanted) {
    const held = heldMap.get(item.market) ?? { qty: 0, text: '0', value: 0 };
    const heldValue = held.qty * item.spot;
    const delta = item.goal - heldValue;
    if (Math.abs(delta) < Math.max(SETTINGS.orderFloor, SETTINGS.tradeBand * equity)) continue;
    todo.push({ ...item, held, heldValue, delta });
  }

  if (!todo.length) {
    note({ event: 'rest', equity: Number(equity.toFixed(2)), drop: Number(drop.toFixed(4)), brake });
    return;
  }
  if (book.lastOrderAt && Date.now() - book.lastOrderAt < SETTINGS.breatherSec * 1000 && book.seeded) {
    note({ event: 'cool_off', equity: Number(equity.toFixed(2)), queued: todo.length });
    return;
  }
  if (!book.seeded) {
    await seedLegs(todo, book);
    book.seeded = true;
  } else {
    for (const item of todo) await workLeg(item, book, equity);
  }
  book.lastOrderAt = Date.now();
  writeDesk(book);
  note({ event: 'turn_done', equity: Number(equity.toFixed(2)), drop: Number(drop.toFixed(4)), brake, legs: todo.length });
}

async function run() {
  const book = readDesk();
  note({ event: 'awake', stamp, markets: SLEEVES.map((s) => s.market), pollSec: SETTINGS.pollSec });
  for (;;) {
    try {
      await turn(book);
    } catch (err) {
      note({ event: 'turn_error', error: String(err.message).slice(0, 400) });
    }
    if (singlePass) break;
    await pause(SETTINGS.pollSec * 1000);
  }
}

function checkMaths() {
  const ok = (cond, label) => {
    if (!cond) throw new Error(`check failed: ${label}`);
  };
  const ramp = Array.from({ length: 200 }, (_, i) => 100 * 1.01 ** i);
  const flat = Array.from({ length: 200 }, () => 100);
  const saw = Array.from({ length: 200 }, (_, i) => 100 * (i % 2 ? 1.004 : 1));
  const up = readSeries(ramp);
  ok(up.score > 3, 'ramp is a strong long');
  ok(readSeries(flat).score === 0, 'flat has no score');
  ok(Math.abs(readSeries(saw).score) < 1, 'sawtooth is small');
  const probe = { noiseTarget: 0.014, weightCap: 0.24, fullScore: 1.2, flatBelow: 0.2, wildNoise: 0.09 };
  ok(sizeFor(up, probe) > 0 && sizeFor(up, probe) <= 0.24, 'long size in range');
  ok(sizeFor({ score: -up.score, dayNoise: up.dayNoise }, probe) < 0, 'short size below zero');
  ok(sizeFor({ score: 0.1, dayNoise: 0.02 }, probe) === 0, 'inside deadband stays flat');
  ok(sizeFor({ score: 5, dayNoise: 0.2 }, probe) === 0, 'wild noise stands down');
  ok(snapQty(0.00405999, '0.00001') === '0.00405', 'floor to five places');
  ok(snapQty(1.239, '0.01') === '1.23', 'floor to two places');
  console.log('desk check ok');
}

if (process.argv.includes('--selftest')) {
  checkMaths();
} else {
  run().catch((err) => {
    note({ event: 'fatal', error: String(err.message).slice(0, 400) });
    process.exit(1);
  });
}
