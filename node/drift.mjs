// Signal maths for Tideline Basis Desk: hourly closes in, a signed drift weight out.
// Kept apart from the trader so the numbers can be checked on their own (node drift.mjs --selftest).
//
// The race is scored on annualized MPPM(gamma=10), approximately 365*mu - 1825*sigma^2, so the
// model is deliberately slow and vol-scaled: only sustained moves (48h and 7d trend t-stats) earn
// a position, and each position's notional is set so the sleeve carries a fixed daily equity noise.

/** Mean of a numeric array. */
export function mean(xs) {
  let total = 0;
  for (const x of xs) total += x;
  return xs.length ? total / xs.length : 0;
}

/** Sample standard deviation (n-1) of a numeric array; 0 when there is nothing to spread. */
export function stdev(xs) {
  if (xs.length < 2) return 0;
  const mu = mean(xs);
  let acc = 0;
  for (const x of xs) acc += (x - mu) ** 2;
  return Math.sqrt(acc / (xs.length - 1));
}

/** Log returns between consecutive closes. */
export function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i += 1) out.push(Math.log(closes[i] / closes[i - 1]));
  return out;
}

/**
 * Trend t-stat over `hours` hourly bars, in units of the asset's own noise:
 * (close/close[-n] - 1) / (sigma_hour * sqrt(n)). A steady climb scores high, a whipsaw around
 * flat scores near zero whatever its size.
 */
export function trendTStat(closes, hours) {
  if (closes.length <= hours) return 0;
  const past = closes[closes.length - 1 - hours];
  const now = closes[closes.length - 1];
  if (!(past > 0) || !(now > 0)) return 0;
  const ret = now / past - 1;
  const sigmaHour = stdev(logReturns(closes).slice(-hours));
  if (!(sigmaHour > 0)) return 0;
  return ret / (sigmaHour * Math.sqrt(hours));
}

/**
 * Read a symbol's hourlies.
 * score: blended 48h/7d trend t-stat (the weekly leg carries the thesis, the 48h leg times it).
 * sigmaDay: the last 48 hourly log returns scaled to a day, the size of one day's noise.
 */
export function analyse(closes) {
  if (closes.length < 170) return null;
  const sigmaHour = stdev(logReturns(closes).slice(-48));
  const sigmaDay = sigmaHour * Math.sqrt(24);
  const score = 0.5 * trendTStat(closes, 48) + 0.5 * trendTStat(closes, 168);
  return { score, sigmaDay, last: closes[closes.length - 1] };
}

/**
 * Signed notional weight (fraction of equity) for one asset.
 * No position below the deadband; above it conviction ramps linearly to full size at `fullConviction`.
 * Size is capped so a sleeve carries about `sigmaTarget` of daily equity noise, never more than
 * `maxWeight`, and never more than that budget allows for the asset's own noise.
 */
export function weightFor(sig, cfg) {
  if (!sig) return 0;
  const { sigmaTarget, maxWeight, fullConviction, deadband, crashVol } = cfg;
  if (!(sig.sigmaDay > 0) || sig.sigmaDay > crashVol) return 0;
  const abs = Math.abs(sig.score);
  if (abs <= deadband) return 0;
  const conviction = Math.min(1, (abs - deadband) / (fullConviction - deadband));
  if (conviction <= 0) return 0;
  const volBudget = Math.min(maxWeight, sigmaTarget / sig.sigmaDay);
  const w = volBudget * conviction;
  return Math.sign(sig.score) * Math.max(0, Math.min(maxWeight, w));
}

/** Floor a quantity to a decimal increment without floating drift. */
export function floorToIncrement(qty, increment) {
  const inc = String(increment);
  const decimals = inc.includes('.') ? inc.split('.')[1].length : 0;
  const scale = 10 ** decimals;
  const step = Math.max(1, Math.round(Number(increment) * scale));
  const units = Math.floor(qty * scale + 1e-9);
  const stepped = Math.floor(units / step) * step;
  return (stepped / scale).toFixed(decimals);
}

function assert(cond, label) {
  if (!cond) throw new Error(`selftest failed: ${label}`);
}

if (process.argv.includes('--selftest')) {
  // A straight ramp of 1%/h closes must score strongly positive; a flat line must score 0.
  const ramp = Array.from({ length: 200 }, (_, i) => 100 * 1.01 ** i);
  const flat = Array.from({ length: 200 }, () => 100);
  const zig = Array.from({ length: 200 }, (_, i) => 100 * (i % 2 ? 1.004 : 1));
  const rampSig = analyse(ramp);
  assert(rampSig.score > 3, 'ramp scores high');
  assert(analyse(flat).score === 0, 'flat scores zero');
  assert(Math.abs(analyse(zig).score) < 1, 'zigzag scores near zero');
  const cfg = { sigmaTarget: 0.014, maxWeight: 0.24, fullConviction: 1.2, deadband: 0.2, crashVol: 0.09 };
  assert(weightFor(rampSig, cfg) > 0 && weightFor(rampSig, cfg) <= 0.24, 'long weight in range');
  assert(weightFor({ score: -rampSig.score, sigmaDay: rampSig.sigmaDay }, cfg) < 0, 'short weight is negative');
  assert(weightFor({ score: 0.1, sigmaDay: 0.02 }, cfg) === 0, 'inside deadband is flat');
  assert(weightFor({ score: 5, sigmaDay: 0.2 }, cfg) === 0, 'crash vol stands the sleeve down');
  assert(weightFor(analyse(flat), cfg) === 0, 'no signal, no weight');
  assert(floorToIncrement(0.00405999, '0.00001') === '0.00405', 'qty floor to increment');
  assert(floorToIncrement(1.239, '0.01') === '1.23', 'qty floor two decimals');
  console.log('drift selftest ok');
}
