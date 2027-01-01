import assert from "node:assert/strict";
import { test } from "node:test";
import { chosenMarkets, coinName, coinVenue, isCoinId, MARKETS, marketsPath, parseMarkets, parseMarketsPath, venueSymbol, type Venue } from "./coinId.ts";
import { parseBars, parseCoins, pickListings, type VenueCoin } from "./server/markets.ts";
import { ScannerStore } from "./store.ts";
import { parseVenueMessage } from "./venueStreams.ts";
import { parseWatchlist, toggleWatched } from "./watchlist.ts";

test("coin ids name their exchange, MEXC's stay plain", () => {
  assert.equal(coinVenue("XMR_USDT.OKX"), "OKX");
  assert.equal(coinVenue("BTC_USDT"), null);
  assert.equal(coinName("XMR_USDT.OKX"), "XMR");
  for (const bad of ["XMR_USDT.MEXC", "XMR_USDT.NOPE", "xmr_USDT", "../x", "XMR_USDT.OKX/a", 5]) assert.equal(isCoinId(bad), false);
  assert.equal(venueSymbol("BTC", "KUCOIN"), "XBTUSDTM");
  assert.equal(venueSymbol("1000PEPE", "HYPER"), "kPEPE");
});

test("the exchange setting survives junk, and its path has one spelling", () => {
  assert.equal(chosenMarkets(parseMarkets(null)).length, 10);
  assert.deepEqual(chosenMarkets(parseMarkets('{"mode":"one","one":"WEEX"}')), ["WEEX"]);
  assert.deepEqual(chosenMarkets(parseMarkets('{"mode":"several","several":["NOPE","GATE","MEXC"]}')), ["MEXC", "GATE"]);
  assert.equal(parseMarkets("{nope").mode, "all");
  assert.deepEqual(parseMarketsPath(marketsPath(MARKETS)), [...MARKETS]);
  for (const bad of ["weex-mexc", "MEXC", "mexc-mexc", "mexc-nope", ""]) assert.equal(parseMarketsPath(bad), null);
});

const coin = (base: string, last: number, amount24: number): VenueCoin => ({ base, last, amount24, volume24: 0, change24: 0, high24: last, low24: last, funding: 0 });
const book = (...c: VenueCoin[]) => new Map(c.map((x) => [x.base, x]));

test("each coin is listed once, MEXC's under any spelling first", () => {
  const by = new Map<Venue, ReadonlyMap<string, VenueCoin>>([
    ["OKX", book(coin("XMR", 300, 8e6), coin("FIL", 1, 9e6), coin("PEPE", 0.00001, 9e6), coin("TINY", 1, 10), coin("TWIN", 5, 4e6))],
    ["BYBIT", book(coin("XMR", 300, 9e6), coin("1000PEPE", 0.01, 9e6))],
    ["WEEX", book(coin("XMR", 300, 90e6), coin("MU", 500, 5e6))],
  ]);
  const mexc = new Map([["FILECOIN", 1.001], ["1000PEPE", 0.01], ["MUSTOCK", 501], ["TWIN", 900]]);
  // XMR: far more active on WEEX. TWIN: MEXC's coin of that name is another one.
  assert.deepEqual(pickListings(by, mexc).map((x) => x.id), ["XMR_USDT.WEEX", "TWIN_USDT.OKX"]);
  assert.equal(pickListings(by, null).some((x) => x.id === "FIL_USDT.OKX"), true);
});

test("REST lists and candles", () => {
  const hl = parseCoins("HYPER", [{ universe: [{ name: "kPEPE" }, { name: "OLD", isDelisted: true }] }, [{ midPx: "2", dayNtlVlm: "50", prevDayPx: "1", funding: "0.1" }, { midPx: "2", dayNtlVlm: "50" }]]);
  assert.deepEqual([...hl.keys()], ["1000PEPE"]);
  assert.equal(hl.get("1000PEPE")!.change24, 1);
  assert.equal(parseCoins("BINGX", { data: [{ symbol: "NCSKTSLA2USD-USDT", lastPrice: "1", quoteVolume: "9" }] }).size, 0);
  const t = Math.floor(Date.now() / 60_000) * 60_000;
  // Newest first, and volume in coins only.
  const bars = parseBars("BINGX", { data: [{ time: t, open: "2", high: "3", low: "1", close: "2", volume: "10" }, { time: t - 60_000, open: "2", high: "3", low: "1", close: "2", volume: "0" }] });
  assert.deepEqual(bars.map((b) => [b.timestamp, b.vol, b.amount]), [[t - 60_000, 0, 0], [t, 10, 20]]);
  assert.deepEqual(parseBars("OKX", { data: [["x"], null, [String(t), "0", "1", "1", "1"]] }), []);
});

test("live messages", () => {
  const ev = (v: Venue, m: unknown) => parseVenueMessage(v, JSON.stringify(m));
  assert.deepEqual(ev("GATE", { channel: "futures.trades", event: "update", result: [{ contract: "XRP_USDT", size: -3, price: "1.5", create_time_ms: 7, id: 9 }] }), { trades: [{ sym: "XRP_USDT", p: 1.5, v: 3, T: 2, t: 7, i: 9 }] });
  assert.deepEqual(ev("KUCOIN", { subject: "match", data: { symbol: "XRPUSDTM", side: "buy", size: 2, price: "1.5", ts: 1e15, tradeId: "a" } }), { trades: [{ sym: "XRPUSDTM", p: 1.5, v: 2, T: 1, t: 1e9, i: "a" }] });
  const by = ev("BYBIT", { topic: "tickers.XRPUSDT", ts: 5, data: { lastPrice: "1.5" } });
  assert.ok(by && "ticks" in by && by.ticks[0].last === 1.5 && by.ticks[0].amount24 === undefined);
  for (const v of MARKETS) if (v !== "MEXC") for (const bad of ["pong", "{}", "[]", "null", '{"data":null}', '{"event":"subscribe"}']) assert.equal(parseVenueMessage(v, bad), null);
});

test("other exchanges' coins join the boards, and leave with the setting", (t) => {
  const now = Math.floor(Date.now() / 300_000) * 300_000 + 60_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const k = { t: [], o: [], c: [], a: [] } as { t: number[]; o: number[]; c: number[]; a: number[] };
  for (let i = 11; i >= 0; i--) {
    k.t.push(now - 60_000 - i * 300_000);
    k.o.push(10);
    k.c.push(10);
    k.a.push(100);
  }
  const s = new ScannerStore();
  s.start();
  s.applyListings({ generatedAt: now, pending: 0, down: [], symbols: [{ symbol: "XMR_USDT.OKX", lastPrice: 10, amount24: 5000, volume24: 500, at: now, k }] });
  s.applyTickers([{ symbol: "XMR_USDT.OKX", lastPrice: 10, volume24: 510 }]); // the stream's own count
  s.applyTickers([{ symbol: "XMR_USDT.OKX", lastPrice: 11, volume24: 512 }]);
  t.mock.timers.tick(300);
  const row = s.getSnapshot().rows[0];
  assert.equal(row.symbol, "XMR_USDT.OKX");
  assert.ok(Math.abs(row.tf["15M"].move! - 10) < 1e-9);
  assert.equal(row.tf["15M"].turnover, 322); // 3 candles, and 2 coins at 11
  assert.equal(s.getSnapshot().lastTickAt, null);
  // Candles fetched a while after that volume already hold it.
  t.mock.timers.tick(20_000);
  s.applyTickers([{ symbol: "XMR_USDT.OKX", lastPrice: 11, volume24: 513 }]);
  t.mock.timers.tick(5_000);
  s.applyTickers([{ symbol: "XMR_USDT.OKX", lastPrice: 11, volume24: 515 }]);
  s.applyListings({ generatedAt: now + 25_000, pending: 0, down: [], symbols: [{ symbol: "XMR_USDT.OKX", lastPrice: 11, amount24: 5000, volume24: 500, at: now + 22_000, k }] });
  t.mock.timers.tick(300);
  assert.equal(s.getSnapshot().rows[0].tf["15M"].turnover, 322);
  s.resetListings(true);
  t.mock.timers.tick(300);
  assert.equal(s.getSnapshot().rows.length, 0);
  s.stop();
});

test("watchlist", () => {
  assert.deepEqual(parseWatchlist('["BTC_USDT","XMR_USDT.OKX","BTC_USDT","<b>",1]'), ["BTC_USDT", "XMR_USDT.OKX"]);
  assert.deepEqual(toggleWatched(["A_USDT"], "A_USDT"), []);
  const full = Array.from({ length: 30 }, (_, i) => `C${i}_USDT`);
  assert.equal(toggleWatched(full, "X_USDT"), full);
});
