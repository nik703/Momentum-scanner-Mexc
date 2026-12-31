import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketLiquidations } from "./liqBuckets.ts";
import { LiquidationFeed } from "./liquidationFeed.ts";
import { parseBybitLiquidation } from "./liquidations.ts";

const bybit = (rows: Array<[ts: number, side: "Buy" | "Sell", qty: number, price: number]>, s = "BTCUSDT") =>
  JSON.stringify({ topic: `allLiquidation.${s}`, data: rows.map(([T, S, v, p]) => ({ T, s, S, v: String(v), p: String(p) })) });

test("liquidations of the same millisecond and size all count, a repeated frame doesn't", () => {
  const feed = new LiquidationFeed("BTC", ["bybit"]);
  const now = Date.now();
  const frame = bybit([[now, "Buy", 1, 20], [now, "Buy", 1, 21], [now, "Buy", 1, 21]]);
  feed["add"](parseBybitLiquidation(frame, "BTC"));
  feed["add"](parseBybitLiquidation(frame, "BTC"));
  const s = feed["build"]();
  assert.equal(s.session.count, 3);
  assert.equal(s.longLiqUsd15m, 62);
});

test("bars of closed candles keep every liquidation after 15 minutes and thousands of newer ones", () => {
  const feed = new LiquidationFeed("BTC", ["bybit"]);
  const real = Date.now;
  const t0 = 1_798_000_200_000 - (1_798_000_200_000 % 900_000);
  let now = t0;
  Date.now = () => now;
  try {
    feed["add"](parseBybitLiquidation(bybit([[t0 + 1000, "Buy", 100, 50_000]]), "BTC"));
    for (let i = 0; i < 3600; i++) {
      now = t0 + 2000 + i * 1000;
      feed["add"](parseBybitLiquidation(bybit([[now, "Sell", 0.001, 50_000 + (i % 7)]]), "BTC"));
      if (i % 30 === 0) feed["prune"]();
    }
    feed["prune"]();
    const s = feed["build"]();
    const bars = bucketLiquidations(s.history, 900_000);
    assert.equal(bars.get(t0)?.longUsd, 5_000_000);
    const shorts = [...bars.values()].reduce((a, b) => a + b.shortUsd, 0);
    assert.ok(Math.abs(shorts - s.session.shortUsd) < 1e-3);
    assert.equal(s.longLiqUsd15m, 0);
    assert.ok(feed.bufferSizes().buckets < 1000);
  } finally {
    Date.now = real;
  }
});

test("prices of 1000-prefixed listings are converted to the open contract's units", () => {
  const frame = bybit([[Date.now(), "Sell", 1000, 0.0039]], "1000PEPEUSDT");
  const one = new LiquidationFeed("PEPE", ["bybit"]);
  one["add"](parseBybitLiquidation(frame, "PEPE"));
  assert.ok(Math.abs(one["build"]().liqVwap15m - 0.0000039) < 1e-15);
  assert.ok(Math.abs(one["build"]().shortLiqUsd15m - 3.9) < 1e-9);
  const thousand = new LiquidationFeed("PEPE", ["bybit"], 1000);
  thousand["add"](parseBybitLiquidation(frame, "PEPE"));
  assert.ok(Math.abs(thousand["build"]().liqVwap15m - 0.0039) < 1e-12);
});
