import type { Candle } from "./types.ts";

/**
 * MACD (12, 26, 9) and the divergences between price swings and its histogram.
 *
 *  - regular: price makes a new extreme, momentum doesn't. The move is weakening.
 *  - hidden:  momentum makes a new extreme, price doesn't. The trend may continue.
 *
 * Swings are only taken from closed candles with PIVOT_RIGHT closed candles after them, so a signal
 * comes a little late but is not redrawn by the next tick.
 */
const FAST = 12;
const SLOW = 26;
const SIGNAL = 9;
/** Candles before the first histogram value. */
export const MACD_MIN = SLOW + SIGNAL - 1;

const PIVOT_LEFT = 3;
export const PIVOT_RIGHT = 2;
/** Distance between the two swings, in candles. */
const MIN_GAP = 5;
const MAX_GAP = 40;
/** Swings before the newest one that it is compared with, nearest first. */
const LOOKBACK = 3;
/** Differences below these don't count: price in average candle ranges, histogram as a share of its recent peak. */
const MIN_PRICE_ATR = 0.15;
const MIN_HIST_SHARE = 0.1;
/** A signal is dropped this many candles after its second swing. */
export const MAX_AGE = 30;

export interface Macd {
  /** NaN until there are enough candles. */
  macd: number[];
  signal: number[];
  hist: number[];
}

/** Exponential average that starts from the plain average of its first `n` values. */
function ema(xs: readonly number[], n: number, from = 0): number[] {
  const out = new Array<number>(xs.length).fill(Number.NaN);
  if (xs.length < from + n) return out;
  let v = 0;
  for (let i = from; i < from + n; i++) v += xs[i] / n;
  out[from + n - 1] = v;
  const k = 2 / (n + 1);
  for (let i = from + n; i < xs.length; i++) out[i] = v = xs[i] * k + v * (1 - k);
  return out;
}

export function computeMacd(closes: readonly number[]): Macd {
  const fast = ema(closes, FAST);
  const slow = ema(closes, SLOW);
  const macd = fast.map((f, i) => f - slow[i]);
  const signal = ema(macd, SIGNAL, SLOW - 1);
  return { macd, signal, hist: macd.map((m, i) => m - signal[i]) };
}

export type DivergenceKind = "BULL" | "BEAR" | "HIDDEN BULL" | "HIDDEN BEAR";

export interface Divergence {
  kind: DivergenceKind;
  /** Candle index, price and histogram extreme of the earlier (a) and later (b) swing. */
  a: Swing;
  b: Swing;
}

interface Swing {
  i: number;
  price: number;
  /** Histogram extreme within a candle of the swing, and where it is. */
  hi: number;
  hist: number;
}

/** Swing highs (`s` = 1) or lows (`s` = -1), oldest first. `end` = number of closed candles. */
function swings(candles: readonly Candle[], hist: readonly number[], end: number, s: 1 | -1): Swing[] {
  const at = (i: number) => (s === 1 ? candles[i].h : -candles[i].l);
  const out: Swing[] = [];
  for (let i = Math.max(MACD_MIN, PIVOT_LEFT); i < end - PIVOT_RIGHT; i++) {
    const p = at(i);
    let peak = true;
    for (let j = i - PIVOT_LEFT; j <= i + PIVOT_RIGHT && peak; j++) if (j !== i && (j < i ? at(j) >= p : at(j) > p)) peak = false;
    if (!peak) continue;
    let hi = i;
    for (const j of [i - 1, i + 1]) if (hist[j] * s > hist[hi] * s) hi = j;
    out.push({ i, price: s * p, hi, hist: hist[hi] });
  }
  return out;
}

/**
 * The divergence that ends at swing `b`, or null. Hidden ones must agree with the trend (MACD line
 * above zero for a bullish one, below for a bearish one).
 */
function divergenceAt(candles: readonly Candle[], m: Macd, all: readonly Swing[], n: number, s: 1 | -1): Divergence | null {
  const b = all[n];
  let range = 0;
  let peak = 0;
  const from = Math.max(MACD_MIN, b.i - MAX_GAP);
  for (let i = from; i <= b.i; i++) {
    range += (candles[i].h - candles[i].l) / (b.i - from + 1);
    peak = Math.max(peak, Math.abs(m.hist[i]));
  }
  for (let k = n - 1; k >= Math.max(0, n - LOOKBACK); k--) {
    const a = all[k];
    const gap = b.i - a.i;
    if (gap < MIN_GAP) continue;
    if (gap > MAX_GAP) break;
    const dp = (b.price - a.price) * s;
    const dh = (b.hist - a.hist) * s;
    if (Math.abs(dp) < range * MIN_PRICE_ATR || Math.abs(dh) < peak * MIN_HIST_SHARE) continue;
    // A candle in between that went further than both swings: they aren't neighbours.
    const limit = Math.max(a.price * s, b.price * s);
    let clear = true;
    for (let i = a.i + 1; i < b.i && clear; i++) if ((s === 1 ? candles[i].h : -candles[i].l) > limit) clear = false;
    if (!clear) continue;
    if (dp > 0 && dh < 0 && a.hist * s > 0) return { kind: s === 1 ? "BEAR" : "BULL", a, b };
    if (dp < 0 && dh > 0 && b.hist * s > 0 && m.macd[b.i] * s < 0) return { kind: s === 1 ? "HIDDEN BEAR" : "HIDDEN BULL", a, b };
  }
  return null;
}

/** Every divergence in the closed candles, oldest first (used to measure how they did). */
export function allDivergences(candles: readonly Candle[], m: Macd, closed = candles.length): Divergence[] {
  const out: Divergence[] = [];
  for (const s of [1, -1] as const) {
    const all = swings(candles, m.hist, closed, s);
    for (let n = 1; n < all.length; n++) {
      const d = divergenceAt(candles, m, all, n, s);
      if (d) out.push(d);
    }
  }
  return out.sort((x, y) => x.b.i - y.b.i);
}

/**
 * The newest bearish and newest bullish divergence still standing: not too old, and price hasn't gone
 * past the swing it ends at. `closed` = number of closed candles (the forming one can break a signal,
 * not make one).
 */
export function currentDivergences(candles: readonly Candle[], m: Macd, closed: number): Divergence[] {
  const last = candles.length - 1;
  const all = allDivergences(candles, m, closed);
  const out: Divergence[] = [];
  for (const s of [1, -1] as const) {
    const d = all.findLast((x) => x.kind.endsWith(s === 1 ? "BEAR" : "BULL"));
    if (!d || last - d.b.i > MAX_AGE) continue;
    let broken = false;
    for (let i = d.b.i + 1; i <= last && !broken; i++) broken = s === 1 ? candles[i].h > d.b.price : candles[i].l < d.b.price;
    if (!broken) out.push(d);
  }
  return out;
}
