import assert from "node:assert/strict";
import { test } from "node:test";
import { gridPhase } from "./candles.ts";
import { bucketLiquidations, mergeLiqEvents } from "./liqBuckets.ts";
import type { LiqEvent } from "./liquidations.ts";
import { TF_MS } from "./timeframes.ts";

const ev = (id: string, ts: number, usd: number, side: "LONG" | "SHORT" = "LONG") => ({ id, ts, usd, side, price: 100 }) as LiqEvent;

test("mergeLiqEvents keeps every event of both lists once", () => {
  const [a, b, c] = [ev("a", 1, 10), ev("b", 2, 20), ev("c", 3, 30)];
  assert.deepEqual(mergeLiqEvents([b, c], [c, b, a]).map((e) => e.id).sort(), ["a", "b", "c"]);
  assert.deepEqual(mergeLiqEvents([], []), []);
});

test("weekly buckets open on Monday like the weekly candles", () => {
  const W = TF_MS["1w"];
  const monday = Date.UTC(2026, 11, 21);
  const phase = gridPhase(monday, W);
  const wed = Date.UTC(2026, 11, 23, 12);
  const sat = Date.UTC(2026, 11, 26, 12); // epoch weeks split this week on Thursday
  const m = bucketLiquidations([ev("a", wed, 10), ev("b", sat, 5, "SHORT"), ev("c", monday - 1, 7)], W, phase);
  assert.deepEqual(m.get(monday), { longUsd: 10, shortUsd: 5 });
  assert.deepEqual(m.get(monday - W), { longUsd: 7, shortUsd: 0 });
});
