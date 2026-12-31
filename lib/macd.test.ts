import assert from "node:assert/strict";
import { test } from "node:test";
import { allDivergences, computeMacd, currentDivergences, MACD_MIN, PIVOT_RIGHT } from "./macd.ts";
import type { Candle } from "./types.ts";

const series = (closes: number[]): Candle[] =>
  closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: i * 60_000, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 1, a: 1 };
  });

/** Straight legs between turning points: [value, candles to get there]. */
const legs = (start: number, ...to: [number, number][]) => {
  const out = [start];
  for (const [v, n] of to) {
    const from = out[out.length - 1];
    for (let i = 1; i <= n; i++) out.push(from + ((v - from) * i) / n);
  }
  return out;
};
const now = (c: number[]) => {
  const s = series(c);
  return currentDivergences(s, computeMacd(c), s.length).map((d) => d.kind);
};
const mirror = (c: number[]) => c.map((x) => 300 - x);

test("MACD starts at candle 34 and is zero on a flat price", () => {
  const m = computeMacd(new Array(60).fill(5));
  assert.equal(m.hist.findIndex((x) => !Number.isNaN(x)), MACD_MIN - 1);
  assert.ok(Math.abs(m.hist[59]) < 1e-12);
});

test("regular and hidden divergences, both ways", () => {
  // A fast rise, then a slower one to a slightly higher high.
  const bear = legs(100, [100, 60], [120, 10], [114, 6], [121, 18], [118, 4]);
  assert.deepEqual(now(bear), ["BEAR"]);
  assert.deepEqual(now(mirror(bear)), ["BULL"]);
  // Downtrend: a slow bounce, then a sharper one that stops lower.
  const hidden = legs(150, [150, 40], [110, 40], [114, 8], [100, 12], [110, 5], [107, 4]);
  assert.deepEqual(now(hidden), ["HIDDEN BEAR"]);
  assert.deepEqual(now(mirror(hidden)), ["HIDDEN BULL"]);
});

test("a signal ends when price goes past its swing", () => {
  const bear = legs(100, [100, 60], [120, 10], [114, 6], [121, 18], [118, 4], [123, 3]);
  assert.ok(!now(bear).includes("BEAR"));
});

test("signals never change once made", () => {
  let x = 7;
  const rnd = () => (x = (x * 16807) % 2147483647) / 2147483647 - 0.5;
  const c = [100];
  for (let i = 1; i < 400; i++) c.push(c[i - 1] * (1 + rnd() * 0.02));
  const s = series(c);
  const m = computeMacd(c);
  const all = allDivergences(s, m).map((d) => `${d.kind}${d.a.i}-${d.b.i}`);
  assert.ok(all.length > 5);
  for (const d of allDivergences(s, m)) {
    const end = d.b.i + PIVOT_RIGHT + 1;
    const then = allDivergences(s.slice(0, end), computeMacd(c.slice(0, end)));
    assert.ok(then.some((e) => e.kind === d.kind && e.a.i === d.a.i && e.b.i === d.b.i));
  }
});
