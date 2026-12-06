// BTC Ledger bot: conservative trend-following in BTC terms, built to keep BTC.
//
// Score = final BTC x (1 - worst drawdown), so this bot treats drawdown as the enemy and
// upside as a bonus. It holds at most one position, sized at the minimum 20% of total
// holdings, enters only on an established uptrend (fast EMA above slow EMA, price above
// both), exits on trend break or a small give-back from the position's peak, and stops
// opening positions entirely if its own equity estimate draws down past a hard brake.
// Every order fills at the next candle's open with a 0.3% fee, so it trades rarely.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, one JSON
// decision per line on stdout, answered before the next line is read. Prices are pBTC
// integer strings; all money math below is exact BigInt, mirroring the house ledger.
// No imports, no randomness, no clock: the same lines always get the same answers.

const STEP_MS = 900_000;
const SCALE = 1_000_000_000_000n; // 10^12: pBTC per BTC, and quantity units per whole asset
const START_BTC = 1_000_000_000_000n;
const FEE_NUM = 9970n; // 0.3% fee: fills keep 9970/10000

const BUY_PCT = 20; // minimum size the market allows: caps any single position's drawdown share
const EMA_FAST = 12;
const EMA_SLOW = 48;
const MIN_HISTORY = 12; // candles per asset before its trend counts
const MIN_SPREAD = 0.0015; // fast EMA must clear the slow by 0.15%: a trend, not noise
const VOL_WINDOW = 24; // candles of 15-minute returns behind the volatility gate
const VOL_CAP = 0.005; // no entries while 15-minute realized volatility runs over 0.5%
const TRAIL_STOP = 0.012; // exit if the position's mark falls 1.2% below its peak mark
const MAX_HOLD_STEPS = 64; // 16 hours, then take whatever the trend gave
const COOLDOWN_STEPS = 16; // 4 hours flat after an exit before the next entry
const BRAKE_DD = 0.01; // stop opening positions once estimated equity is 1% below its peak
const LAST_ENTRY_STEP = 276; // of 288: no fresh entries this late (a last-step order never fills)
const FALLBACK_STEP = 232; // if nothing has filled by here, take one small qualifying buy (prize bar: >=1 trade)

type Side = 'buy' | 'sell';

interface Pending {
  side: Side;
  pct: number;
  t: number; // decision time (close of the candle answered)
}

interface AssetState {
  closes: number[]; // BTC-quoted closes as floats, for EMA only
  rets: number[]; // last VOL_WINDOW 15-minute returns, for the volatility gate
  emaFast: number;
  emaSlow: number;
  lastClose: bigint; // pBTC, exact
  lastT: number;
  qty: bigint; // held quantity, 10^-12 units
  pending: Pending | null;
  entryStep: number; // step index when the current position filled
  peakMark: bigint; // highest position value (pBTC) seen since entry
}

const assets = new Map<string, AssetState>();
let btc = START_BTC;
let stepIndex = -1; // distinct candle times seen, minus one
let lastStepT = -1;
let heldAsset: string | null = null;
let cooldownUntil = -1;
let filledTrades = 0;
let equityPeak = Number(START_BTC);
let braked = false;

function freshAsset(): AssetState {
  return {
    closes: [],
    rets: [],
    emaFast: 0,
    emaSlow: 0,
    lastClose: 0n,
    lastT: -1,
    qty: 0n,
    pending: null,
    entryStep: -1,
    peakMark: 0n,
  };
}

/** Total holdings E in pBTC: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btc;
  for (const a of assets.values()) {
    if (a.qty > 0n && a.lastClose > 0n) e += (a.qty * a.lastClose) / SCALE;
  }
  return e;
}

/** Apply this asset's pending order if it fills at this candle's open (next step only). */
function applyFill(a: AssetState, asset: string, t: number, open: bigint): void {
  const p = a.pending;
  a.pending = null;
  if (p === null || t !== p.t + STEP_MS) return; // no candle at the next step: order died
  if (p.side === 'buy') {
    const spend = (totalHoldings() * BigInt(p.pct)) / 100n;
    if (spend > btc || spend <= 0n) return;
    const qty = ((spend * FEE_NUM) / 10_000n) * SCALE / open;
    if (qty <= 0n) return;
    btc -= spend;
    a.qty += qty;
    a.entryStep = stepIndex;
    a.peakMark = (a.qty * a.lastClose) / SCALE;
    heldAsset = asset;
    filledTrades += 1;
  } else {
    if (a.qty <= 0n) return;
    const want = ((totalHoldings() * BigInt(p.pct)) / 100n) * SCALE / a.lastClose;
    const qty = want >= a.qty ? a.qty : want;
    if (qty <= 0n) return;
    btc += ((qty * open) / SCALE) * FEE_NUM / 10_000n;
    a.qty -= qty;
    if (a.qty === 0n) {
      heldAsset = null;
      cooldownUntil = stepIndex + COOLDOWN_STEPS;
    }
    filledTrades += 1;
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return { action: 'hold' };
  }
  const tt = t as number;
  const openI = BigInt(open);
  const closeI = BigInt(close);
  if (tt !== lastStepT) {
    lastStepT = tt;
    stepIndex += 1;
  }
  let a = assets.get(asset);
  if (a === undefined) assets.set(asset, (a = freshAsset()));

  applyFill(a, asset, tt, openI);
  a.lastClose = closeI;
  a.lastT = tt;

  // EMA update on the float close (indicator only; money stays in BigInt).
  const cf = Number(closeI);
  const prevClose = a.closes.length > 0 ? a.closes[a.closes.length - 1] : 0;
  if (prevClose > 0) {
    a.rets.push(cf / prevClose - 1);
    if (a.rets.length > VOL_WINDOW) a.rets.shift();
  }
  a.closes.push(cf);
  const kf = 2 / (EMA_FAST + 1);
  const ks = 2 / (EMA_SLOW + 1);
  a.emaFast = a.closes.length === 1 ? cf : a.emaFast + kf * (cf - a.emaFast);
  a.emaSlow = a.closes.length === 1 ? cf : a.emaSlow + ks * (cf - a.emaSlow);

  // Portfolio brake on the equity estimate (marks at latest closes, as the scorer does).
  const equity = Number(totalHoldings());
  if (equity > equityPeak) equityPeak = equity;
  if (!braked && equityPeak > 0 && (equityPeak - equity) / equityPeak > BRAKE_DD) braked = true;

  // --- exit rules for the one open position ---
  if (heldAsset === asset && a.qty > 0n) {
    const mark = (a.qty * closeI) / SCALE;
    if (mark > a.peakMark) a.peakMark = mark;
    const giveBack = a.peakMark > 0n ? Number(a.peakMark - mark) / Number(a.peakMark) : 0;
    const trendBroken = cf < a.emaFast;
    const heldTooLong = stepIndex - a.entryStep >= MAX_HOLD_STEPS;
    if (trendBroken || giveBack >= TRAIL_STOP || heldTooLong) {
      a.pending = { side: 'sell', pct: 100, t: tt };
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  // --- entry rules, only while flat ---
  if (heldAsset !== null || braked) return { action: 'hold' };
  if (stepIndex < cooldownUntil || stepIndex > LAST_ENTRY_STEP) return { action: 'hold' };
  if (a.closes.length < MIN_HISTORY) return { action: 'hold' };
  // Volatility gate: entering into turbulence buys the drawdown the score punishes.
  if (a.rets.length >= 12) {
    const mean = a.rets.reduce((s, r) => s + r, 0) / a.rets.length;
    const vol = Math.sqrt(a.rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / a.rets.length);
    if (vol > VOL_CAP) return { action: 'hold' };
  }
  const spread = a.emaSlow > 0 ? a.emaFast / a.emaSlow - 1 : 0;
  const uptrend = spread > MIN_SPREAD && cf > a.emaSlow && cf > a.emaFast;
  const fallback = filledTrades === 0 && stepIndex >= FALLBACK_STEP && cf > a.emaFast;
  if (uptrend || fallback) {
    a.pending = { side: 'buy', pct: BUY_PCT, t: tt };
    return { action: 'buy', pct: BUY_PCT };
  }
  return { action: 'hold' };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
