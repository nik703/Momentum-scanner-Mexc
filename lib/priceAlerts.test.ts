import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAlerts, tripAlerts, type PriceAlert } from "./priceAlerts.ts";

const al = (price: number, dir: PriceAlert["dir"], symbol = "BTC_USDT"): PriceAlert => ({ id: `${symbol}${price}`, symbol, price, text: String(price), dir, at: 1 });

test("an alert goes off once, when price reaches or jumps over its level", () => {
  assert.equal(tripAlerts([al(100, 1)], "BTC_USDT", 99.9, 2), null);
  for (const p of [100, 140]) {
    const r = tripAlerts([al(100, 1)], "BTC_USDT", p, 2);
    assert.equal(r?.fired.length, 1);
    assert.equal(r?.left.length, 0);
  }
  assert.equal(tripAlerts([al(100, -1)], "BTC_USDT", 100.1, 2), null);
  assert.equal(tripAlerts([al(100, -1)], "BTC_USDT", 90, 2)?.fired.length, 1);
});

test("other coins and other levels are left alone", () => {
  const all = [al(100, 1), al(200, 1), al(100, 1, "ETH_USDT")];
  const r = tripAlerts(all, "BTC_USDT", 150, 2);
  assert.deepEqual(r?.fired, [all[0]]);
  assert.deepEqual(r?.left, [all[1], all[2]]);
});

test("a level set exactly on the price waits until price leaves it and comes back", () => {
  assert.equal(tripAlerts([al(100, 0)], "BTC_USDT", 100, 2), null);
  const r = tripAlerts([al(100, 0)], "BTC_USDT", 101, 2);
  assert.equal(r?.fired.length, 0);
  assert.equal(r?.left[0].dir, -1);
  assert.equal(tripAlerts(r!.left, "BTC_USDT", 100, 2)?.fired.length, 1);
});

test("saved alerts are validated", () => {
  const good = al(1.5, 1);
  assert.deepEqual(parseAlerts(JSON.stringify([good, { ...good, price: -1 }, { ...good, symbol: "<b>" }, { ...good, text: "x" }, { ...good, dir: 2 }, null])), [good]);
  for (const raw of [null, "", "{", "{}", "null"]) assert.deepEqual(parseAlerts(raw), []);
});

test("prices from before the alert was set don't count", () => {
  assert.equal(tripAlerts([{ ...al(100, -1), at: 50 }], "BTC_USDT", 90, 50), null);
  assert.equal(tripAlerts([{ ...al(100, -1), at: 50 }], "BTC_USDT", 90, 51)?.fired.length, 1);
});
