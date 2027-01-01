import assert from "node:assert/strict";
import { test } from "node:test";
import { closedBreakout, isNewBreakout, parseBreakoutTfs } from "./breakoutAlerts.ts";
import { bollinger, overlayLines, parseOverlayParams, sma } from "./indicators.ts";
import type { Candle } from "./types.ts";

test("averages and bands", () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [Number.NaN, 1.5, 2.5, 3.5]);
  const b = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2);
  assert.equal(b.mid[7], 5);
  assert.equal(b.upper[7], 9); // the textbook example: deviation 2
  assert.equal(b.lower[7], 1);
  assert.equal(overlayLines([1, 2, 3], { ema: [9, 21], sma: [50, 200], bb: [20, 2] }).length, 7);
});

test("lengths are clamped, junk falls back", () => {
  assert.deepEqual(parseOverlayParams("ema", "[5,9999]"), [5, 200]);
  assert.deepEqual(parseOverlayParams("bb", '["x",2.56]'), [20, 2.6]);
  assert.deepEqual(parseOverlayParams("sma", "{"), [50, 200]);
  assert.deepEqual(parseBreakoutTfs("4H,15M,7M"), ["15M", "4H"]);
});

test("a close outside a range alerts once, a wick doesn't", () => {
  const M = 15 * 60_000;
  const t0 = 1_800_000_000_000 - (1_800_000_000_000 % M);
  // A range between 100 and 110, touched in turn every 6 candles.
  const bars: Candle[] = Array.from({ length: 80 }, (_, i) => {
    const p = 105 + 4.6 * Math.sin((i * Math.PI) / 6);
    const q = 105 + 4.6 * Math.sin(((i + 1) * Math.PI) / 6);
    return { t: t0 + i * M, o: p, c: q, h: Math.max(p, q) + 0.4, l: Math.min(p, q) - 0.4, v: 1, a: 100 };
  });
  const closeT = t0 + 81 * M;
  const last = (c: number, h: number): Candle => ({ t: t0 + 80 * M, o: bars[79].c, c, h, l: 104, v: 1, a: 1 });
  const hit = closedBreakout([...bars, last(116, 117)], M, closeT);
  assert.ok(hit && hit !== "wait" && hit.dir === "UP", JSON.stringify(hit));
  assert.equal(closedBreakout([...bars, last(106, 117)], M, closeT), null);
  assert.equal(closedBreakout(bars, M, closeT), "wait");
  assert.equal(isNewBreakout(undefined, hit), true);
  assert.equal(isNewBreakout({ at: hit.at - M, pattern: hit.pattern }, hit), false);
});
