import { candleX, computeViewport, fitWatermarkPx, RIGHT_MARGIN_PX, slotAtX } from "@/lib/chartViewport";
import { fmtUsd } from "@/lib/format";
import { railAt } from "@/lib/formations";
import { liqBarLayout } from "@/lib/liqBuckets";
import { paintFormation } from "./paintFormation";
import { linesOf, paintMacd, paintOverlays } from "./paintIndicators";
import {
  AXIS_MAX_W,
  AXIS_MIN_W,
  AXIS_PAD,
  compactNum,
  crisp,
  fmtCrossTime,
  fmtTime,
  FORMATION_FUTURE_BARS,
  GAP,
  indexOfTime,
  MACD_H,
  MIN_BODY_RAW,
  MIN_BODY_SMOOTH,
  niceTicks,
  readPalette,
  snap,
  TIME_H,
  VOL_SHARE,
  type Hover,
  type Painted,
  type PaintInput,
} from "./shared";

/**
 * One full canvas frame. Pure with respect to React: everything it needs arrives as arguments, so
 * it can run straight from a requestAnimationFrame callback on every live tick.
 */
export function paintChart(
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
