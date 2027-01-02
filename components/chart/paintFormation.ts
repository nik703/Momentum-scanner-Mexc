import { candleX, computeViewport } from "@/lib/chartViewport";
import { railAt } from "@/lib/formations";
import { snap, type PaintInput, type Palette } from "./shared";

const FORMATION_TINT = { BULLISH: "rgba(16, 185, 129, 0.05)", BEARISH: "rgba(239, 68, 68, 0.05)" } as const;

export function paintFormation(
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
