import { bucketAt } from "./candles.ts";
import type { LiqEvent } from "./liquidations.ts";

/** Candle width per chart timeframe (ms). */
export const TF_BUCKET_MS = { "1M": 60_000, "10S": 10_000, "1S": 1_000 } as const;

export interface LiqBucket {
  longUsd: number;
  shortUsd: number;
}

/**
 * The rolling 15m window plus the session tape, each event once: recent events are in both, and
 * whoever sums the list (chart buckets, flow bias) must not count them twice.
 */
export function mergeLiqEvents(windowEvents: readonly LiqEvent[], tape: readonly LiqEvent[]): LiqEvent[] {
  const byId = new Map<string, LiqEvent>();
  for (const e of windowEvents) byId.set(e.id, e);
  for (const e of tape) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()];
}

/**
 * Sums liquidation USD per candle bucket, on the same grid as the candles themselves (bucketAt):
 * `phase` is the candles' gridPhase, non-zero for weekly candles, which open on Monday. Events are
 * deduplicated by id, and non-finite or non-positive sizes are ignored.
 */
export function bucketLiquidations(events: Iterable<LiqEvent>, bucketMs: number, phase = 0): Map<number, LiqBucket> {
  const out = new Map<number, LiqBucket>();
  const seen = new Set<string>();
  for (const e of events) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    if (!(e.usd > 0) || !Number.isFinite(e.usd) || !Number.isFinite(e.ts)) continue;
    const t = bucketAt(e.ts, bucketMs, phase);
    let b = out.get(t);
    if (!b) out.set(t, (b = { longUsd: 0, shortUsd: 0 }));
    if (e.side === "LONG") b.longUsd += e.usd;
    else b.shortUsd += e.usd;
  }
  return out;
}

/**
 * Overlay bar geometry inside a candle's volume bar (CSS px).
 * One side: a single centered bar, max(2, floor(volW × 0.32)) wide.
 * Both sides: two bars side by side, each max(2, floor(volW × 0.26)) wide, with a 1px gap, centered.
 * Height: liqUsd / max(maxVolume, 1) × zoneH, at least 3px when liqUsd > 0, capped at zoneH.
 */
export function liqBarLayout(
  b: LiqBucket,
  centerX: number,
  volumeBarWidth: number,
  maxVolume: number,
  zoneH: number,
): Array<{ side: "LONG" | "SHORT"; x: number; w: number; h: number }> {
  const h = (usd: number) => Math.min(zoneH, Math.max(3, (usd / Math.max(maxVolume, 1)) * zoneH));
  const hasL = b.longUsd > 0;
  const hasS = b.shortUsd > 0;
  if (hasL && hasS) {
    const w = Math.max(2, Math.floor(volumeBarWidth * 0.26));
    const total = w * 2 + 1;
    const x0 = centerX - total / 2;
    return [
      { side: "LONG", x: x0, w, h: h(b.longUsd) },
      { side: "SHORT", x: x0 + w + 1, w, h: h(b.shortUsd) },
    ];
  }
  if (hasL || hasS) {
    const w = Math.max(2, Math.floor(volumeBarWidth * 0.32));
    return [{ side: hasL ? "LONG" : "SHORT", x: centerX - w / 2, w, h: h(hasL ? b.longUsd : b.shortUsd) }];
  }
  return [];
}
