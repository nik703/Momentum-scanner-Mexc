import type { PriceRange } from "@/lib/chartViewport";
import type { Formation } from "@/lib/formations";
import type { ActiveOverlays } from "@/lib/indicators";
import { TF_BUCKET_MS, type LiqBucket } from "@/lib/liqBuckets";
import type { PriceAlert } from "@/lib/priceAlerts";
import { BIAS_TIMEFRAMES, TF_MS, tfLabel } from "@/lib/timeframes";
import type { Candle } from "@/lib/types";

/** "TF" = the drawer's selected bias timeframe (3m … 1w), fed as a candle series with `tfIntervalMs`. */
export type ChartTimeframe = "1M" | "10S" | "1S" | "TF";

/** Empty future slots kept right of the newest candle while a breakout projection is drawn. */
export const FORMATION_FUTURE_BARS = 8;

/** "4H" for a 4h "TF" series; the timeframe itself otherwise. */
export const chartTfLabel = (tf: ChartTimeframe, intervalMs: number): string => {
  if (tf !== "TF") return tf;
  const hit = BIAS_TIMEFRAMES.find((x) => TF_MS[x] === intervalMs);
  return hit ? tfLabel(hit) : "TF";
};

/** Bucket width per chart timeframe (ms). */
export const bucketMsFor = (tf: ChartTimeframe, tfIntervalMs: number): number => (tf === "TF" ? tfIntervalMs : TF_BUCKET_MS[tf]);

export const AXIS_MIN_W = 48; // right price axis: sized to its widest label, within these bounds
export const AXIS_MAX_W = 96;
export const AXIS_PAD = 10; // 5px before + 5px after the label text
export const TIME_H = 16; // bottom time axis
export const VOL_SHARE = 0.22; // share of plot height used by the volume histogram
export const MACD_H = 88; // MACD strip under the volume bars
export const GAP = 6; // gap between price and volume panes
export const ZOOM_STEP = 1.25; // per +/- click
export const DRAG_THRESHOLD_PX = 3;
/** Travel in a direction before a drag leaves auto-scale (up/down) or live (sideways). More for a finger, which wobbles. */
export const FREE_PX = { mouse: 4, touch: 10 } as const;
/** Holding a finger still this long shows the crosshair. */
export const LONG_PRESS_MS = 350;
export const PLUS_PX = 18;
/** Half the area that takes a click or tap on the "+". */
export const PLUS_REACH = { mouse: 9, touch: 16 } as const;
/** A finger this close to the price axis would cover the "+" (and tap it by accident), so it moves onto the axis. */
const PLUS_CLEAR_PX = 40;
const DAY_MS = 86_400_000;
/** Minimum rendered body height (CSS px): Smooth keeps single-trade buckets legible. */
export const MIN_BODY_RAW = 1;
export const MIN_BODY_SMOOTH = 3;
/** Watermark colors calibrated per theme so candles stay fully readable on top. */
const WATERMARK = { dark: "rgba(241, 245, 249, 0.065)", light: "rgba(15, 23, 42, 0.065)" } as const;

export interface Palette {
  panel: string;
  line: string;
  fg2: string;
  fg3: string;
  gain: string;
  loss: string;
  mono: string;
  watermark: string;
  volFill: string;
  liqLong: string;
  liqShort: string;
  alert: string;
  fg: string;
  /** EMA fast / slow, SMA fast. */
  ind: readonly [string, string, string];
}

/**
 * Reads theme tokens and the real monospace family. Canvas `ctx.font` can't resolve
 * `var(--font-geist-mono)`: an invalid font string is ignored and the canvas silently falls back
 * to `10px sans-serif`. So the CSS variable is resolved here.
 */
export function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el);
  const root = getComputedStyle(document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  const geistMono = root.getPropertyValue("--font-geist-mono").trim();
  return {
    panel: v("--panel", "#0f1217"),
    line: v("--line", "#1e242d"),
    fg2: v("--fg-2", "#8b949e"),
    fg3: v("--fg-3", "#484f58"),
    gain: v("--gain", "#10b981"),
    loss: v("--loss", "#ef4444"),
    mono: `${geistMono ? `${geistMono}, ` : ""}ui-monospace, SFMono-Regular, Menlo, monospace`,
    watermark: document.documentElement.dataset.theme === "light" ? WATERMARK.light : WATERMARK.dark,
    volFill: v("--vol-fill", "rgba(148, 163, 184, 0.24)"),
    liqLong: v("--liq-long", "#a855f7"),
    liqShort: v("--liq-short", "#facc15"),
    alert: v("--alert", "#f59e0b"),
    fg: v("--fg", "#e6edf3"),
    ind: [v("--ind-a", "#f472b6"), v("--ind-b", "#fb923c"), v("--ind-c", "#38bdf8")],
  };
}

export function fmtTime(t: number, tf: ChartTimeframe, intervalMs = 60_000): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  if (tf === "TF" && intervalMs >= DAY_MS) return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; // days open at 00:00 UTC
  if (tf === "TF" && intervalMs >= 14_400_000) return `${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return tf === "1M" || tf === "TF" ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Crosshair time label: like the axis, plus the date. */
export function fmtCrossTime(t: number, tf: ChartTimeframe, intervalMs: number): string {
  if (tf !== "TF") return fmtTime(t, tf);
  const d = new Date(t);
  if (intervalMs >= DAY_MS) return `${d.getUTCFullYear()}-${fmtTime(t, tf, intervalMs)}`;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Index of the candle opening at `t` (searched from the newest end), or -1. */
export function indexOfTime(candles: readonly Candle[], t: number): number {
  for (let i = candles.length - 1; i >= 0; i--) {
    const ct = candles[i].t;
    if (ct === t) return i;
    if (ct < t) return -1;
  }
  return -1;
}

/** Up to 5 evenly spaced price gridlines on round values. */
export function niceTicks(lo: number, hi: number, count = 4): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-12; v += step) out.push(v);
  return out.slice(0, 6);
}

const compactFmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const compactNum = (v: number) => compactFmt.format(v);

/** Paint time for the canvas instrumentation. */
export const stamp = () => performance.now().toFixed(1);

/** Snaps a coordinate to the device pixel grid so 1px lines stay crisp. */
export const crisp = (x: number, dpr: number) => (Math.round(x * dpr) + 0.5) / dpr;
export const snap = (x: number, dpr: number) => Math.round(x * dpr) / dpr;

export interface PaintInput {
  candles: readonly Candle[];
  display: readonly Candle[];
  smoothActive: boolean;
  liqByBucket: ReadonlyMap<number, LiqBucket> | null;
  timeframe: ChartTimeframe;
  emptyLabel: string;
  visibleBars: number;
  rightOffset: number;
  /** Following live: room for a formation's projection may be reserved. Otherwise `pad` slots are. */
  live: boolean;
  pad: number;
  range: PriceRange | null;
  alerts: readonly PriceAlert[];
  watermarkText: string;
  formatPrice: (p: number) => string;
  axisW: number;
  /** Candle interval for time labels on "TF". */
  intervalMs: number;
  /** Draw the MACD strip. */
  macd: boolean;
  /** EMA / SMA / Bollinger lines over the candles. */
  overlays: ActiveOverlays;
  /** The liquidation legend takes the first line of the top left corner. */
  legend: boolean;
  /** Formation overlay (null = none / disabled). */
  formation: Formation | null;
}

/** The crosshair's position. `touch`: a finger placed it. */
export interface Hover {
  x: number;
  y: number;
  touch: boolean;
}

/** What a frame ended up showing: the pointer math, the readout and the "+" follow it. */
export interface Painted {
  range: PriceRange;
  priceH: number;
  axisX: number;
  axisW: number;
  /** Open time of the candle under the crosshair. */
  hoverT: number | null;
  /** Price under the crosshair, while it is in the price pane. */
  crossPrice: number | null;
}

export const priceAt = (p: Painted, y: number) => p.range.hi - (y / p.priceH) * (p.range.hi - p.range.lo);

/** Center of the "+": on the crosshair, against the price axis. */
export function plusAt(hover: Hover | null, p: Painted | null): { x: number; y: number } | null {
  if (!hover || !p || hover.y < 0 || hover.y > p.priceH || !(priceAt(p, hover.y) > 0)) return null;
  if (hover.touch && hover.x > p.axisX - PLUS_CLEAR_PX) {
    return { x: p.axisX + p.axisW / 2, y: hover.y + (hover.y > p.priceH - 40 ? -24 : 24) }; // next to the price tag
  }
  return { x: p.axisX - 11, y: hover.y };
}
