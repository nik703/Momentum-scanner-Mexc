import assert from "node:assert/strict";
import { test } from "node:test";
import { diffChannels, focusChannels, mexcSocket, searchChannels, tickersChannels, uniqueChannels } from "./mexcSocket.ts";
import { LIVE_MS, SearchPrices } from "./searchPrices.ts";

test("the newest of ticker and trade wins, and old prices stop being live", () => {
  const s = new SearchPrices();
  const now = Date.now();
  const off = s.subscribe(() => {});
  const tickers = (lastPrice: number, timestamp: number) =>
    s.onMessage({ channel: "push.tickers", data: [{ symbol: "BTC_USDT", lastPrice, riseFallRate: 0.1, amount24: 5, timestamp }, null] }, now);
  const deal = (p: number, t: number) => s.onMessage({ channel: "push.deal", symbol: "BTC_USDT", data: [{ p, v: 1, T: 1, t }] }, now);
  const price = () => s.get("BTC_USDT,ETH_USDT", now).get("BTC_USDT")?.price;

  deal(120, now - 3000);
  assert.equal(price(), undefined);
  tickers(110, now - 2000);
  assert.equal(price(), 110);
  deal(121, now - 1000);
  deal(90, now - 1500); // late
  assert.equal(price(), 121);
  assert.ok(Math.abs(s.get("BTC_USDT", now).get("BTC_USDT")!.riseFallRate! - 0.21) < 1e-9); // from 100
  tickers(115, now);
  assert.equal(price(), 115);
  assert.equal(s.get("BTC_USDT,ETH_USDT", now).size, 1);
  // Later messages only hold the coins that changed.
  s.onMessage({ channel: "push.tickers", data: [{ symbol: "ETH_USDT", lastPrice: 7, timestamp: now }] }, now);
  assert.equal(price(), 115);
  assert.equal(s.get("BTC_USDT,ETH_USDT", now).size, 2);
  assert.equal(s.get("BTC_USDT", now + LIVE_MS + 1).size, 0);
  off();
});

test("searching never drops a channel the page itself needs", () => {
  const page = focusChannels("BTC_USDT");
  const searching = uniqueChannels([...page, ...searchChannels(["BTC_USDT", "ETH_USDT"])]);
  const methods = (f: string[]) => f.map((x) => JSON.parse(x)).map((x) => `${x.method}:${x.param.symbol ?? ""}`);
  assert.deepEqual(methods(diffChannels(page, searching)), ["sub.tickers:", "sub.deal:ETH_USDT"]);
  assert.deepEqual(methods(diffChannels(searching, page)), ["unsub.tickers:", "unsub.deal:ETH_USDT"]);
  const boards = tickersChannels();
  assert.deepEqual(diffChannels(boards, uniqueChannels([...boards, ...searchChannels([])])), []);
});

test("on desktop the boards' prices keep coming while a coin is open; elsewhere they stop", () => {
  mexcSocket.setFocus(null);
  mexcSocket.setFocus("BTC_USDT", true);
  assert.deepEqual(mexcSocket.activeChannels(), ["ticker:BTC_USDT", "kline:BTC_USDT", "deal:BTC_USDT", "tickers"]);
  mexcSocket.setFocus("BTC_USDT"); // the window became small
  assert.deepEqual(mexcSocket.activeChannels(), ["ticker:BTC_USDT", "kline:BTC_USDT", "deal:BTC_USDT"]);
  mexcSocket.setFocus("BTC_USDT", true);
  mexcSocket.dropFocusChannels("BTC_USDT");
  assert.deepEqual(mexcSocket.activeChannels(), ["tickers"]);
  mexcSocket.setFocus(null);
  assert.deepEqual(mexcSocket.activeChannels(), ["tickers"]);
});
