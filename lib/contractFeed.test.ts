import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";
import type { ContractFeed as Feed, ContractSeed } from "./contractFeed.ts";
import type { MexcMessage } from "./mexcSocket.ts";
import type { SocketStatus } from "./reconnectingSocket.ts";
import type { ContractDetail, ContractKline, ContractTrade } from "./types.ts";

// No real sockets here: the tests drive mexcSocket's listeners. (Node's type stripping also can't load
// reconnectingSocket.ts, which uses a parameter property.)
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.endsWith("/reconnectingSocket.ts")
      ? { url: "data:text/javascript,export class ReconnectingSocket {}", shortCircuit: true }
      : next(specifier, context),
});
const { ContractFeed } = await import("./contractFeed.ts");
const { resetClientFallbackBlocks } = await import("./clientContractFallback.ts");
const { mexcSocket } = await import("./mexcSocket.ts");
const { clearTfCache, loadTf } = await import("./tfCandles.ts");

const SYM = "FOO_USDT";
const MIN = 60_000;
const M = Math.floor(Date.now() / MIN) * MIN - 3 * MIN; // the minute the connection drops in

const socket = mexcSocket as unknown as {
  status: SocketStatus;
  statusListeners: Set<{ fn: (s: SocketStatus) => void }>;
  listeners: Set<(m: MexcMessage) => void>;
};
const status = (s: SocketStatus) => {
  socket.status = s;
  for (const l of socket.statusListeners) l.fn(s);
};
const push = (channel: string, data: unknown, ts?: number) => {
  for (const fn of socket.listeners) fn({ channel, symbol: SYM, data, ts });
};
const deal = (i: string | undefined, p: number, t: number) => push("push.deal", [{ p, v: 1, T: 1, O: 1, t, i }]);
const kline = (t: number, o: number, h: number, l: number, c: number, q: number, ts?: number) =>
  push("push.kline", { t: t / 1000, o, h, l, c, q, a: q * c }, ts);

const k = (timestamp: number, open: number, high: number, low: number, close: number, vol: number): ContractKline => ({
  timestamp, open, high, low, close, vol, amount: vol * close,
});
const tr = (id: string, price: number, timestampMs: number): ContractTrade => ({ id, price, vol: 1, side: 1, openFlag: 1, timestampMs });
const detail = (klines: ContractKline[], trades: ContractTrade[], over: Partial<ContractDetail> = {}): ContractDetail => {
  const p = klines[klines.length - 1].close;
  return {
    symbol: SYM, source: "MEXC", volumeUnit: "contracts", baseCoin: "FOO", contractSize: 1, priceScale: 2,
    ticker: {
      lastPrice: p, fairPrice: p, indexPrice: p, fundingRate: 0, amount24: 1, volume24: 1, riseFallRate: 0,
      high24Price: p, lower24Price: p, holdVol: 0, timestamp: klines[klines.length - 1].timestamp,
    },
    klines, trades, generatedAt: Date.now(), ...over,
  };
};

const realFetch = globalThis.fetch;
let feed: Feed | null = null;
type Pending = { url: string; signal: AbortSignal; reply: (body: unknown, status?: number) => Promise<void>; fail: () => Promise<void> };
let calls: Pending[] = [];
const settle = () => new Promise<void>((r) => setTimeout(r, 5));

/** Every fetch waits for the test to answer it; aborting rejects it, as in a browser. */
function mockFetch() {
  calls = [];
  globalThis.fetch = ((url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      calls.push({
        url: String(url),
        signal,
        reply: (body, s = 200) => (resolve(Response.json(body, { status: s })), settle()),
        fail: () => (reject(new TypeError("fetch failed")), settle()),
      });
    })) as typeof fetch;
}

function open(seed: ContractSeed | null = null): Feed {
  mockFetch();
  socket.status = "connecting";
  feed = new ContractFeed(SYM, seed);
  feed.start();
  return feed;
}

const before = [k(M - MIN, 100, 101, 99, 100, 50), k(M, 100, 100, 100, 100, 1)];
/** Opened, hydrated and streaming; the drop comes part-way through minute M. */
async function streaming(): Promise<Feed> {
  const f = open();
  status("open");
  await calls[0].reply(detail(before, [tr("1", 100, M + 1_000)]));
  deal("2", 101, M + 5_000);
  kline(M, 100, 101, 100, 101, 2);
  assert.equal(calls.length, 1, "the first open does not refetch");
  return f;
}
/** What REST knows after the reconnect: M complete, M+1 and M+2 missed, M+3 forming. */
const after = [
  k(M - MIN, 100, 101, 99, 100, 50), k(M, 100, 110, 95, 108, 40), k(M + MIN, 108, 112, 107, 111, 30),
  k(M + 2 * MIN, 111, 121, 111, 120, 20), k(M + 3 * MIN, 120, 122, 119, 121, 5),
];

afterEach(() => {
  feed?.stop();
  feed = null;
  globalThis.fetch = realFetch;
  resetClientFallbackBlocks();
  clearTfCache();
});

test("a reconnect refetches once and fills the gap without losing live data", async () => {
  const f = await streaming();
  status("reconnecting");
  status("error");
  status("open");
  assert.equal(calls.length, 2);
  // The stream is ahead of the REST answer.
  const now = M + 3 * MIN;
  deal("9", 125, now + 100);
  kline(now, 120, 125, 119, 125, 9, now + 200);
  await calls[1].reply(detail(after, [tr("2", 101, M + 5_000), tr("5", 111, M + MIN + 1_000), tr("9", 125, now + 100)]));
  const s = f.getSnapshot();
  assert.deepEqual(s.min1.map((c) => c.t), after.map((c) => c.timestamp));
  assert.deepEqual([s.min1[1].h, s.min1[1].l, s.min1[1].c, s.min1[1].v], [110, 95, 108, 40], "the complete minute beats the partial one");
  // Opened at 120, not at the close from before the drop (101).
  assert.deepEqual(s.min1[4], { t: now, o: 120, h: 125, l: 119, c: 125, v: 9, a: 9 * 125 });
  assert.equal(f.live().price, 125, "no rollback to the older REST price");
  assert.deepEqual(s.deals.map((d) => d.id), ["1", "2", "5", "9"]);
  await settle();
  assert.equal(calls.length, 2);
});

test("pushes without a trade id are not duplicated by the refetch", async () => {
  const f = await streaming();
  deal(undefined, 102, M + 6_000);
  status("reconnecting");
  status("open");
  await calls[1].reply(detail(after, [tr("x", 102, M + 6_000)]));
  assert.equal(f.getSnapshot().deals.filter((d) => d.t === M + 6_000).length, 1);
});

test("a failed refetch changes nothing on screen, and the next reconnect tries again", async () => {
  const f = await streaming();
  const seen = new Set<string>();
  f.subscribe(() => seen.add(`${f.getSnapshot().status}:${f.getSnapshot().source}`));
  for (const code of [404, 503]) {
    status("reconnecting");
    status("open");
    const all = ["BYBIT", "BINANCE", "OKX", "GATE"].map((source) => ({ source, outcome: "unlisted" }));
    await calls[calls.length - 1].reply({ error: "x", attempts: all }, code);
  }
  assert.deepEqual([...seen], ["ready:MEXC"]);
  status("reconnecting");
  status("open");
  await calls[calls.length - 1].reply(detail(after, []));
  assert.equal(f.getSnapshot().min1.length, 5);
});

test("a reconnect supersedes the hydrate in flight, also when the drop comes mid-refetch", async () => {
  const f = open();
  status("open");
  status("reconnecting");
  status("open");
  await settle();
  assert.equal(calls.length, 2, "the aborted hydrate does not go on to the venue cascade");
  assert.ok(calls[0].signal.aborted);
  assert.equal(f.getSnapshot().status, "loading");
  status("reconnecting");
  await calls[1].reply(detail(before, [])); // answered while disconnected
  assert.equal(f.getSnapshot().status, "ready");
  status("open");
  assert.equal(calls.length, 3);
  await calls[2].reply(detail(after, []));
  assert.equal(f.getSnapshot().min1.length, 5);
});

test("stop() during a refetch drops its answer", async () => {
  const f = await streaming();
  status("reconnecting");
  status("open");
  const s = f.getSnapshot();
  f.stop();
  assert.ok(calls[1].signal.aborted);
  await settle();
  assert.equal(f.getSnapshot(), s);
  assert.equal(calls.length, 2);
});

test("another venue's refetch only fills the gap and keeps MEXC as the source", async () => {
  const f = await streaming();
  status("reconnecting");
  status("open");
  const other = after.map((c) => ({ ...c, high: c.high + 1 }));
  await calls[1].reply(
    detail(other, [tr("BYBIT:1", 100, M + 2_000), tr("BYBIT:2", 111, M + MIN)], { source: "BYBIT", volumeUnit: "base", contractSize: null }),
  );
  const s = f.getSnapshot();
  assert.deepEqual([s.source, s.detail?.source, s.detail?.contractSize], ["MEXC", "MEXC", 1]);
  assert.equal(s.min1[0].h, 101, "a minute MEXC streamed stays");
  assert.deepEqual(s.min1.slice(1, 4).map((c) => c.h), [111, 113, 122]);
  assert.deepEqual(s.deals.map((d) => d.id), ["1", "2", "BYBIT:2"]);
});

const foreign = (price: number) => detail([k(M, price, price, price, price, 1)], [], { source: "BYBIT", volumeUnit: "base", contractSize: null });

test("history of another coin under the same ticker is refused, MEXC's own never is", async () => {
  const seed = { lastPrice: 100, amount24: 1000, volume24: 10 };
  const wrong = open(seed);
  await calls[0].reply(foreign(3));
  assert.equal(wrong.getSnapshot().status, "loading");
  assert.ok(calls[1].url.includes("bybit"), "goes on to the browser cascade");
  for (let i = 1; i < calls.length; i++) await calls[i].fail();
  assert.equal(wrong.getSnapshot().source, "LIVE");
  wrong.stop();
  for (const [s, d, source] of [
    [seed, foreign(110), "BYBIT"],
    [null, foreign(3), "BYBIT"], // no reference price
    [seed, detail([k(M, 3, 3, 3, 3, 1)], []), "MEXC"],
  ] as const) {
    const f = open(s);
    await calls[0].reply(d);
    assert.equal(f.getSnapshot().source, source);
    f.stop();
  }
});

test("timeframe candles of another coin under the same ticker are refused", async () => {
  mockFetch();
  const body = (source: string, price: number) => ({ source, volumeUnit: "base", klines: [k(M, price, price, price, price, 1)] });
  const load = async (source: string, price: number, priceHint: number | null) => {
    clearTfCache();
    calls = [];
    const p = loadTf(SYM, "5m", { priceHint }).then((s) => s.source, () => "refused");
    await calls[0].reply(body(source, price));
    for (let i = 1; i < calls.length; i++) await calls[i].fail();
    return p;
  };
  assert.equal(await load("BYBIT", 3, 100), "refused");
  assert.equal(await load("BYBIT", 110, 100), "BYBIT");
  assert.equal(await load("BYBIT", 3, null), "BYBIT");
  assert.equal(await load("MEXC", 3, 100), "MEXC");
});

test("figures a live ticker leaves out come from the history, also when the ticker was first", async () => {
  const f = open();
  status("open");
  push("push.ticker", { symbol: SYM, lastPrice: 101, timestamp: M + 1_000 });
  const d = detail(before, []);
  await calls[0].reply({ ...d, ticker: { ...d.ticker, amount24: 5_000, fundingRate: 0.001 } });
  push("push.ticker", { symbol: SYM, lastPrice: 102, timestamp: M + 2_000 });
  await new Promise((r) => setTimeout(r, 300));
  const t = f.getSnapshot().ticker!;
  assert.deepEqual([t.lastPrice, t.amount24, t.fundingRate], [102, 5_000, 0.001]);
});
