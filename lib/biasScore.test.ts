import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateBiasScore, type BiasDeal } from "./biasScore.ts";
import { CHART_TF_MS, CHART_TIMEFRAMES, type ChartTf } from "./timeframes.ts";
import { mergeLiqEvents } from "./liqBuckets.ts";
import type { LiqEvent } from "./liquidations.ts";
import type { Candle } from "./types.ts";

const END = Date.UTC(2026, 11, 24);
/** 60 candles drifting by `step` per candle, ending at END. */
const series = (tf: ChartTf, step: number): Candle[] =>
  Array.from({ length: 60 }, (_, i) => {
    const o = 100 + i * step;
    const c = o + step;
    return { t: END - (60 - i) * CHART_TF_MS[tf], o, c, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, v: 1000, a: 1000 * c };
  });
const liq = { amount24: 1e8, shortLiqUsd15m: 0, longLiqUsd15m: 0, liqVwap15m: 0 };

test("each timeframe is scored on its own candles, not a shared 15-minute window", () => {
  const min1 = series("1m", 0.2); // the last hour is up
  for (const tf of CHART_TIMEFRAMES) {
    if (tf === "1m") continue;
    const down = series(tf, -0.2);
    const r = calculateBiasScore({ timeframe: tf, candles: min1, tfCandles: down, deals: [], latestPrice: down[59].c, ...liq });
    assert.ok(r.priceScore < 0 && r.netScore < 0, `${tf} ${r.netScore}`);
    assert.equal(r.breakdown.windowMs, 15 * CHART_TF_MS[tf]);
  }
  assert.ok(calculateBiasScore({ timeframe: "1m", candles: min1, deals: [], latestPrice: min1[59].c, ...liq }).netScore > 0);
});

test("10s and 1s take flow from trades inside their own window", () => {
  const deal = (agoMs: number, side: number): BiasDeal => ({ price: 100, vol: 50, side, openFlag: 3, timestampMs: END - agoMs });
  // Sells in the last 10 seconds, heavier buys one to two minutes ago.
  const deals = [...Array.from({ length: 9 }, (_, i) => deal(60_000 + i * 5_000, 1)), deal(9_000, 2), deal(5_000, 2), deal(1_000, 2)];
  const run = (tf: ChartTf) => calculateBiasScore({ timeframe: tf, candles: series("1m", 0), tfCandles: series(tf, 0), deals, latestPrice: 100, ...liq });
  const s1 = run("1s");
  const s10 = run("10s");
  assert.equal(s1.breakdown.dealsUsed, 3);
  assert.ok(s1.cvdScore < 0);
  assert.equal(s10.breakdown.dealsUsed, 12);
  assert.ok(s10.cvdScore > 0);
});

test("a liquidation in both the rolling window and the tape counts once", () => {
  const e = { id: "x", side: "LONG", usd: 5_000, price: 100, ts: END - 60_000 } as LiqEvent;
  const run = (liqEvents: LiqEvent[]) =>
    calculateBiasScore({ timeframe: "5m", candles: series("1m", 0), tfCandles: series("5m", 0), deals: [], latestPrice: 100, ...liq, liqEvents });
  const once = run([e]);
  assert.notEqual(once.breakdown.rawLiq, 0);
  assert.deepEqual(run(mergeLiqEvents([e], [e])), once);
  assert.notEqual(run([e, e]).breakdown.rawLiq, once.breakdown.rawLiq);
});
