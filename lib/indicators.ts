import { ema } from "./macd.ts";
import { safeJsonParse } from "./sanitize.ts";

/** Lines drawn over the candles, from closing prices. Each value is NaN until there are enough candles. */
export function sma(xs: readonly number[], n: number): number[] {
  const out = new Array<number>(xs.length).fill(Number.NaN);
  let sum = 0;
  for (let i = 0; i < xs.length; i++) {
    sum += xs[i];
    if (i >= n) sum -= xs[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** Simple average ± `k` standard deviations (of the whole window, as charting sites do). */
export function bollinger(xs: readonly number[], n: number, k: number): { mid: number[]; upper: number[]; lower: number[] } {
  const mid = sma(xs, n);
  const dev = mid.map((m, i) => {
    if (!(i >= n - 1)) return Number.NaN;
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += (xs[j] - m) ** 2;
    return Math.sqrt(s / n);
  });
  return { mid, upper: mid.map((m, i) => m + k * dev[i]), lower: mid.map((m, i) => m - k * dev[i]) };
}

export type OverlayId = "ema" | "sma" | "bb";
export interface OverlaySpec {
  label: string;
  /** What each number is, its default, and its limits. */
  fields: ReadonlyArray<{ name: string; initial: number; min: number; max: number; step: number }>;
}
const length = (name: string, initial: number) => ({ name, initial, min: 2, max: 200, step: 1 });
export const OVERLAYS: Readonly<Record<OverlayId, OverlaySpec>> = {
  ema: { label: "EMA", fields: [length("Fast", 9), length("Slow", 21)] },
  sma: { label: "SMA", fields: [length("Fast", 50), length("Slow", 200)] },
  bb: { label: "Bollinger Bands", fields: [length("Length", 20), { name: "Width", initial: 2, min: 0.5, max: 5, step: 0.1 }] },
};

const clampField = (v: number, f: OverlaySpec["fields"][number]) => Math.round(Math.min(f.max, Math.max(f.min, v)) / f.step) / Math.round(1 / f.step);

export const clampOverlayField = (id: OverlayId, index: number, v: number): number => clampField(v, OVERLAYS[id].fields[index]);

/** Saved or typed numbers, each clamped to its limits; anything unusable becomes the default. */
export function parseOverlayParams(id: OverlayId, raw: string | null): number[] {
  const v = raw === null ? null : safeJsonParse(raw);
  const list: unknown[] = Array.isArray(v) ? v : [];
  return OVERLAYS[id].fields.map((f, i) => {
    const x = list[i];
    return typeof x === "number" && Number.isFinite(x) ? clampField(x, f) : f.initial;
  });
}

/** The overlays that are switched on, with their numbers. */
export type ActiveOverlays = Partial<Record<OverlayId, readonly number[]>>;
export interface OverlayLine {
  id: OverlayId;
  /** 0 and 1: the two averages; 2: a Bollinger line. */
  part: 0 | 1 | 2;
  values: number[];
}

export function overlayLines(closes: readonly number[], on: ActiveOverlays): OverlayLine[] {
  const out: OverlayLine[] = [];
  if (on.bb) {
    const b = bollinger(closes, on.bb[0], on.bb[1]);
    for (const values of [b.upper, b.mid, b.lower]) out.push({ id: "bb", part: 2, values });
  }
  if (on.sma) out.push({ id: "sma", part: 0, values: sma(closes, on.sma[0]) }, { id: "sma", part: 1, values: sma(closes, on.sma[1]) });
  if (on.ema) out.push({ id: "ema", part: 0, values: ema(closes, on.ema[0]) }, { id: "ema", part: 1, values: ema(closes, on.ema[1]) });
  return out;
}

/** From this many indicators on, the panel warns. */
export const MANY_INDICATORS = 4;
