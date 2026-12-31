/**
 * Pure viewport math for MicroChart: zoom window, right-edge follow and pan offsets.
 *
 * Terms:
 *  - visibleBars: candle slots across the plot (zoom level). Ranges from MIN_BARS to the buffer capacity.
 *  - rightOffset: how many bars the view is panned back from the newest candle. 0 = follow mode,
 *    below 0 = empty space right of it. Fractions are fine: panning is smooth.
 *  - anchorT: while panned, the view is pinned to the open time of its rightmost candle. That way
 *    new live bars (or the 1S buffer dropping old seconds) don't drag historical inspection along.
 *    null = follow the newest bar.
 *  - shift: what a pan adds to the anchor's whole-bar offset (see PanState).
 */

export const MIN_BARS = 10;
export const DEFAULT_BARS = 36;
/** Gap between the newest candle's slot and the Y-axis price scale (CSS px). */
export const RIGHT_MARGIN_PX = 8;
export const BODY_RATIO = 0.68;
/** Candles that stay in view however far the chart is dragged. */
export const KEEP_BARS = 5;

/** Buffer capacity per timeframe: 1M = 60 bars (1h), 10S = 90 (15m), 1S = 180 (3m). */
export function capacityFor(timeframe: "1M" | "10S" | "1S"): number {
  return timeframe === "1S" ? 180 : timeframe === "10S" ? 90 : 60;
}

export function clampBars(bars: number, capacity: number): number {
  if (!Number.isFinite(bars)) return Math.min(DEFAULT_BARS, capacity);
  return Math.min(capacity, Math.max(MIN_BARS, Math.round(bars)));
}

/** Multiplies the bar count (factor < 1 zooms in) and always moves at least one bar per step. */
export function zoomBars(current: number, factor: number, capacity: number): number {
  const target = current * factor;
  const stepped = factor < 1 ? Math.min(current - 1, Math.floor(target)) : Math.max(current + 1, Math.ceil(target));
  return clampBars(stepped, capacity);
}

export function maxOffset(n: number, visibleBars: number): number {
  return Math.max(0, n - visibleBars);
}

/** Bars panned back from the newest candle for a given anchor, clamped to the available history. */
export function resolveOffset(times: readonly number[], anchorT: number | null, visibleBars: number): number {
  const n = times.length;
  if (anchorT === null || n === 0) return 0;
  // Index of the last candle whose open time is <= anchorT.
  let idx = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (times[i] <= anchorT) {
      idx = i;
      break;
    }
  }
  if (idx < 0) idx = 0;
  return Math.min(maxOffset(n, visibleBars), Math.max(0, n - 1 - idx));
}

/** Anchor for a requested offset (null = follow live). */
export function anchorFor(times: readonly number[], offset: number, visibleBars: number): number | null {
  const n = times.length;
  const o = Math.min(maxOffset(n, visibleBars), Math.max(0, Math.round(offset)));
  return o === 0 || n === 0 ? null : times[n - 1 - o];
}

export interface PanState {
  anchorT: number | null;
  shift: number;
}
export const LIVE_PAN: PanState = { anchorT: null, shift: 0 };
export const isLive = (v: PanState) => v.anchorT === null && v.shift === 0;

const clampOffset = (n: number, offset: number, bars: number) => Math.min(maxOffset(n, KEEP_BARS), Math.max(Math.min(0, KEEP_BARS - bars), offset));

/** Offset of a pan state: whole bars from its anchor plus the fraction or empty space in `shift`. */
export function offsetOf(times: readonly number[], v: PanState, bars: number): number {
  return isLive(v) ? 0 : clampOffset(times.length, resolveOffset(times, v.anchorT, KEEP_BARS) + v.shift, bars);
}

/** Pan state for a free offset. Within half a bar of the newest candle it follows live again, unless `snap` is off (mid-drag). */
export function panTo(times: readonly number[], offset: number, bars: number, snap = true): PanState {
  const o = clampOffset(times.length, offset, bars);
  if (Math.abs(o) < (snap ? 0.5 : 1e-6)) return LIVE_PAN;
  const whole = Math.max(0, Math.round(o));
  return { anchorT: anchorFor(times, whole, KEEP_BARS), shift: o - whole };
}

/** How many candles came after the one opened at `t`: a drag that began then has to count them. */
export function barsSince(times: readonly number[], t: number): number {
  let k = 0;
  while (k < times.length && times[times.length - 1 - k] > t) k++;
  return k;
}

export interface PriceRange {
  lo: number;
  hi: number;
}

/** Moves a price range with a vertical drag of `dy` px (down = higher prices come into view). */
export function panRange(r: PriceRange, dy: number, paneH: number): PriceRange {
  const d = (dy / Math.max(1, paneH)) * (r.hi - r.lo);
  return { lo: r.lo + d, hi: r.hi + d };
}

/** Stretches a price range around its middle with a drag on the price axis (down = flatter candles). */
export function scaleRange(r: PriceRange, dy: number, paneH: number): PriceRange {
  const mid = (r.hi + r.lo) / 2;
  const half = Math.max(((r.hi - r.lo) / 2) * Math.exp((2 * dy) / Math.max(1, paneH)), Math.abs(mid) * 1e-7);
  return { lo: mid - half, hi: mid + half };
}

export interface Viewport {
  /** Exclusive end index of the visible slice ([start, end)). */
  end: number;
  start: number;
  slotW: number;
  bodyW: number;
  /** X of the right edge of the candle plot (where the RIGHT_MARGIN_PX gap starts). */
  plotRight: number;
  /** Bar position at plotRight: `end` for whole offsets, more with empty space on the right. */
  right: number;
}

/**
 * Viewport geometry: slotW = plotWidth / visibleBars, bodyW = max(2, floor(slotW × 0.68)).
 * The newest visible candle sits in the rightmost slot, flush against plotRight.
 */
export function computeViewport(n: number, visibleBars: number, rightOffset: number, plotWidth: number): Viewport {
  const right = n - rightOffset;
  const end = Math.min(n, Math.max(0, Math.ceil(right)));
  const start = Math.min(end, Math.max(0, Math.floor(right - visibleBars)));
  const slotW = plotWidth / Math.max(1, visibleBars);
  return { end, start, slotW, bodyW: Math.max(2, Math.floor(slotW * BODY_RATIO)), plotRight: plotWidth, right };
}

/** Center X of bar slot `i` (also before the first and after the newest candle). */
export function candleX(vp: Viewport, i: number): number {
  return vp.plotRight - (vp.right - 1 - i + 0.5) * vp.slotW;
}

/** Bar slot under plot X: may be past either end of the series. */
export const slotAtX = (vp: Viewport, x: number): number => Math.ceil(vp.right - (vp.plotRight - x) / vp.slotW) - 1;

/** Candle index under plot X, or -1. */
export function indexAtX(vp: Viewport, x: number): number {
  if (x < 0 || x > vp.plotRight) return -1;
  const i = slotAtX(vp, x);
  return i >= vp.start && i < vp.end ? i : -1;
}

/**
 * Background-price font size (CSS px) so the text spans ~60% of the plot width. `widthAt100` is
 * ctx.measureText(text).width at 100px. The result is clamped to [28, 68] and to 55% of the
 * pane height.
 */
export function fitWatermarkPx(widthAt100: number, plotWidth: number, paneHeight: number): number {
  if (!(widthAt100 > 0) || !(plotWidth > 0)) return 28;
  const byWidth = (0.6 * plotWidth * 100) / widthAt100;
  return Math.min(68, Math.max(28, Math.min(byWidth, paneHeight * 0.55)));
}
