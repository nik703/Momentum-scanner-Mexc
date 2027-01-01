"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  DEFAULT_BARS,
  LIVE_PAN,
  MIN_BARS,
  RIGHT_MARGIN_PX,
  barsSince,
  candleX,
  capacityFor,
  clampBars,
  computeViewport,
  fitWatermarkPx,
  isLive,
  offsetOf,
  panRange,
  panTo,
  scaleRange,
  slotAtX,
  zoomBars,
  type PanState,
  type PriceRange,
} from "@/lib/chartViewport";
import { buildDisplayCandles, gridPhase } from "@/lib/candles";
import { bucketLiquidations, liqBarLayout, TF_BUCKET_MS, type LiqBucket } from "@/lib/liqBuckets";
import type { LiveView } from "@/lib/contractFeed";
import type { LiqPoint } from "@/lib/liquidations";
import { fmtPrice, fmtUsd } from "@/lib/format";
import { overlayLines, type ActiveOverlays, type OverlayLine } from "@/lib/indicators";
import { computeMacd, currentDivergences, MACD_MIN, type Divergence, type Macd } from "@/lib/macd";
import { railAt, type Formation } from "@/lib/formations";
import { BIAS_TIMEFRAMES, TF_MS, tfLabel } from "@/lib/timeframes";
import type { PriceAlert } from "@/lib/priceAlerts";
import type { Candle } from "@/lib/types";
import { cx } from "./ui/primitives";

/** "TF" = the drawer's selected bias timeframe (3m … 1w), fed as a candle series with `tfIntervalMs`. */
export type ChartTimeframe = "1M" | "10S" | "1S" | "TF";

/** Empty future slots kept right of the newest candle while a breakout projection is drawn. */
export const FORMATION_FUTURE_BARS = 8;

/** "4H" for a 4h "TF" series; the timeframe itself otherwise. */
const chartTfLabel = (tf: ChartTimeframe, intervalMs: number): string => {
  if (tf !== "TF") return tf;
  const hit = BIAS_TIMEFRAMES.find((x) => TF_MS[x] === intervalMs);
  return hit ? tfLabel(hit) : "TF";
};

/** Bucket width per chart timeframe (ms). */
const bucketMsFor = (tf: ChartTimeframe, tfIntervalMs: number): number => (tf === "TF" ? tfIntervalMs : TF_BUCKET_MS[tf]);

/** What the chart needs from a live feed (lib/contractFeed.ts ContractFeed implements it). */
export interface LiveCandleSource {
  onTick: (fn: () => void) => () => void;
  live: () => LiveView;
}

const EMPTY: readonly Candle[] = [];
const NO_OVERLAYS: ActiveOverlays = {};
const NO_ALERTS: readonly PriceAlert[] = [];

const AXIS_MIN_W = 48; // right price axis: sized to its widest label, within these bounds
const AXIS_MAX_W = 96;
const AXIS_PAD = 10; // 5px before + 5px after the label text
const TIME_H = 16; // bottom time axis
const VOL_SHARE = 0.22; // share of plot height used by the volume histogram
const MACD_H = 88; // MACD strip under the volume bars
const GAP = 6; // gap between price and volume panes
const ZOOM_STEP = 1.25; // per +/- click
const DRAG_THRESHOLD_PX = 3;
/** Travel in a direction before a drag leaves auto-scale (up/down) or live (sideways). More for a finger, which wobbles. */
const FREE_PX = { mouse: 4, touch: 10 } as const;
/** Holding a finger still this long shows the crosshair. */
const LONG_PRESS_MS = 350;
const PLUS_PX = 18;
/** Half the area that takes a click or tap on the "+". */
const PLUS_REACH = { mouse: 9, touch: 16 } as const;
/** A finger this close to the price axis would cover the "+" (and tap it by accident), so it moves onto the axis. */
const PLUS_CLEAR_PX = 40;
const DAY_MS = 86_400_000;
/** Minimum rendered body height (CSS px): Smooth keeps single-trade buckets legible. */
const MIN_BODY_RAW = 1;
const MIN_BODY_SMOOTH = 3;
/** Watermark colors calibrated per theme so candles stay fully readable on top. */
const WATERMARK = { dark: "rgba(241, 245, 249, 0.065)", light: "rgba(15, 23, 42, 0.065)" } as const;

interface Palette {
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
function readPalette(el: Element): Palette {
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

function fmtTime(t: number, tf: ChartTimeframe, intervalMs = 60_000): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  if (tf === "TF" && intervalMs >= DAY_MS) return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; // days open at 00:00 UTC
  if (tf === "TF" && intervalMs >= 14_400_000) return `${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return tf === "1M" || tf === "TF" ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Crosshair time label: like the axis, plus the date. */
function fmtCrossTime(t: number, tf: ChartTimeframe, intervalMs: number): string {
  if (tf !== "TF") return fmtTime(t, tf);
  const d = new Date(t);
  if (intervalMs >= DAY_MS) return `${d.getUTCFullYear()}-${fmtTime(t, tf, intervalMs)}`;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Index of the candle opening at `t` (searched from the newest end), or -1. */
function indexOfTime(candles: readonly Candle[], t: number): number {
  for (let i = candles.length - 1; i >= 0; i--) {
    const ct = candles[i].t;
    if (ct === t) return i;
    if (ct < t) return -1;
  }
  return -1;
}

/** Up to 5 evenly spaced price gridlines on round values. */
function niceTicks(lo: number, hi: number, count = 4): number[] {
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
const compactNum = (v: number) => compactFmt.format(v);

/** Paint time for the canvas instrumentation. */
const stamp = () => performance.now().toFixed(1);

/** Snaps a coordinate to the device pixel grid so 1px lines stay crisp. */
const crisp = (x: number, dpr: number) => (Math.round(x * dpr) + 0.5) / dpr;
const snap = (x: number, dpr: number) => Math.round(x * dpr) / dpr;

interface ViewState extends PanState {
  bars: number;
  /** Future slots that were reserved when the pan began, kept so candles don't change width. */
  pad: number;
  /** Price range set by hand; null = fit the visible candles. */
  range: PriceRange | null;
}
/** Following live, auto-scaled. */
const HOME = { ...LIVE_PAN, pad: 0, range: null } as const;

type Gesture =
  | { kind: "none" }
  | {
      kind: "pending" | "pan";
      pointerId: number;
      startX: number;
      startY: number;
      slotW: number;
      pad: number;
      /** Where the sideways move began, the offset it moves and the newest candle then; null until it takes over. */
      side: { x: number; offset: number; newestT: number } | null;
      /** Where the vertical move began and the range it moves; null until it takes over. */
      free: { y: number; range: PriceRange } | null;
    }
  | { kind: "scale"; pointerId: number; startY: number; range: PriceRange; moved: boolean }
  /** Touch: a drag moves the crosshair instead of the chart. */
  | { kind: "cross"; pointerId: number; startX: number; startY: number; from: { x: number; y: number }; moved: boolean; opened: boolean }
  | { kind: "pinch"; startDist: number; startBars: number };

function ToolButton({
  children,
  onClick,
  label,
  disabled,
  active,
  testId,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
  disabled?: boolean;
  active?: boolean;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={active}
      data-testid={testId}
      className={cx(
        "num inline-flex h-6 min-w-6 items-center justify-center px-1.5 text-[11px] tabular-nums transition-colors",
        "[&+&]:border-l [&+&]:border-line disabled:cursor-not-allowed disabled:text-fg-3 disabled:opacity-60",
        active ? "bg-row-hover text-fg" : "text-fg-2 hover:bg-row-hover hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

interface PaintInput {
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
interface Hover {
  x: number;
  y: number;
  touch: boolean;
}

/** What a frame ended up showing: the pointer math, the readout and the "+" follow it. */
interface Painted {
  range: PriceRange;
  priceH: number;
  axisX: number;
  axisW: number;
  /** Open time of the candle under the crosshair. */
  hoverT: number | null;
  /** Price under the crosshair, while it is in the price pane. */
  crossPrice: number | null;
}

const priceAt = (p: Painted, y: number) => p.range.hi - (y / p.priceH) * (p.range.hi - p.range.lo);

/** Center of the "+": on the crosshair, against the price axis. */
function plusAt(hover: Hover | null, p: Painted | null): { x: number; y: number } | null {
  if (!hover || !p || hover.y < 0 || hover.y > p.priceH || !(priceAt(p, hover.y) > 0)) return null;
  if (hover.touch && hover.x > p.axisX - PLUS_CLEAR_PX) {
    return { x: p.axisX + p.axisW / 2, y: hover.y + (hover.y > p.priceH - 40 ? -24 : 24) }; // next to the price tag
  }
  return { x: p.axisX - 11, y: hover.y };
}

/**
 * One full canvas frame. Pure with respect to React: everything it needs arrives as arguments, so
 * it can run straight from a requestAnimationFrame callback on every live tick.
 */
function paintChart(
  canvas: HTMLCanvasElement,
  size: { w: number; h: number; dpr: number },
  inp: PaintInput,
  hover: Hover | null,
  onAxis: (w: number) => void,
): Painted | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const { w, h, dpr } = size;
  if (w <= 0 || h <= 0) return null;
  const { candles, display, smoothActive, liqByBucket, timeframe, emptyLabel, visibleBars, rightOffset, watermarkText, formatPrice, axisW, intervalMs } =
    inp;
  const n = candles.length;

    const pal = readPalette(canvas);
    const font = (px: number, weight = 400) => `${weight} ${px}px ${pal.mono}`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 0) Opaque panel background: the canvas is self-contained, so the 6.5% watermark blends
    //    against the theme panel color itself rather than relying on CSS behind a transparent canvas.
    ctx.fillStyle = pal.panel;
    ctx.fillRect(0, 0, w, h);
    ctx.font = font(10);
    ctx.textBaseline = "middle";

    // Size the price scale to the widest label it may show, so 6-digit and long sub-cent prices never
    // clip. Measured with all decimals: the width must not change as prices pass round numbers.
    const n0 = candles.length;
    let measuredAxis = AXIS_MIN_W;
    if (n0 > 0) {
      const vp0 = computeViewport(n0, visibleBars, rightOffset, Math.max(10, w - axisW - RIGHT_MARGIN_PX));
      let lo0 = Infinity;
      let hi0 = -Infinity;
      for (let i = vp0.start; i < vp0.end; i++) {
        lo0 = Math.min(lo0, candles[i].l);
        hi0 = Math.max(hi0, candles[i].h);
      }
      if (inp.range) ({ lo: lo0, hi: hi0 } = inp.range);
      const top = Math.max(hi0 + (hi0 - lo0) * 0.08, candles[n0 - 1].c, inp.formation?.estimate ? inp.formation.target : 0);
      const labels = [formatPrice(top), formatPrice(Math.floor(top) + 0.888888), ...inp.alerts.map((a) => a.text), "$999.9M"];
      for (const l of labels) measuredAxis = Math.max(measuredAxis, ctx.measureText(l).width + AXIS_PAD);
    }
    const AXIS_W = Math.min(AXIS_MAX_W, Math.ceil(measuredAxis));
    onAxis(AXIS_W);
    const axisX = Math.max(10, w - AXIS_W); // left edge of the price scale
    const plotW = Math.max(10, axisX - RIGHT_MARGIN_PX); // candle slots end 8px before the axis
    const bottom = h - TIME_H; // of all panes
    const plotH = bottom - (inp.macd ? MACD_H : 0); // of the volume pane
    const volH = Math.round(plotH * VOL_SHARE);
    const priceH = plotH - volH - GAP;

    // 1) Frame / pane separators
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1 / dpr;
    ctx.beginPath();
    ctx.moveTo(crisp(axisX, dpr), 0);
    ctx.lineTo(crisp(axisX, dpr), bottom);
    for (const yy of inp.macd ? [plotH, bottom] : [bottom]) {
      ctx.moveTo(0, crisp(yy, dpr));
      ctx.lineTo(w, crisp(yy, dpr));
    }
    ctx.moveTo(0, crisp(priceH + GAP / 2, dpr));
    ctx.lineTo(axisX, crisp(priceH + GAP / 2, dpr));
    ctx.stroke();

    // Formation overlay: anchored by candle time, so a refreshed or extended series can't misplace it.
    const formation = inp.formation;
    const fBase = formation && n > 0 ? indexOfTime(candles, formation.times[0]) : -1;
    const fOn = !!formation && fBase >= 0;
    // While following live, keep empty future slots so the breakout projection has room.
    const pad = inp.live ? (fOn ? FORMATION_FUTURE_BARS : 0) : inp.pad;
    const vp = computeViewport(n, visibleBars + pad, rightOffset - pad, plotW);
    canvas.dataset.formationReserve = String(pad);
    canvas.dataset.plotRight = String(vp.plotRight);
    canvas.dataset.priceH = priceH.toFixed(2);
    canvas.dataset.slotWidth = vp.slotW.toFixed(3);
    canvas.dataset.bodyWidth = String(vp.bodyW);
    canvas.dataset.minBody = String(smoothActive ? MIN_BODY_SMOOTH : MIN_BODY_RAW);

    canvas.dataset.divergences = "";
    if (n === 0) {
      canvas.dataset.lastBarX = "-1";
      canvas.dataset.bgFontPx = "0";
      ctx.fillStyle = pal.fg3;
      ctx.textAlign = "center";
      ctx.fillText(emptyLabel, plotW / 2, priceH / 2);
      return null;
    }

    // Y range and max volume come strictly from the visible slice.
    let lo = Infinity;
    let hi = -Infinity;
    let vmax = 0;
    let useTurnover = false;
    for (let i = vp.start; i < vp.end; i++) if (candles[i].a > 0) useTurnover = true;
    for (let i = vp.start; i < vp.end; i++) {
      const c = candles[i];
      const d = display[i];
      lo = Math.min(lo, c.l, d.l); // range covers both the exact fills and the smoothed bodies
      hi = Math.max(hi, c.h, d.h);
      const vv = useTurnover ? c.a : c.v;
      if (vv > vmax) vmax = vv;
    }
    const lines = linesOf(inp);
    for (const l of lines) {
      if (l.id !== "bb") continue;
      for (let i = vp.start; i < vp.end; i++) {
        const v = l.values[i];
        if (!(v > 0)) continue;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    // The rails' breakout points and the projected target stay on screen, also while panning next to them.
    const beside = inp.live || (inp.pad > 0 && fOn && fBase + formation.lastIndex < vp.right);
    if (beside && fOn && formation?.estimate && fBase + formation.lastIndex >= vp.start) {
      for (const p of [
        formation.trigger,
        formation.target,
        railAt(formation.upper, formation.breakoutIndex),
        railAt(formation.lower, formation.breakoutIndex),
      ]) {
        if (Number.isFinite(p) && p > 0) {
          lo = Math.min(lo, p);
          hi = Math.max(hi, p);
        }
      }
    }
    if (!(hi > lo)) {
      const pad = Math.max(Math.abs(hi) * 0.001, 1e-9);
      hi += pad;
      lo -= pad;
    }
    const padY = (hi - lo) * 0.08;
    hi += padY;
    lo -= padY;
    if (inp.range) ({ lo, hi } = inp.range);
    canvas.dataset.priceLo = String(lo);
    canvas.dataset.priceHi = String(hi);
    const y = (p: number) => ((hi - p) / (hi - lo)) * priceH;

    // 2) Price gridlines + axis labels (labels under another tag are skipped)
    ctx.textAlign = "left";
    const tags = [y(candles[n - 1].c), ...inp.alerts.map((a) => y(a.price)), ...(hover && hover.y <= priceH ? [hover.y] : [])];
    let lastText = "";
    for (const t of niceTicks(lo, hi)) {
      const yy = crisp(y(t), dpr);
      if (t <= 0 || yy < 6 || yy > priceH - 4) continue;
      const collides = tags.some((ty) => Math.abs(yy - ty) < 14);
      ctx.strokeStyle = pal.line;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(axisX, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      const text = formatPrice(t);
      if (collides || text === lastText) continue; // a range of about one price step repeats itself
      lastText = text;
      ctx.fillStyle = pal.fg3;
      ctx.fillText(text, axisX + 5, yy);
    }

    // 3) Background price watermark: after the grid, BEFORE volume, wicks, bodies, price line
    //    and crosshair, so candles always render in front of it. Drawn on the canvas, so live
    //    ticks cause no DOM reflow.
    if (watermarkText) {
      ctx.font = font(100, 700);
      const px = fitWatermarkPx(ctx.measureText(watermarkText).width, plotW, priceH);
      ctx.font = font(px, 700);
      ctx.fillStyle = pal.watermark;
      ctx.textAlign = "center";
      ctx.fillText(watermarkText, plotW / 2, priceH / 2);
      canvas.dataset.bgFontPx = px.toFixed(1);
      canvas.dataset.bgTextWidth = ctx.measureText(watermarkText).width.toFixed(1);
      ctx.font = font(10);
    } else {
      canvas.dataset.bgFontPx = "0";
      canvas.dataset.bgTextWidth = "0";
    }

    // 4) Volume histogram in a neutral theme fill, then 4b) the liquidation overlay on top of it,
    //    then 5) wicks and bodies (from the display pipeline)
    const bodyW = vp.bodyW;
    const minBody = smoothActive ? MIN_BODY_SMOOTH : MIN_BODY_RAW;
    // max(4, floor(slot × 0.74)), but never wider than the slot itself, so bars never merge when zoomed out
    const volW = Math.min(Math.max(4, Math.floor(vp.slotW * 0.74)), Math.max(1, Math.floor(vp.slotW)));
    const zoneH = volH - 2;
    // Dragged candles are cut off at the axis, and at the volume pane.
    const clip = (height: number) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, axisX, height);
      ctx.clip();
    };
    clip(plotH);
    ctx.fillStyle = pal.volFill;
    for (let i = vp.start; i < vp.end; i++) {
      const c = candles[i];
      const vv = useTurnover ? c.a : c.v;
      if (vmax > 0 && vv > 0) {
        const vh = Math.max(1 / dpr, (vv / vmax) * zoneH);
        ctx.fillRect(snap(candleX(vp, i) - volW / 2, dpr), plotH - vh, volW, vh);
      }
    }
    let liqBars = 0;
    let liqDual = 0;
    if (liqByBucket) {
      // Scale against the visible USD volume when volume is turnover. With contract-only volume
      // (contract size unknown), use the largest visible liquidation so the bars stay comparable.
      let liqMax = 0;
      if (!useTurnover) {
        for (let i = vp.start; i < vp.end; i++) {
          const b = liqByBucket.get(candles[i].t);
          if (b) liqMax = Math.max(liqMax, b.longUsd, b.shortUsd);
        }
      }
      const scaleMax = useTurnover ? vmax : liqMax;
      for (let i = vp.start; i < vp.end; i++) {
        const b = liqByBucket.get(candles[i].t);
        if (!b) continue;
        const bars = liqBarLayout(b, candleX(vp, i), volW, scaleMax, zoneH);
        if (bars.length === 2) liqDual++;
        for (const bar of bars) {
          ctx.fillStyle = bar.side === "LONG" ? pal.liqLong : pal.liqShort;
          ctx.fillRect(snap(bar.x, dpr), snap(plotH - bar.h, dpr), bar.w, snap(bar.h, dpr));
          liqBars++;
        }
      }
    }
    canvas.dataset.volWidth = String(volW);
    canvas.dataset.liqBars = String(liqBars);
    canvas.dataset.liqDual = String(liqDual);
    ctx.restore();
    clip(priceH);
    for (let i = vp.start; i < vp.end; i++) {
      const raw = candles[i];
      const d = display[i];
      const cx0 = candleX(vp, i);
      const col = d.c >= d.o ? pal.gain : pal.loss;
      // Buckets with no trades are dimmed: wick and body together, so the wick doesn't show through.
      ctx.globalAlpha = raw.v > 0 ? 1 : 0.35;
      if (raw.v > 0 || d.h !== d.l) {
        const xs = crisp(cx0, dpr);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1 / dpr;
        ctx.beginPath();
        ctx.moveTo(xs, snap(y(d.h), dpr));
        ctx.lineTo(xs, snap(y(d.l), dpr));
        ctx.stroke();
      }
      const yO = y(d.o);
      const yC = y(d.c);
      let top = Math.min(yO, yC);
      let hgt = Math.abs(yC - yO);
      if (hgt < minBody) {
        // Centered on the open/close midpoint so a single-trade bucket prints as a readable bar.
        // The live candle keeps its close edge on the price line and grows toward its open instead.
        top = i === n - 1 && yO !== yC ? (yC < yO ? yC : yC - minBody) : (yO + yC) / 2 - minBody / 2;
        hgt = minBody;
      }
      ctx.fillStyle = col;
      ctx.fillRect(snap(cx0 - bodyW / 2, dpr), snap(top, dpr), bodyW, Math.max(1 / dpr, snap(hgt, dpr)));
      ctx.globalAlpha = 1;
    }
    ctx.restore();
    canvas.dataset.lastBarX = rightOffset <= 0 ? candleX(vp, n - 1).toFixed(2) : "-1";
    // The live candle's tip (display close) and the price line share one y: buildDisplayCandles
    // closes the rightmost candle at the raw close in both Smooth modes.
    canvas.dataset.tipY = y(display[n - 1].c).toFixed(2);

    paintOverlays(ctx, inp, lines, { vp, y, axisX, priceH, pal, font });

    // 5b) Formation overlay, right after the candles: tinted channel, rails, pivot anchors and the
    //     dashed breakout projection with its estimate label. Clipped to the price pane.
    paintFormation(ctx, inp, { fOn, fBase, vp, y, plotW, priceH, dpr, pal, font });

    if (inp.macd) {
      const slot = hover && hover.x >= 0 && hover.x <= axisX ? slotAtX(vp, Math.min(hover.x, plotW)) : n - 1;
      paintMacd(ctx, inp, { vp, y, axisX, priceH, top: plotH, at: slot >= 0 && slot < n ? slot : n - 1, dpr, pal, font });
    }

    // 5c) Price alerts: a dashed line and an outlined tag, under the live price tag.
    let alertLines = 0;
    for (const a of inp.alerts) {
      const raw = y(a.price);
      if (raw < 0 || raw > priceH) continue;
      const ay = crisp(raw, dpr);
      ctx.strokeStyle = pal.alert;
      ctx.lineWidth = 1 / dpr;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, ay);
      ctx.lineTo(axisX, ay);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = pal.panel;
      ctx.fillRect(axisX + 1, ay - 7, AXIS_W - 1, 14);
      ctx.strokeRect(axisX + 1, ay - 7, AXIS_W - 2, 14);
      ctx.fillStyle = pal.alert;
      ctx.textAlign = "left";
      ctx.fillText(a.text, axisX + 5, ay);
      alertLines++;
    }
    canvas.dataset.alertLines = String(alertLines);

    // 6) Last price line + tag (always the live price, even when panned), colored like the live candle
    const last = candles[n - 1];
    const tip = display[n - 1];
    const lastCol = tip.c >= tip.o ? pal.gain : pal.loss;
    const lyRaw = y(last.c);
    canvas.dataset.priceY = lyRaw.toFixed(2);
    if (lyRaw >= 0 && lyRaw <= priceH) {
      const ly = crisp(lyRaw, dpr);
      ctx.strokeStyle = lastCol;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, ly);
      ctx.lineTo(axisX, ly);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = lastCol;
      ctx.fillRect(axisX + 1, ly - 7, AXIS_W - 1, 14);
      ctx.fillStyle = pal.panel;
      ctx.textAlign = "left";
      ctx.fillText(formatPrice(last.c), axisX + 5, ly);
    }

    // Time labels, spaced by pixels
    ctx.fillStyle = pal.fg3;
    ctx.textAlign = "center";
    const labelPx = timeframe === "1M" || (timeframe === "TF" && intervalMs < 14_400_000) ? 56 : 74;
    const every = Math.max(1, Math.ceil(labelPx / vp.slotW));
    let lastX = -Infinity;
    for (let i = vp.start; i < vp.end; i++) {
      if (Math.floor(candles[i].t / intervalMs) % every !== 0) continue; // tied to the time, so labels move with the candles
      const xx = candleX(vp, i);
      if (xx < 22 || xx > plotW - 22 || xx - lastX < labelPx * 0.8) continue; // missing candles bring labels closer together
      lastX = xx;
      ctx.fillText(fmtTime(candles[i].t, timeframe, intervalMs), xx, bottom + TIME_H / 2 + 1);
    }

    // Volume label: two short lines so it always fits inside the axis (48-96px)
    ctx.textAlign = "left";
    ctx.fillText("VOL", axisX + 5, priceH + GAP + 8);
    ctx.fillText(vmax > 0 ? (useTurnover ? fmtUsd(vmax) : `${compactNum(vmax)} ct`) : "—", axisX + 5, priceH + GAP + 20);

    // 7) Crosshair (topmost): faded dashed lines on both axes, each with a tag. The vertical one snaps to a bar.
    let crossPrice: number | null = null;
    let hoverT: number | null = null;
    if (hover && hover.y >= 0 && hover.y <= bottom) {
      const slot = slotAtX(vp, Math.min(hover.x, plotW));
      const onPlot = hover.x >= 0 && hover.x <= axisX;
      const inPrice = hover.y <= priceH;
      const hx = crisp(Math.min(candleX(vp, slot), axisX - 1), dpr);
      if (onPlot && slot >= 0 && slot < n) hoverT = candles[slot].t;
      const hy = crisp(hover.y, dpr);
      ctx.strokeStyle = pal.fg2;
      ctx.lineWidth = 1 / dpr;
      ctx.globalAlpha = 0.6;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      if (onPlot) {
        ctx.moveTo(hx, 0);
        ctx.lineTo(hx, bottom);
      }
      ctx.moveTo(0, hy);
      ctx.lineTo(axisX, hy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      if (inPrice) {
        crossPrice = hi - (hover.y / priceH) * (hi - lo);
        ctx.fillStyle = pal.fg2;
        ctx.fillRect(axisX + 1, hy - 7, AXIS_W - 1, 14);
        ctx.fillStyle = pal.panel;
        ctx.textAlign = "left";
        ctx.fillText(formatPrice(crossPrice), axisX + 5, hy);
      }
      if (onPlot) {
        const t = slot >= 0 && slot < n ? candles[slot].t : slot < 0 ? candles[0].t + slot * intervalMs : candles[n - 1].t + (slot - n + 1) * intervalMs;
        const text = fmtCrossTime(t, timeframe, intervalMs);
        const tw = ctx.measureText(text).width + 8;
        const tx = Math.max(0, Math.min(axisX - tw, hx - tw / 2));
        ctx.fillStyle = pal.fg2;
        ctx.fillRect(tx, bottom + 1, tw, TIME_H - 1);
        ctx.fillStyle = pal.panel;
        ctx.textAlign = "center";
        ctx.fillText(text, tx + tw / 2, bottom + TIME_H / 2 + 1);
      }
    }
    canvas.dataset.crossPrice = crossPrice === null ? "" : String(crossPrice);
    return { range: { lo, hi }, priceH, axisX, axisW: AXIS_W, crossPrice, hoverT };
}

const FORMATION_TINT = { BULLISH: "rgba(16, 185, 129, 0.05)", BEARISH: "rgba(239, 68, 68, 0.05)" } as const;

function paintFormation(
  ctx: CanvasRenderingContext2D,
  inp: PaintInput,
  g: {
    fOn: boolean;
    fBase: number;
    vp: ReturnType<typeof computeViewport>;
    y: (p: number) => number;
    plotW: number;
    priceH: number;
    dpr: number;
    pal: Palette;
    font: (px: number, weight?: number) => string;
  },
): void {
  const canvas = ctx.canvas;
  const f = inp.formation;
  if (!g.fOn || !f) {
    canvas.dataset.formation = "";
    canvas.dataset.formationPivots = "0";
    canvas.dataset.formationProjection = "0";
    return;
  }
  const { vp, y, plotW, priceH, dpr, pal } = g;
  const X = (i: number) => candleX(vp, g.fBase + i);
  const bull = f.direction === "BULLISH";
  const s = f.startIndex;
  const e = f.lastIndex;
  const b = f.breakoutIndex;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotW, priceH);
  ctx.clip();

  // Tinted polygon between the rails (formation span only).
  ctx.fillStyle = FORMATION_TINT[f.direction];
  ctx.beginPath();
  ctx.moveTo(X(s), y(railAt(f.upper, s)));
  ctx.lineTo(X(e), y(railAt(f.upper, e)));
  ctx.lineTo(X(e), y(railAt(f.lower, e)));
  ctx.lineTo(X(s), y(railAt(f.lower, s)));
  ctx.closePath();
  ctx.fill();

  // Rails: upper in the loss color, lower in the gain color, 1.5px, through to the breakout point.
  ctx.lineWidth = 1.5;
  ctx.setLineDash([]);
  for (const [rail, col] of [
    [f.upper, pal.loss],
    [f.lower, pal.gain],
  ] as const) {
    ctx.strokeStyle = col;
    ctx.beginPath();
    ctx.moveTo(X(s), y(railAt(rail, s)));
    ctx.lineTo(X(b), y(railAt(rail, b)));
    ctx.stroke();
  }

  // 3px anchor dots on the pivots.
  let dots = 0;
  for (const [pts, col] of [
    [f.pivotHighs, pal.loss],
    [f.pivotLows, pal.gain],
  ] as const) {
    ctx.fillStyle = col;
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(X(p.i), y(p.price), 1.5, 0, Math.PI * 2);
      ctx.fill();
      dots++;
    }
  }

  canvas.dataset.formation = f.pattern;
  canvas.dataset.formationDirection = f.direction;
  canvas.dataset.formationPivots = String(dots);
  // Broken out, no sensible target, or dragged out of view: only the rails.
  if (!f.estimate || (!inp.live && X(b) > plotW)) {
    canvas.dataset.formationProjection = "0";
    canvas.dataset.formationLabel = "";
    ctx.restore();
    return;
  }

  // Dashed projection: trigger on the breakout rail -> estimated target, with an arrowhead.
  const col = bull ? pal.gain : pal.loss;
  const x0 = X(b);
  const y0 = y(f.trigger);
  const x1 = Math.min(plotW - 6, X(b + 1.5));
  const y1 = y(f.target);
  ctx.strokeStyle = col;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.setLineDash([]);
  const ang = Math.atan2(y1 - y0, x1 - x0);
  const ah = 6;
  ctx.fillStyle = col;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x1 - ah * Math.cos(ang - 0.45), y1 - ah * Math.sin(ang - 0.45));
  ctx.lineTo(x1 - ah * Math.cos(ang + 0.45), y1 - ah * Math.sin(ang + 0.45));
  ctx.closePath();
  ctx.fill();
  // Trigger marker.
  ctx.beginPath();
  ctx.arc(x0, y0, 2, 0, Math.PI * 2);
  ctx.fill();

  // Label at the target, e.g. "FALLING WEDGE · EST +3.2%", kept inside the plot.
  canvas.dataset.formationProjection = "1";
  canvas.dataset.formationTriggerY = y0.toFixed(1);
  canvas.dataset.formationTargetY = y1.toFixed(1);
  if (x1 < 0 || y1 < 0 || y1 > priceH) {
    canvas.dataset.formationLabel = "";
    ctx.restore();
    return;
  }
  const pct = f.targetPct;
  const label = `${f.pattern} · EST ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
  ctx.font = g.font(10, 600);
  const tw = ctx.measureText(label).width;
  const lx = Math.max(4, Math.min(plotW - tw - 4, x1 - tw));
  const ly = Math.max(8, Math.min(priceH - 8, y1 + (bull ? -10 : 10)));
  ctx.fillStyle = pal.panel;
  ctx.fillRect(snap(lx - 2, dpr), snap(ly - 7, dpr), tw + 4, 14);
  ctx.fillStyle = col;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(label, lx, ly);
  ctx.font = g.font(10);
  ctx.restore();

  canvas.dataset.formationLabel = label;
}

/** Three significant digits, without an exponent. */
const fmtMacd = (v: number): string => {
  const a = Math.abs(v);
  if (!(a > 0)) return "0";
  return a >= 100 ? v.toFixed(0) : v.toFixed(Math.min(12, Math.max(0, 2 - Math.floor(Math.log10(a)))));
};

/** The overlay lines of a series, recomputed only when a close changed. 10S and 1S have none. */
let linesMemo: { key: string; lines: OverlayLine[] } = { key: "", lines: [] };
function linesOf({ candles, overlays, timeframe, intervalMs }: PaintInput): OverlayLine[] {
  if (timeframe === "10S" || timeframe === "1S" || !Object.keys(overlays).length) return [];
  const first = candles[0];
  const l = candles[candles.length - 1];
  const p = candles[candles.length - 2] ?? l;
  const key = [JSON.stringify(overlays), timeframe, intervalMs, candles.length, first.t, first.c, p.t, p.c, l.t, l.c].join();
  if (linesMemo.key !== key) linesMemo = { key, lines: overlayLines(candles.map((c) => c.c), overlays) };
  return linesMemo.lines;
}

function paintOverlays(
  ctx: CanvasRenderingContext2D,
  inp: PaintInput,
  lines: readonly OverlayLine[],
  g: {
    vp: ReturnType<typeof computeViewport>;
    y: (p: number) => number;
    axisX: number;
    priceH: number;
    pal: Palette;
    font: (px: number, weight?: number) => string;
  },
): void {
  ctx.canvas.dataset.overlays = Object.keys(inp.overlays).join();
  if (!lines.length) return;
  const { vp, y, pal } = g;
  const color = (l: Pick<OverlayLine, "id" | "part">) => (l.id === "bb" ? pal.fg2 : l.id === "ema" ? pal.ind[l.part] : l.part === 0 ? pal.ind[2] : pal.fg);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, g.axisX, g.priceH);
  ctx.clip();
  ctx.lineWidth = 1.2;
  ctx.lineJoin = "round";
  for (const l of lines) {
    ctx.strokeStyle = color(l);
    ctx.globalAlpha = l.id === "bb" ? 0.7 : 1;
    ctx.beginPath();
    let on = false;
    // One candle beyond each edge, so the lines run on to it.
    for (let i = Math.max(0, vp.start - 1); i <= Math.min(l.values.length - 1, vp.end); i++) {
      const v = l.values[i];
      if (Number.isNaN(v)) continue;
      if (on) ctx.lineTo(candleX(vp, i), y(v));
      else ctx.moveTo(candleX(vp, i), y(v));
      on = true;
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  // Names, in the lines' colours. A line without enough candles yet has none.
  ctx.font = g.font(9);
  ctx.textAlign = "left";
  let x = 4;
  for (const id of ["ema", "sma", "bb"] as const) {
    const params = inp.overlays[id];
    if (!params) continue;
    const parts = id === "bb" ? [{ id, part: 2 as const, text: `BB ${params.join("/")}` }] : params.map((n, i) => ({ id, part: i as 0 | 1, text: `${id.toUpperCase()} ${n}` }));
    for (const p of parts) {
      const l = lines.find((q) => q.id === id && q.part === p.part);
      if (!l || Number.isNaN(l.values[l.values.length - 1])) continue;
      const w = ctx.measureText(p.text).width;
      const top = inp.legend ? 31 : 10;
      ctx.fillStyle = pal.panel;
      ctx.globalAlpha = 0.75;
      ctx.fillRect(x - 2, top - 6, w + 4, 12);
      ctx.globalAlpha = 1;
      ctx.fillStyle = color(p);
      ctx.fillText(p.text, x, top);
      x += w + 8;
    }
  }
  ctx.restore();
}

/** The MACD of a series, recomputed only when a candle changed (frames also come from the crosshair). */
let macdMemo: { key: string; macd: Macd; found: Divergence[] } | null = null;
function macdOf(candles: readonly Candle[], intervalMs: number): { macd: Macd; found: Divergence[] } {
  const first = candles[0];
  const l = candles[candles.length - 1];
  const p = candles[candles.length - 2] ?? l;
  const key = [intervalMs, candles.length, first.t, first.c, p.t, p.c, p.h, p.l, l.t, l.c, l.h, l.l].join();
  if (macdMemo?.key !== key) {
    const macd = computeMacd(candles.map((c) => c.c));
    macdMemo = { key, macd, found: currentDivergences(candles, macd, candles.length - 1) }; // the newest one is still forming
  }
  return macdMemo;
}

/** MACD strip: the histogram and its value; divergences are joined up here and on the candles. */
function paintMacd(
  ctx: CanvasRenderingContext2D,
  inp: PaintInput,
  g: {
    vp: ReturnType<typeof computeViewport>;
    y: (p: number) => number;
    axisX: number;
    priceH: number;
    top: number;
    /** Candle whose value is written out. */
    at: number;
    dpr: number;
    pal: Palette;
    font: (px: number, weight?: number) => string;
  },
): void {
  const { vp, y, axisX, priceH, top, dpr, pal } = g;
  const { candles } = inp;
  const sub = inp.timeframe === "10S" || inp.timeframe === "1S";
  ctx.textBaseline = "middle";
  if (sub || candles.length < MACD_MIN) {
    ctx.fillStyle = pal.fg3;
    ctx.textAlign = "center";
    ctx.fillText(sub ? "MACD: 1M or longer" : "MACD: not enough candles yet", axisX / 2, top + MACD_H / 2);
    return;
  }
  const { macd: m, found } = macdOf(candles, inp.intervalMs);

  let max = 0;
  for (let i = vp.start; i < vp.end; i++) if (m.hist[i] === m.hist[i]) max = Math.max(max, Math.abs(m.hist[i]));
  const textH = 14;
  const mid = top + textH + (MACD_H - textH) / 2;
  const half = (MACD_H - textH) / 2 - 3;
  const my = (v: number) => mid - (max > 0 ? v / max : 0) * half;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, top, axisX, MACD_H);
  ctx.clip();
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 1 / dpr;
  ctx.beginPath();
  ctx.moveTo(0, crisp(mid, dpr));
  ctx.lineTo(axisX, crisp(mid, dpr));
  ctx.stroke();
  for (let i = vp.start; i < vp.end; i++) {
    const v = m.hist[i];
    if (!(Math.abs(v) > 0)) continue;
    // Fading momentum is paler.
    ctx.globalAlpha = Math.abs(v) < Math.abs(m.hist[i - 1]) && v * m.hist[i - 1] > 0 ? 0.35 : 0.75;
    ctx.fillStyle = v > 0 ? pal.gain : pal.loss;
    const vy = my(v);
    ctx.fillRect(snap(candleX(vp, i) - vp.bodyW / 2, dpr), Math.min(vy, mid), vp.bodyW, Math.max(1 / dpr, Math.abs(vy - mid)));
  }
  ctx.globalAlpha = 1;
  for (const d of found) strokeDivergence(ctx, d, pal, candleX(vp, d.a.hi), my(d.a.hist), candleX(vp, d.b.hi), my(d.b.hist));
  ctx.restore();

  ctx.textAlign = "left";
  let x = 4;
  for (const [text, col] of [
    ["MACD", pal.fg3],
    [fmtMacd(m.hist[g.at]), m.hist[g.at] >= 0 ? pal.gain : pal.loss],
  ]) {
    if (text === "0" && !(max > 0)) continue;
    ctx.fillStyle = col;
    ctx.fillText(text, x, top + textH / 2 + 1);
    x += ctx.measureText(text).width + 8;
  }

  // On the candles: the swings joined up, with the name at the newer one.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, axisX, priceH);
  ctx.clip();
  for (const d of found) {
    const bear = d.kind.endsWith("BEAR");
    const xb = candleX(vp, d.b.i);
    const yb = y(d.b.price);
    strokeDivergence(ctx, d, pal, candleX(vp, d.a.i), y(d.a.price), xb, yb);
    if (xb < 0 || xb > axisX || yb < 0 || yb > priceH) continue;
    const label = d.kind.startsWith("HIDDEN") ? d.kind : `${d.kind} DIV`;
    ctx.font = g.font(9, 600);
    const tw = ctx.measureText(label).width;
    const lx = Math.max(2, Math.min(axisX - tw - 4, xb - tw / 2));
    const ly = Math.max(8, Math.min(priceH - 8, yb + (bear ? -11 : 11)));
    ctx.fillStyle = pal.panel;
    ctx.fillRect(snap(lx - 2, dpr), snap(ly - 6, dpr), tw + 4, 12);
    ctx.fillStyle = bear ? pal.loss : pal.gain;
    ctx.fillText(label, lx, ly);
    ctx.font = g.font(10);
  }
  ctx.restore();
  ctx.canvas.dataset.divergences = found.map((d) => `${d.kind}:${d.a.i}-${d.b.i}`).join();
}

/** Solid for a regular divergence, dashed for a hidden one. */
function strokeDivergence(ctx: CanvasRenderingContext2D, d: Divergence, pal: Palette, x0: number, y0: number, x1: number, y1: number) {
  ctx.strokeStyle = d.kind.endsWith("BEAR") ? pal.loss : pal.gain;
  ctx.lineWidth = 1.5;
  ctx.setLineDash(d.kind.startsWith("HIDDEN") ? [4, 3] : []);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.setLineDash([]);
}

export function MicroChart({
  candles,
  timeframe,
  height = 240,
  emptyLabel,
  timeframeControl,
  livePrice,
  formatPrice = fmtPrice,
  bgPrice = true,
  smooth = true,
  liqOverlay = false,
  macd = false,
  overlays = NO_OVERLAYS,
  indicators,
  liquidations,
  live,
  tfIntervalMs = 60_000,
  formation = null,
  alerts = NO_ALERTS,
  onAddAlert,
}: {
  candles: readonly Candle[];
  timeframe: ChartTimeframe;
  /** Candle interval of the "TF" series (ms). */
  tfIntervalMs?: number;
  /** Detected formation on the displayed series (drawn when non-null). */
  formation?: Formation | null;
  /** Price alerts of this coin, drawn as lines. */
  alerts?: readonly PriceAlert[];
  /** Set an alert at the crosshair's price (the "+" on the price axis). `text` is the price as shown. */
  onAddAlert?: (price: number, text: string) => void;
  height?: number;
  emptyLabel: string;
  /** The timeframe buttons, rendered in the toolbar after the zoom controls. */
  timeframeControl?: ReactNode;
  /** Live last price for the background watermark (falls back to the newest close). */
  livePrice?: number | null;
  /** Shared price formatter (same decimals as the drawer's price strip). */
  formatPrice?: (p: number) => string;
  /** Background price watermark (setting lives in the drawer's cog). */
  bgPrice?: boolean;
  /** Smooth candles on 10S/1S (setting lives in the drawer's cog). 1M and "TF" are exchange OHLC and stay raw. */
  smooth?: boolean;
  /** MACD strip with divergences (setting lives in the drawer's cog). */
  macd?: boolean;
  overlays?: ActiveOverlays;
  /** The indicators button, rendered in the toolbar after the zoom controls. */
  indicators?: ReactNode;
  /** Draw liquidation bars over the volume bars (setting lives in the drawer's cog). */
  liqOverlay?: boolean;
  /** Cross-exchange liquidation events for this coin (rolling window + session tape). */
  liquidations?: readonly LiqPoint[];
  /**
   * Live feed fast path. When given, the canvas reads the feed's own 1M / 10S / 1S buffers and
   * repaints on the next animation frame after every tick, independently of React renders.
   */
  live?: LiveCandleSource | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoverRef = useRef<Hover | null>(null);
  const sizeRef = useRef({ w: 0, h: height, dpr: 1 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture>({ kind: "none" });
  /** The candle under the crosshair, as last painted: it changes with the pointer, but also with new candles and zoom. */
  const [hoverT, setHoverT] = useState<number | null>(null);
  const hoverTRef = useRef<number | null>(null);
  // Axis width measured during draw (canvas text metrics). Kept in state so the Live pill and
  // the pointer math line up with the drawn plot. Only updated when it actually changes.
  const [axisW, setAxisW] = useState(58);
  const [views, setViews] = useState<Record<ChartTimeframe, ViewState>>({
    "1M": { bars: DEFAULT_BARS, ...HOME },
    "10S": { bars: DEFAULT_BARS, ...HOME },
    "1S": { bars: DEFAULT_BARS, ...HOME },
    TF: { bars: DEFAULT_BARS, ...HOME },
  });
  // Another timeframe starts live and auto-scaled; its zoom is kept.
  const viewKey = `${timeframe}:${tfIntervalMs}`;
  const [shownKey, setShownKey] = useState(viewKey);
  if (shownKey !== viewKey) {
    setShownKey(viewKey);
    setViews((all) => ({ ...all, [timeframe]: { ...all[timeframe], ...HOME } }));
  }
  const plusRef = useRef<HTMLSpanElement>(null);
  /** The pointer went down on the "+". */
  const plusDown = useRef(false);
  const paintedRef = useRef<Painted | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Smoothing targets the fast trade-built charts. 1M and bias-timeframe candles are exchange OHLC and stay raw.
  const smoothActive = smooth && (timeframe === "10S" || timeframe === "1S");
  // Liquidations summed per candle bucket, on the candles' own grid (weekly ones open on Monday).
  const bucketMs = bucketMsFor(timeframe, tfIntervalMs);
  const bucketPhase = candles.length ? gridPhase(candles[candles.length - 1].t, bucketMs) : 0;
  const liqByBucket = useMemo(
    () => (liqOverlay && liquidations?.length ? bucketLiquidations(liquidations, bucketMs, bucketPhase) : null),
    [liqOverlay, liquidations, bucketMs, bucketPhase],
  );

  // ---- derived viewport (render scope: plain values, no refs) ----
  const capacity = timeframe === "TF" ? 60 : capacityFor(timeframe);
  const view = views[timeframe];
  const visibleBars = clampBars(view.bars, capacity);
  const times = candles.map((c) => c.t);
  const rightOffset = offsetOf(times, view, visibleBars);
  const following = isLive(view);
  const n = candles.length;
  const zoomPct = Math.round((DEFAULT_BARS / visibleBars) * 100);

  const setView = useCallback(
    (fn: (v: ViewState) => ViewState) => setViews((all) => ({ ...all, [timeframe]: fn(all[timeframe]) })),
    [timeframe],
  );

  // ---- Tick-to-canvas engine ----
  // Everything the frame needs lives in refs, so a live tick repaints the canvas on the next
  // animation frame without a React render. React renders (every 250ms flush, zoom, pan, settings)
  // only refresh these refs and schedule the same frame.
  const candles1mRef = useRef<readonly Candle[]>(timeframe === "1M" ? candles : EMPTY);
  const candles10sRef = useRef<readonly Candle[]>(timeframe === "10S" ? candles : EMPTY);
  const candles1sRef = useRef<readonly Candle[]>(timeframe === "1S" ? candles : EMPTY);
  // The bias-timeframe series is owned by the drawer's cache; the live feed mutates it in place on every tick.
  const candlesTfRef = useRef<readonly Candle[]>(timeframe === "TF" ? candles : EMPTY);
  const formationRef = useRef<Formation | null>(formation);
  const livePriceRef = useRef<number | null>(livePrice ?? null);
  const liqBucketsRef = useRef<ReadonlyMap<number, LiqBucket> | null>(liqByBucket);
  const alertsRef = useRef(alerts);
  const liveRef = useRef<LiveCandleSource | null>(live ?? null);
  const rafIdRef = useRef<number | null>(null);
  const frameSeqRef = useRef(0);
  const axisWRef = useRef(axisW);
  const paramsRef = useRef({
    timeframe,
    visibleBars,
    view,
    smoothActive,
    emptyLabel,
    formatPrice,
    bgPrice,
    macd,
    overlays,
    legend: liqOverlay,
    tfIntervalMs,
  });

  const drawCanvas = useCallback(() => {
    rafIdRef.current = null;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const L = liveRef.current;
    if (L) {
      // Read the feed's buffers at paint time: the freshest data, whatever happened since the tick.
      const v = L.live();
      candles1mRef.current = v.min1;
      candles10sRef.current = v.sec10;
      candles1sRef.current = v.sec1;
      livePriceRef.current = v.price;
    }
    const P = paramsRef.current;
    const candles =
      P.timeframe === "1M"
        ? candles1mRef.current
        : P.timeframe === "10S"
          ? candles10sRef.current
          : P.timeframe === "TF"
            ? candlesTfRef.current
            : candles1sRef.current;
    const n = candles.length;
    const rightOffset = offsetOf(
      candles.map((c) => c.t),
      P.view,
      P.visibleBars,
    );
    const wp = livePriceRef.current ?? candles[n - 1]?.c ?? null;
    let painted: Painted | null = null;
    try {
      painted = paintChart(
        canvas,
        sizeRef.current,
        {
          candles,
          display: buildDisplayCandles(candles, P.smoothActive),
          smoothActive: P.smoothActive,
          liqByBucket: liqBucketsRef.current,
          timeframe: P.timeframe,
          emptyLabel: P.emptyLabel,
          visibleBars: P.visibleBars,
          rightOffset,
          live: isLive(P.view),
          pad: P.view.pad,
          range: P.view.range,
          alerts: alertsRef.current,
          watermarkText: P.bgPrice && wp !== null && wp > 0 ? P.formatPrice(wp) : "",
          formatPrice: P.formatPrice,
          axisW: axisWRef.current,
          intervalMs: P.tfIntervalMs,
          macd: P.macd,
          overlays: P.overlays,
          legend: P.legend,
          formation: formationRef.current,
        },
        hoverRef.current,
        (w) => {
          if (w === axisWRef.current) return;
          axisWRef.current = w;
          setAxisW(w);
        },
      );
    } catch (e) {
      // A bad frame must not kill the render loop; the next tick redraws from scratch.
      if (process.env.NODE_ENV !== "production") console.warn("[MicroChart] draw failed", e);
    }
    if (painted) paintedRef.current = painted;
    const under = painted?.hoverT ?? null;
    if (under !== hoverTRef.current) {
      hoverTRef.current = under;
      setHoverT(under);
    }
    // The "+" is moved directly: no render per pointer move.
    const plus = plusRef.current;
    if (plus) {
      const hover = hoverRef.current;
      const at = plusAt(hover, painted);
      plus.style.visibility = at ? "visible" : "hidden";
      if (at) plus.style.transform = `translate(${at.x - PLUS_PX / 2}px, ${at.y - PLUS_PX / 2}px)`;
      const hot = !!at && !!hover && !hover.touch && Math.abs(hover.x - at.x) <= PLUS_REACH.mouse;
      if (plus.dataset.hot !== String(hot)) {
        plus.dataset.hot = String(hot);
        canvas.title = hot ? "Alert me once at this price" : "";
      }
    }
    // Instrumentation for latency / live-candle checks: which frame, the live candle, when.
    canvas.dataset.frame = String(++frameSeqRef.current);
    canvas.dataset.lastClose = n ? String(candles[n - 1].c) : "";
    canvas.dataset.lastOpen = n ? String(candles[n - 1].o) : "";
    canvas.dataset.lastHigh = n ? String(candles[n - 1].h) : "";
    canvas.dataset.lastLow = n ? String(candles[n - 1].l) : "";
    canvas.dataset.lastT = n ? String(candles[n - 1].t) : "";
    canvas.dataset.prevClose = n > 1 ? String(candles[n - 2].c) : "";
    canvas.dataset.drawnAt = stamp();
  }, []);

  /** Coalesces any number of ticks into one paint on the next animation frame. */
  const scheduleDraw = useCallback(() => {
    if (!rafIdRef.current) rafIdRef.current = requestAnimationFrame(drawCanvas);
  }, [drawCanvas]);
  const schedule = scheduleDraw;

  // Every React render refreshes the frame inputs (before paint) and queues a frame.
  useLayoutEffect(() => {
    alertsRef.current = alerts;
    paramsRef.current = { timeframe, visibleBars, view, smoothActive, emptyLabel, formatPrice, bgPrice, macd, overlays, legend: liqOverlay, tfIntervalMs };
    formationRef.current = formation;
    if (timeframe === "TF") candlesTfRef.current = candles;
    liqBucketsRef.current = liqByBucket;
    liveRef.current = live ?? null;
    axisWRef.current = axisW;
    if (!live) {
      if (timeframe === "1M") candles1mRef.current = candles;
      else if (timeframe === "10S") candles10sRef.current = candles;
      else candles1sRef.current = candles;
      livePriceRef.current = livePrice ?? null;
    }
    scheduleDraw();
  });

  // Live ticks (push.deal / push.ticker / push.kline) go straight to the canvas.
  useEffect(() => (live ? live.onTick(scheduleDraw) : undefined), [live, scheduleDraw]);

  // Backing store = CSS size × devicePixelRatio, so text and lines stay sharp on HiDPI screens.
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const w = Math.floor(wrap.clientWidth);
      const h = Math.floor(wrap.clientHeight);
      const cur = sizeRef.current;
      if (cur.w === w && cur.h === h && cur.dpr === dpr && canvas.width === Math.round(w * dpr)) return;
      sizeRef.current = { w, h, dpr };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      // Setting the size clears the canvas: paint now, or it stays blank until the next frame.
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      drawCanvas();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    // Redraw on theme change (colors and watermark come from the theme) and once web fonts load.
    const mo = new MutationObserver(schedule);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    void document.fonts?.ready.then(schedule);
    // Matches one zoom level only, so it is renewed after every change.
    let mq: MediaQueryList | null = null;
    const watchDpr = () => {
      mq?.removeEventListener("change", onDpr);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", onDpr);
    };
    const onDpr = () => {
      resize();
      watchDpr();
    };
    watchDpr();
    return () => {
      ro.disconnect();
      mo.disconnect();
      mq?.removeEventListener("change", onDpr);
    };
  }, [height, schedule, drawCanvas]);

  useEffect(
    () => () => {
      clearTimeout(pressTimer.current);
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    },
    [],
  );

  // ---- interactions ----
  // A drag belongs to the timeframe it began on.
  useEffect(() => {
    gesture.current = { kind: "none" };
    pointers.current.clear();
    clearTimeout(pressTimer.current);
  }, [viewKey]);

  // Same geometry as the frame: future slots are reserved while a formation projection follows live.
  const reserving = !!formation && candles.some((c) => c.t === formation.times[0]);
  const pad = following ? (reserving ? FORMATION_FUTURE_BARS : 0) : view.pad;
  const slotWidth = () => Math.max(10, Math.max(10, sizeRef.current.w - axisW) - RIGHT_MARGIN_PX) / (visibleBars + pad);

  const zoomBy = (factor: number) => setView((v) => ({ ...v, bars: zoomBars(clampBars(v.bars, capacity), factor, capacity) }));
  const zoomTo = (bars: number) => setView((v) => ({ ...v, bars: clampBars(bars, capacity) }));
  const panBy = (bars: number) =>
    setView((v) => {
      const from = offsetOf(times, v, visibleBars);
      const to = panTo(times, from + bars, visibleBars);
      // Small steps away from live add up instead of snapping back to it.
      const next = isLive(to) && Math.abs(from + bars) > Math.abs(from) ? { anchorT: null, shift: from + bars } : to;
      return { ...v, ...next, pad };
    });
  const setRange = (range: PriceRange | null) => setView((v) => ({ ...v, range }));
  const goLive = () => setView((v) => ({ ...v, ...HOME }));
  const resetZoom = () => setView(() => ({ bars: DEFAULT_BARS, ...HOME }));

  // Wheel / trackpad: vertical = zoom (follow mode keeps the newest bar anchored right),
  // horizontal = pan. A native non-passive listener, so the page doesn't scroll.
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  useEffect(() => {
    wheelRef.current = (e: WheelEvent) => {
      if (n === 0) return;
      e.preventDefault();
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        panBy(-e.deltaX / slotWidth());
        return;
      }
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1; // lines / pages -> px
      const factor = Math.exp((e.deltaY * unit) / 300);
      // Fractions of a bar add up: a trackpad sends many small steps.
      setView((v) => ({ ...v, bars: Math.min(capacity, Math.max(MIN_BARS, Math.min(v.bars, capacity) * factor)) }));
    };
  });
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => wrap.removeEventListener("wheel", onWheel);
  }, []);

  const localPoint = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onAxis = (x: number) => x > sizeRef.current.w - axisW;

  const updateHover = (pt: { x: number; y: number } | null, touch = false) => {
    hoverRef.current = pt && { x: pt.x, y: pt.y, touch };
    schedule();
  };
  const overPlus = (pt: { x: number; y: number }, touch: boolean) => {
    const at = onAddAlert ? plusAt(hoverRef.current, paintedRef.current) : null;
    const reach = PLUS_REACH[touch ? "touch" : "mouse"];
    return at !== null && Math.abs(pt.x - at.x) <= reach && Math.abs(pt.y - at.y) <= reach;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const pt = localPoint(e);
    pointers.current.set(e.pointerId, pt);
    try {
      e.currentTarget.setPointerCapture(e.pointerId); // keep the drag even if the pointer leaves the canvas
    } catch {
      /* NotFoundError for pointers that are no longer active (e.g. synthetic or interrupted touches) */
    }
    clearTimeout(pressTimer.current);
    plusDown.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { kind: "pinch", startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1, startBars: visibleBars };
      updateHover(null);
      return;
    }
    if (pointers.current.size !== 1 || n === 0) return;
    const pointerId = e.pointerId;
    const at = { pointerId, startX: pt.x, startY: pt.y };
    const touch = e.pointerType !== "mouse";
    if (!touch) updateHover(pt);
    plusDown.current = overPlus(pt, touch);
    if (onAxis(pt.x) && paintedRef.current) {
      gesture.current = { kind: "scale", pointerId, startY: pt.y, range: paintedRef.current.range, moved: false };
    } else if (touch && hoverRef.current) {
      gesture.current = { kind: "cross", ...at, from: hoverRef.current, moved: false, opened: false };
    } else {
      gesture.current = { kind: "pending", ...at, slotW: slotWidth(), pad, side: null, free: null };
      if (touch) {
        pressTimer.current = setTimeout(() => {
          if (gesture.current.kind !== "pending") return;
          gesture.current = { kind: "cross", ...at, from: pt, moved: false, opened: true };
          updateHover(pt, true);
        }, LONG_PRESS_MS);
      }
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pt = localPoint(e);
    if (e.pointerType === "mouse" && e.buttons === 0 && gesture.current.kind !== "none") {
      gesture.current = { kind: "none" }; // the button came up where we couldn't see it
      pointers.current.delete(e.pointerId);
    }
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, pt);
    const g = gesture.current;
    const painted = paintedRef.current;
    if (g.kind === "pinch" && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      zoomTo(g.startBars * (g.startDist / dist)); // fingers apart -> fewer bars (zoom in)
      return;
    }
    if (g.kind !== "none" && g.kind !== "pinch" && g.pointerId === e.pointerId && painted) {
      if (g.kind === "scale") {
        const dy = pt.y - g.startY;
        if (!g.moved && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
        g.moved = true;
        updateHover(null);
        setRange(scaleRange(g.range, dy, painted.priceH));
        return;
      }
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      if (g.kind === "cross") {
        if (!g.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        g.moved = true;
        const { w, h } = sizeRef.current;
        updateHover({ x: Math.min(w - axisW - 1, Math.max(0, g.from.x + dx)), y: Math.min(h - TIME_H, Math.max(0, g.from.y + dy)) }, true);
        return;
      }
      if (g.kind === "pending") {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        clearTimeout(pressTimer.current);
        g.kind = "pan";
        updateHover(null);
      }
      // Each direction leaves auto-scale, or live, only after a clear move that way; then it is free.
      const clear = FREE_PX[e.pointerType === "mouse" ? "mouse" : "touch"];
      if (!g.free) {
        const slack = view.range ? 0 : clear;
        if (Math.abs(dy) >= slack) g.free = { y: g.startY + Math.sign(dy) * slack, range: painted.range };
      }
      if (!g.side) {
        const slack = following ? clear : 0;
        if (Math.abs(dx) >= slack) g.side = { x: g.startX + Math.sign(dx) * slack, offset: rightOffset, newestT: times[n - 1] };
      }
      const range = g.free ? panRange(g.free.range, pt.y - g.free.y, painted.priceH) : null;
      // Drag right = pull older bars into view (offset grows). Drag left = toward live, and past it.
      // The candles stay under the pointer while new ones arrive.
      const pan = g.side ? panTo(times, g.side.offset + barsSince(times, g.side.newestT) + (pt.x - g.side.x) / g.slotW, visibleBars, false) : null;
      setView((v) => ({ ...v, ...pan, pad: g.pad, range: range ?? v.range }));
      return;
    }
    if (e.pointerType === "mouse") {
      updateHover(pt);
      e.currentTarget.style.cursor = overPlus(pt, false) ? "pointer" : onAxis(pt.x) ? "ns-resize" : "";
    }
  };

  const endPointer = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    clearTimeout(pressTimer.current);
    const g = gesture.current;
    const up = e.type === "pointerup";
    pointers.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    if (pointers.current.size === 0 || g.kind === "pinch") gesture.current = { kind: "none" }; // lifting one finger ends the pinch
    if (g.kind === "pan") setView((v) => ({ ...v, ...panTo(times, offsetOf(times, v, visibleBars), visibleBars) })); // next to live: follow it
    if (!up) return;
    if (plusDown.current && (g.kind === "pending" || ((g.kind === "scale" || g.kind === "cross") && !g.moved))) addAlertHere();
    else if (e.pointerType === "mouse") updateHover(localPoint(e));
    // Touch: a tap shows the crosshair, the next one hides it.
    else if (g.kind === "pending") updateHover(localPoint(e), true);
    else if (g.kind === "cross" && !g.moved && !g.opened) updateHover(null);
  };

  const onPointerLeave = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "mouse" && gesture.current.kind === "none") updateHover(null);
  };

  const addAlertHere = () => {
    const at = hoverRef.current;
    if (!at || !paintedRef.current) return;
    const text = formatPrice(priceAt(paintedRef.current, at.y));
    const price = Number(text.replace(/,/g, "")); // exactly what the label says
    if (price > 0) onAddAlert?.(price, text);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (e.key === "+" || e.key === "=") zoomBy(1 / ZOOM_STEP);
    else if (e.key === "-" || e.key === "_") zoomBy(ZOOM_STEP);
    else if (e.key === "ArrowLeft") panBy(Math.max(1, Math.round(visibleBars / 6)));
    else if (e.key === "ArrowRight") panBy(-Math.max(1, Math.round(visibleBars / 6)));
    else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && paintedRef.current) {
      const { range, priceH } = paintedRef.current;
      setRange(panRange(range, (e.key === "ArrowUp" ? 1 : -1) * priceH * 0.1, priceH));
    }
    else if (e.key === "End") goLive();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const shown = (hoverT !== null ? candles[indexOfTime(candles, hoverT)] : undefined) ?? candles[n - 1] ?? null;
  const up = shown ? shown.c >= shown.o : true;
  const shownLiq = shown && liqByBucket ? liqByBucket.get(shown.t) : undefined;

  return (
    <div className="min-w-0">
      {/* Toolbar: zoom, then the timeframes. One line on desktop; on phones the timeframes get their own full-width line. */}
      <div className="relative mb-1 flex flex-wrap items-center gap-x-2 gap-y-1.5" data-testid="chart-toolbar">
        <div className="inline-flex shrink-0 items-stretch overflow-hidden rounded-[3px] border border-line" role="group" aria-label="Chart zoom">
          <ToolButton label="Zoom out" testId="zoom-out" onClick={() => zoomBy(ZOOM_STEP)} disabled={visibleBars >= capacity}>
            −
          </ToolButton>
          <ToolButton label="Zoom in" testId="zoom-in" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={visibleBars <= 10}>
            +
          </ToolButton>
          <ToolButton label="Reset zoom to 100% and follow live" testId="zoom-reset" onClick={resetZoom} active={zoomPct !== 100}>
            <span className="w-[4ch] text-center">{zoomPct}%</span>
          </ToolButton>
        </div>
        {indicators}
        {timeframeControl}
      </div>

      {/* The usual number of lines is reserved, so the chart doesn't move as the crosshair does. */}
      <div
        className={cx(
          "num flex flex-wrap content-center items-center gap-x-2.5 whitespace-nowrap text-[10.5px] leading-[14px] text-fg-3",
          liqByBucket ? "min-h-[46px] sm:min-h-8" : "min-h-8 sm:min-h-5",
        )}
        data-testid="chart-readout"
      >
        {shown ? (
          <>
            <span className="text-fg-2">{fmtTime(shown.t, timeframe, tfIntervalMs)}</span>
            <span>
              O <span className="text-fg">{formatPrice(shown.o)}</span>
            </span>
            <span>
              H <span className="text-fg">{formatPrice(shown.h)}</span>
            </span>
            <span>
              L <span className="text-fg">{formatPrice(shown.l)}</span>
            </span>
            <span>
              C <span className={up ? "text-gain" : "text-loss"}>{formatPrice(shown.c)}</span>
            </span>
            <span>
              V <span className="text-fg">{shown.a > 0 ? fmtUsd(shown.a) : shown.v.toLocaleString("en-US")}</span>
            </span>
            {shownLiq && shownLiq.longUsd > 0 && (
              <span data-testid="readout-long-liq">
                L-Liq: <span className="text-liq-long">{fmtUsd(shownLiq.longUsd)}</span>
              </span>
            )}
            {shownLiq && shownLiq.shortUsd > 0 && (
              <span data-testid="readout-short-liq">
                S-Liq: <span className="text-liq-short">{fmtUsd(shownLiq.shortUsd)}</span>
              </span>
            )}
            {smoothActive && (
              <span
                data-testid="smooth-tag"
                title="Bodies are smoothed. These OHLCV values are the exact market fills."
                className="rounded-[2px] border border-line px-1 text-[9px] uppercase leading-[12px] tracking-wider text-fg-2"
              >
                Smooth
              </span>
            )}
            {hoverT === null && <span className="hidden text-fg-3 sm:inline">{rightOffset <= 0 ? "live" : "history"}</span>}
          </>
        ) : (
          <span>—</span>
        )}
      </div>
      {/* Shorter on a phone held sideways: the page has to stay scrollable around it. */}
      <div ref={wrapRef} className="relative w-full" style={{ height: `calc(min(${height}px, max(150px, 45vh)) + ${macd ? MACD_H : 0}px)` }}>
        <canvas
          ref={canvasRef}
          tabIndex={0}
          data-chart-timeframe={timeframe}
          data-visible-bars={visibleBars}
          data-right-offset={rightOffset}
          data-scale={view.range ? "manual" : "auto"}
          data-bg-price={bgPrice ? "on" : "off"}
          data-liq-overlay={liqOverlay ? "on" : "off"}
          data-smooth={smoothActive ? "on" : "off"}
          data-tf-interval={bucketMs}
          role="img"
          aria-label={`${chartTfLabel(timeframe, tfIntervalMs)} candlestick chart, ${n} candles, ${visibleBars} visible${rightOffset > 0 ? `, ${Math.round(rightOffset)} bars back` : ", following live"}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={onPointerLeave}
          onDoubleClick={(e) => onAxis(localPoint(e).x) && setRange(null)}
          onContextMenu={(e) => hoverRef.current && pointers.current.size > 0 && e.preventDefault()}
          onKeyDown={onKeyDown}
          className={cx(
            "block touch-none select-none focus-visible:outline-1 focus-visible:outline-offset-[-1px]",
            n ? "cursor-crosshair active:cursor-grabbing" : "",
          )}
        />
        {liqOverlay && n > 0 && (
          <div
            data-testid="liq-legend"
            aria-label="Liquidation overlay legend: purple bars are long liquidations, yellow bars are short liquidations"
            className="num pointer-events-none absolute left-1 top-1 z-10 inline-flex h-4 items-center gap-1.5 rounded-[2px] border border-line bg-panel px-1 text-[9px] uppercase leading-none tracking-wider text-fg-2"
          >
            <span className="inline-flex items-center gap-0.5">
              <span aria-hidden className="h-1.5 w-1.5 bg-liq-long" />
              Long Liq
            </span>
            <span className="inline-flex items-center gap-0.5">
              <span aria-hidden className="h-1.5 w-1.5 bg-liq-short" />
              Short Liq
            </span>
          </div>
        )}
        {onAddAlert && (
          // Only drawn here: the canvas takes its clicks, so drags and the wheel work on it like next to it.
          <span
            ref={plusRef}
            aria-hidden
            data-testid="chart-add-alert"
            className="num pointer-events-none absolute left-0 top-0 z-10 flex select-none items-center justify-center rounded-[2px] border border-alert bg-panel text-[13px] leading-none text-alert data-[hot=true]:bg-alert data-[hot=true]:text-panel"
            style={{ width: PLUS_PX, height: PLUS_PX, visibility: "hidden" }}
          >
            +
          </span>
        )}
        {(!following || view.range) && (
          <button
            type="button"
            onClick={goLive}
            data-testid="chart-live"
            title={following ? "Fit the price scale to the candles again" : "Jump back to the live bar (End)"}
            className="num absolute z-10 inline-flex h-5 items-center gap-1 rounded-[2px] border border-line-strong bg-panel px-1.5 text-[10px] font-medium uppercase tracking-wider text-fg hover:bg-row-hover"
            style={{ right: axisW + RIGHT_MARGIN_PX + 4, bottom: TIME_H + 4 + (macd ? MACD_H : 0) }}
          >
            {following ? "Auto" : "Live"} <span aria-hidden>{following ? "↕" : "⇥"}</span>
          </button>
        )}
      </div>
    </div>
  );
}
