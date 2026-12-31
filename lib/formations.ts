import type { BiasResult } from "./biasScore.ts";
import type { Candle } from "./types.ts";

/**
 * Geometric chart-formation detector with a bias-weighted breakout estimate.
 *
 *   1. Fractal pivots over the trailing 50 candles (5-bar: i-2..i+2), last ≤ 5 of each side.
 *   2. Least-squares rails through the pivot highs / lows, shifted so the upper rail bounds every
 *      pivot high and the lower rail every pivot low. Slopes are normalized by ATR (per bar).
 *   3. Classification: wedges, triangles, then channels / ranges.
 *   4. Breakout: direction from the flow bias when it is decisive (|net| ≥ 5), otherwise from the
 *      pattern's classical bias; trigger on the breakout-side rail ≤ 6 bars ahead (or at the apex),
 *      target = trigger ± clamp(0.75 × starting height, 1.2 ATR, 4.5 ATR).
 *
 * Pure and allocation-light: ~50 candles in, well under a millisecond.
 */

export const FORMATION_PATTERNS = [
  "FALLING WEDGE",
  "RISING WEDGE",
  "SYMMETRICAL TRIANGLE",
  "ASCENDING TRIANGLE",
  "DESCENDING TRIANGLE",
  "ASCENDING CHANNEL",
  "DESCENDING CHANNEL",
  "HORIZONTAL RANGE",
] as const;
export type FormationPattern = (typeof FORMATION_PATTERNS)[number];

/** Which rail price left through. */
export type Breakout = "UP" | "DOWN";

export type FormationDirection = "BULLISH" | "BEARISH";
export type FormationConfidence = "HIGH" | "MODERATE" | "LOW";

export interface Rail {
  /** Price per bar. */
  m: number;
  /** Price at window index 0. */
  b: number;
}

export interface Pivot {
  /** Index in `times` (the analysis window). */
  i: number;
  price: number;
}

export interface Formation {
  pattern: FormationPattern;
  direction: FormationDirection;
  confidence: FormationConfidence;
  /**
   * Set once a candle has closed outside the rails since the pattern formed, or while the live price
   * is outside. null = still intact. Wicks through a rail don't count.
   */
  brokeOut: Breakout | null;
  /** Margin past a rail (price) that still counts as inside. */
  tol: number;
  /** Classical (pattern-only) direction, before the flow bias. */
  classical: FormationDirection;
  upper: Rail;
  lower: Rail;
  /** ATR-normalized slopes (per bar). */
  nu: number;
  nl: number;
  pivotHighs: Pivot[];
  pivotLows: Pivot[];
  /** First pivot index: where the rails are drawn from. */
  startIndex: number;
  lastIndex: number;
  breakoutIndex: number;
  /** Rail intersection (fractional index), null for parallel / diverging rails. */
  apexIndex: number | null;
  heightStart: number;
  heightNow: number;
  /** Fraction of candle bodies between the rails from startIndex to lastIndex. */
  inside: number;
  trigger: number;
  target: number;
  invalid: number;
  /** (target - current) / current × 100. */
  targetPct: number;
  /** Whether trigger and target are worth showing: not after a breakout, nor when steep rails on a
   *  volatile series put them at or below zero or on the wrong side of the price. */
  estimate: boolean;
  current: number;
  /** Open time of each window candle (index -> ms), and the candle interval for extrapolation. */
  times: number[];
  stepMs: number;
}

export interface FormationOptions {
  /** Candle interval (ms). Enables the "drop a barely started live candle" rule and index -> time. */
  intervalMs?: number;
  /** Evaluation time (ms). Default: Date.now(). */
  now?: number;
  /** Live price for targetPct and the breakout check (default: last close). */
  currentPrice?: number;
}

const WINDOW = 50;
const MAX_PIVOTS = 5;
const MIN_PIVOTS = 3;

export const railAt = (r: Rail, i: number): number => r.m * i + r.b;

/** Side of the rails `price` is on at bar `i`, or null while it is inside them (± `tol`). */
export function outsideRails(upper: Rail, lower: Rail, i: number, price: number, tol: number): Breakout | null {
  if (price > railAt(upper, i) + tol) return "UP";
  if (price < railAt(lower, i) - tol) return "DOWN";
  return null;
}

/** Mean true range over the last `n` candles (Wilder TR, simple mean). 0 for < 2 candles. */
export function averageTrueRange(candles: readonly Candle[], n = 14): number {
  const len = candles.length;
  if (len < 2) return len === 1 ? Math.max(0, candles[0].h - candles[0].l) : 0;
  const from = Math.max(1, len - n);
  let sum = 0;
  for (let i = from; i < len; i++) {
    const c = candles[i];
    const pc = candles[i - 1].c;
    sum += Math.max(c.h - c.l, Math.abs(c.h - pc), Math.abs(c.l - pc));
  }
  return sum / (len - from);
}

function fitRail(pts: readonly Pivot[], bound: "above" | "below"): Rail {
  const n = pts.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const p of pts) {
    sx += p.i;
    sy += p.price;
    sxx += p.i * p.i;
    sxy += p.i * p.price;
  }
  const den = n * sxx - sx * sx;
  const m = den !== 0 ? (n * sxy - sx * sy) / den : 0;
  let b = (sy - m * sx) / n;
  // Clamp: shift the line so it bounds every pivot on its side.
  let shift = 0;
  for (const p of pts) {
    const d = p.price - (m * p.i + b);
    shift = bound === "above" ? Math.max(shift, d) : Math.min(shift, d);
  }
  b += shift;
  return { m, b };
}

/**
 * Swing points: candles at least as extreme as the two on each side. A run of equal extremes is one
 * swing, and only when price came from and left to the same side (a pause mid-move isn't a swing).
 */
function swings(v: readonly number[]): Pivot[] {
  const out: Pivot[] = [];
  for (let i = 2, end; i < v.length - 2; i = end + 1) {
    end = i;
    while (end + 1 < v.length && v[end + 1] === v[i]) end++;
    if (end > v.length - 3 || v[i - 1] >= v[i] || v[i - 2] > v[i] || v[end + 2] > v[i]) continue;
    if (v[end + 1] > v[i]) continue;
    const prev = out[out.length - 1];
    if (!(prev && i - prev.i <= 2 && prev.price === v[i])) out.push({ i, price: v[i] });
  }
  return out;
}

function pivots(c: readonly Candle[]): { highs: Pivot[]; lows: Pivot[] } {
  const lows = swings(c.map((x) => -x.l)).map((p) => ({ i: p.i, price: -p.price }));
  return { highs: swings(c.map((x) => x.h)).slice(-MAX_PIVOTS), lows: lows.slice(-MAX_PIVOTS) };
}

const signDir = (v: number): FormationDirection => (v >= 0 ? "BULLISH" : "BEARISH");

/**
 * Detects the active formation on `candles` (oldest first, one timeframe). `atr` is the per-candle
 * ATR of the same series (pass averageTrueRange(candles) if you don't have one). Returns null when
 * there aren't enough pivots, the rails cross, fewer than 75% of candles sit inside them, or no
 * pattern rule matches.
 */
export function detectChartFormation(
  candles: readonly Candle[],
  bias: Pick<BiasResult, "netScore" | "priceScore" | "cvdScore">,
  atr: number,
  opts: FormationOptions = {},
): Formation | null {
  if (!(atr > 0) || !Number.isFinite(atr) || candles.length < 10) return null;
  let src = candles;
  const last0 = src[src.length - 1];
  if (opts.intervalMs && opts.intervalMs > 0) {
    const now = opts.now ?? Date.now();
    // An unclosed candle with < 25% of its interval elapsed is mostly noise: leave it out.
    if (now - last0.t < opts.intervalMs * 0.25) {
      src = src.slice(0, -1);
      atr = averageTrueRange(src);
    }
  }
  const win = src.slice(-WINDOW);
  const n = win.length;
  if (n < 10) return null;
  const { highs, lows } = pivots(win);
  if (highs.length < MIN_PIVOTS || lows.length < MIN_PIVOTS) return null;

  const upper = fitRail(highs, "above");
  const lower = fitRail(lows, "below");
  const lastIndex = n - 1;
  const heightNow = railAt(upper, lastIndex) - railAt(lower, lastIndex);
  if (!(heightNow > 0)) return null;
  const startIndex = Math.min(highs[0].i, lows[0].i);
  const heightStart = railAt(upper, startIndex) - railAt(lower, startIndex);
  const tol = 0.1 * atr;
  let inside = 0;
  for (let i = startIndex; i <= lastIndex; i++) {
    const c = win[i];
    if (Math.max(c.o, c.c) <= railAt(upper, i) + tol && Math.min(c.o, c.c) >= railAt(lower, i) - tol) inside++;
  }
  const insideFrac = inside / (lastIndex - startIndex + 1);
  if (insideFrac < 0.75) return null;

  const nu = upper.m / atr;
  const nl = lower.m / atr;
  const dm = upper.m - lower.m;
  const apexRaw = dm < 0 ? (lower.b - upper.b) / dm : null; // converging only
  const apexIndex = apexRaw !== null && Number.isFinite(apexRaw) ? apexRaw : null;
  const apexAhead = apexIndex === null ? null : apexIndex - lastIndex;

  let pattern: FormationPattern | null = null;
  if (nu < -0.035 && nl < -0.015 && nu < nl * 1.15) pattern = "FALLING WEDGE";
  else if (nl > 0.035 && nu > 0.015 && nl > nu * 1.15) pattern = "RISING WEDGE";
  else if (nu < -0.03 && nl > 0.03 && apexAhead !== null && apexAhead >= 2 && apexAhead <= 24) pattern = "SYMMETRICAL TRIANGLE";
  else if (Math.abs(nu) <= 0.03 && nl > 0.03) pattern = "ASCENDING TRIANGLE";
  else if (Math.abs(nl) <= 0.03 && nu < -0.03) pattern = "DESCENDING TRIANGLE";
  else if (Math.abs(nu - nl) <= 0.025) {
    const touch = 0.15 * atr;
    const upTouches = highs.filter((p) => railAt(upper, p.i) - p.price <= touch).length;
    const loTouches = lows.filter((p) => p.price - railAt(lower, p.i) <= touch).length;
    if (upTouches >= 2 && loTouches >= 2) {
      const mid = (nu + nl) / 2;
      pattern = mid > 0.015 ? "ASCENDING CHANNEL" : mid < -0.015 ? "DESCENDING CHANNEL" : "HORIZONTAL RANGE";
    }
  }
  if (!pattern) return null;

  const flowSign = bias.priceScore + bias.cvdScore;
  const classical: FormationDirection =
    pattern === "FALLING WEDGE" || pattern === "ASCENDING TRIANGLE"
      ? "BULLISH"
      : pattern === "RISING WEDGE" || pattern === "DESCENDING TRIANGLE"
        ? "BEARISH"
        : signDir(flowSign);
  const net = Number.isFinite(bias.netScore) ? bias.netScore : 0;
  const direction: FormationDirection = net >= 5 ? "BULLISH" : net <= -5 ? "BEARISH" : classical;

  const ahead = lastIndex + 6;
  const breakoutIndex = Math.max(lastIndex + 1, apexIndex !== null && apexIndex > lastIndex ? Math.min(ahead, apexIndex) : ahead);
  const move = Math.min(4.5 * atr, Math.max(1.2 * atr, Math.abs(heightStart) * 0.75));
  const bull = direction === "BULLISH";
  const trigger = bull ? railAt(upper, breakoutIndex) : railAt(lower, breakoutIndex);
  const target = bull ? trigger + move : trigger - move;
  const invalid = bull ? railAt(lower, lastIndex) : railAt(upper, lastIndex);
  const current = opts.currentPrice && opts.currentPrice > 0 ? opts.currentPrice : win[lastIndex].c;

  // Intact or broken out? The pattern exists from the third pivot on each side; closed candles after
  // that count, then the live price on the bar that is forming now.
  const formedAt = Math.max(highs[MIN_PIVOTS - 1].i, lows[MIN_PIVOTS - 1].i);
  const step = opts.intervalMs ?? 0;
  const forming = step > 0 && (opts.now ?? Date.now()) < win[lastIndex].t + step;
  let brokeOut: Breakout | null = null;
  for (let i = formedAt + 1; i <= (forming ? lastIndex - 1 : lastIndex); i++) {
    brokeOut = outsideRails(upper, lower, i, win[i].c, tol) ?? brokeOut;
  }
  brokeOut = outsideRails(upper, lower, src === candles ? lastIndex : lastIndex + 1, current, tol) ?? brokeOut;

  const targetPct = current > 0 ? ((target - current) / current) * 100 : 0;
  const netSign: FormationDirection | null = net > 0 ? "BULLISH" : net < 0 ? "BEARISH" : null;
  const absNet = Math.abs(net);
  const confidence: FormationConfidence =
    netSign === classical && absNet >= 14 ? "HIGH" : absNet >= 8 ? "MODERATE" : "LOW";

  const stepMs =
    opts.intervalMs && opts.intervalMs > 0 ? opts.intervalMs : n > 1 ? (win[lastIndex].t - win[0].t) / lastIndex || 60_000 : 60_000;

  return {
    pattern,
    direction,
    confidence,
    brokeOut,
    tol,
    classical,
    upper,
    lower,
    nu,
    nl,
    pivotHighs: highs,
    pivotLows: lows,
    startIndex,
    lastIndex,
    breakoutIndex,
    apexIndex,
    heightStart,
    heightNow,
    inside: insideFrac,
    trigger,
    target,
    invalid,
    targetPct,
    estimate: brokeOut === null && trigger > 0 && target > 0 && (bull ? targetPct > 0 : targetPct < 0),
    current,
    times: win.map((c) => c.t),
    stepMs,
  };
}

/** Open time of a (possibly fractional or future) window index. */
export function formationTime(f: Pick<Formation, "times" | "stepMs">, i: number): number {
  const last = f.times.length - 1;
  if (i >= 0 && i <= last && Number.isInteger(i)) return f.times[i];
  if (i > last) return f.times[last] + (i - last) * f.stepMs;
  const lo = Math.max(0, Math.floor(i));
  const hi = Math.min(last, lo + 1);
  return f.times[lo] + (f.times[hi] - f.times[lo]) * (i - lo);
}
