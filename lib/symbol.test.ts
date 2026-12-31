import assert from "node:assert/strict";
import { test } from "node:test";
import { priceMultiplier, symbolMatcher } from "./symbol.ts";

test("board search matches the coin, not the USDT every symbol ends in", () => {
  const all = ["BTC_USDT", "SUI_USDT", "SOL_USDT", "GRASS_USDT", "USELESS_USDT", "USDC_USDT", "KAS_USDT", "1000PEPE_USDT"];
  const find = (q: string) => all.filter(symbolMatcher(q)).map((s) => s.replace("_USDT", ""));
  assert.deepEqual(find("su"), ["SUI"]);
  assert.deepEqual(find("usd"), ["USDC"]);
  assert.deepEqual(find("t"), ["BTC"]);
  for (const q of ["btc", "BTC_USDT", "btcusdt", "btcusd", "btc/usdt"]) assert.deepEqual(find(q), ["BTC"], q);
  assert.deepEqual(find("pepeusdt"), ["1000PEPE"]);
  assert.equal(find(" ").length, all.length);
});

test("price multipliers of listings", () => {
  for (const [s, k] of [["1000PEPE_USDT", 1000], ["1000000MOGUSDT", 1e6], ["PF_1000SHIBUSD", 1000], ["BTCUSDT", 1], ["1INCH_USDT", 1], ["10000SATSUSDT", 10000]] as const) assert.equal(priceMultiplier(s), k, s);
});
