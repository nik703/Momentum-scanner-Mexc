import { candleX, computeViewport } from "@/lib/chartViewport";
import { overlayLines, type OverlayLine } from "@/lib/indicators";
import { computeMacd, currentDivergences, MACD_MIN, type Divergence, type Macd } from "@/lib/macd";
import type { Candle } from "@/lib/types";
import { crisp, MACD_H, snap, type PaintInput, type Palette } from "./shared";

/** Three significant digits, without an exponent. */
const fmtMacd = (v: number): string => {
  const a = Math.abs(v);
  if (!(a > 0)) return "0";
  return a >= 100 ? v.toFixed(0) : v.toFixed(Math.min(12, Math.max(0, 2 - Math.floor(Math.log10(a)))));
};

/** The overlay lines of a series, recomputed only when a close changed. 10S and 1S have none. */
let linesMemo: { key: string; lines: OverlayLine[] } = { key: "", lines: [] };
export function linesOf({ candles, overlays, timeframe, intervalMs }: PaintInput): OverlayLine[] {
  if (timeframe === "10S" || timeframe === "1S" || !Object.keys(overlays).length) return [];
  const first = candles[0];
  const l = candles[candles.length - 1];
  const p = candles[candles.length - 2] ?? l;
  const key = [JSON.stringify(overlays), timeframe, intervalMs, candles.length, first.t, first.c, p.t, p.c, l.t, l.c].join();
  if (linesMemo.key !== key) linesMemo = { key, lines: overlayLines(candles.map((c) => c.c), overlays) };
  return linesMemo.lines;
}

export function paintOverlays(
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
export function paintMacd(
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
