import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateBiasScore } from "./biasScore.ts";
import { computeTf, type SymbolState } from "./calculator.ts";
import { averageTrueRange, detectChartFormation } from "./formations.ts";
import { fmtPct, fmtPrice } from "./format.ts";
import type { Candle } from "./types.ts";

const MIN = 60_000;
const T0 = 1_760_000_040_000 - (1_760_000_040_000 % MIN);
const FLAT = { netScore: 0, priceScore: 0, cvdScore: 0 };

/** Zigzag between two lines, touching each every 8 candles. */
function zigzag(upper: (i: number) => number, lower: (i: number) => number, n = 50): Candle[] {
  const mid = (i: number) => {
    const p = (i % 8) / 4;
    const k = p <= 1 ? p : 2 - p;
    return lower(i) + (upper(i) - lower(i)) * k;
  };
  return Array.from({ length: n }, (_, i) => {
    const o = mid(i - 1 < 0 ? 0 : i - 1);
    const c = mid(i);
    return { t: T0 + i * MIN, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1, a: 100 };
  });
}
const detect = (c: Candle[], net = 0) => detectChartFormation(c, { ...FLAT, netScore: net }, averageTrueRange(c));

test("a mirrored falling wedge is a rising wedge, also when its upper line is nearly flat", () => {
  const falling = zigzag((i) => 110 - i * 0.16, (i) => 100 - i * 0.05);
  const rising = falling.map((c) => ({ ...c, o: 200 - c.o, h: 200 - c.l, l: 200 - c.h, c: 200 - c.c }));
  assert.equal(detect(falling)?.pattern, "FALLING WEDGE");
  assert.equal(detect(rising)?.pattern, "RISING WEDGE");
});

test("no estimate when the target would be at or below zero", () => {
  const c = zigzag((i) => 10 - i * 0.16, (i) => 3 - i * 0.05);
  const f = detect(c, -20)!;
  assert.equal(f.brokeOut, null);
  assert.ok(f.target <= 0);
  assert.equal(f.estimate, false);
  assert.equal(detect(zigzag((i) => 110 - i * 0.16, (i) => 100 - i * 0.05), 20)!.estimate, true);
});

test("a flat stretch counts as one swing, and none when price moves on in the same direction", () => {
  const steps = [100, 100.8, 100.7, 100.7, 101.8, 101.1, 100.1];
  const c = Array.from({ length: 50 }, (_, i) => {
    const p = steps[Math.min(steps.length - 1, Math.floor(i / 7))];
    return { t: T0 + i * MIN, o: p, h: p, l: p, c: p, v: 0, a: 0 };
  });
  assert.equal(detect(c), null);
});

test("minutes missed during a disconnect are estimated from candles", () => {
  const now = T0 + 60 * MIN;
  const candles = Array.from({ length: 60 }, (_, i) => {
    const selling = i >= 51;
    const o = selling ? 100 - (i - 51) * 0.5 : 100;
    const c = selling ? o - 0.5 : 100;
    return { t: T0 + i * MIN, o, h: Math.max(o, c) + 0.02, l: Math.min(o, c) - 0.02, c, v: 1000, a: 1000 * c };
  });
  const recent = Array.from({ length: 20 }, (_, i) => ({ price: 95.5, vol: 1, side: (1 + (i % 2)) as 1 | 2, openFlag: 3, timestampMs: now - 1000 - i }));
  const before = Array.from({ length: 40 }, (_, i) => ({ price: 100, vol: 100, side: 1 as const, openFlag: 3, timestampMs: T0 + 46 * MIN + i * 6000 }));
  const score = (deals: typeof recent | typeof before) =>
    calculateBiasScore({ timeframe: "1m", candles, deals, latestPrice: 95.5, amount24: 1e8, shortLiqUsd15m: 0, longLiqUsd15m: 0, liqVwap15m: 0, now }).cvdScore;
  assert.ok(score(recent) < -10);
  assert.ok(score([...before, ...recent]) < -5, "the gap's selling still counts");
});

test("volume % is unknown when there was next to no trading before", () => {
  const st = { price: 1, liveDelta: 0, t: [], o: Array(24).fill(1), c: Array(24).fill(1), a: [...Array(18).fill(0), ...Array(6).fill(1000)] } as unknown as SymbolState;
  assert.equal(computeTf(st, "30M").volChange, null);
});

test("prices keep their digits below 1e-8, and percentages stay short and signless at zero", () => {
  assert.equal(fmtPrice(6.2e-9), "0.0000000062");
  assert.equal(fmtPrice(0.02356), "0.023560");
  assert.equal(fmtPct(0.001), "0.00%");
  assert.equal(fmtPct(-0.001), "0.00%");
  assert.equal(fmtPct(-1.5), "-1.50%");
  assert.equal(fmtPct(228003.4, 1), "+228K%");
});
