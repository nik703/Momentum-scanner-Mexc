import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import { fetchContractInBrowser, fetchKlinesInBrowser, resetClientFallbackBlocks } from "../clientContractFallback.ts";
import { MexcError } from "../mexc.ts";
import { fetchContractWithFallback, fetchKlinesWithFallback } from "./contractFallback.ts";
import { cachedLastPrice, getUniverse } from "./universe.ts";

const MIN = 60_000;
beforeEach(() => resetClientFallbackBlocks());

/** Bybit lists a coin called FOO at `price`; nobody else lists it. */
const bybitAt = (price: number) => async (url: string) => {
  if (!url.includes("symbol=FOOUSDT") || !url.includes("api.bybit.com")) return { status: 200, body: { retCode: 10001 } };
  const list = url.includes("/kline?") ? [[String(Date.now() - MIN), price, price, price, price, "10", String(10 * price)]] : [];
  return { status: 200, body: { retCode: 0, result: { list } } };
};
const blocked = async () => {
  throw new MexcError("MEXC HTTP 403", null, 403);
};

test("with MEXC blocked, a same-ticker coin at another price is rejected using the cached MEXC price", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 21) });
  const get = async (price: number) => {
    const o = { fetchJson: bybitAt(price), venues: ["BYBIT"] as const };
    const detail = await fetchContractWithFallback("FOO_USDT", { ...o, mexc: blocked });
    const klines = await fetchKlinesWithFallback("FOO_USDT", "5m", { ...o, mexcKlines: blocked });
    return [detail.source, klines.source];
  };
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, code: 0, data: [{ symbol: "FOO_USDT", lastPrice: 2, amount24: 1, volume24: 1, riseFallRate: 0 }] }),
  );

  // Nothing cached yet: no check, and looking doesn't fetch.
  assert.equal(cachedLastPrice("FOO_USDT"), null);
  assert.deepEqual(await get(500), ["BYBIT", "BYBIT"]);
  assert.equal(fetchMock.mock.callCount(), 0);

  await getUniverse();
  assert.equal(cachedLastPrice("FOO_USDT"), 2);
  assert.equal(cachedLastPrice("BAR_USDT"), null);
  assert.deepEqual(await get(500), ["LIVE", "LIVE"]);
  assert.deepEqual(await get(2.1), ["BYBIT", "BYBIT"]);

  // Too old to be a fair reference.
  t.mock.timers.tick(10 * MIN);
  assert.equal(cachedLastPrice("FOO_USDT"), null);
  assert.deepEqual(await get(500), ["BYBIT", "BYBIT"]);
  assert.equal(fetchMock.mock.callCount(), 1);
});

/** Every browser request fails like a dropped connection; `ask` returns how many requests were sent. */
function brokenNetwork(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 21) });
  const f = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  return async (load: () => Promise<unknown>) => {
    const before = f.mock.callCount();
    await load();
    return f.mock.callCount() - before;
  };
}
const detail = () => fetchContractInBrowser("FOO_USDT");
const klines = () => fetchKlinesInBrowser("FOO_USDT", "5m");

test("browser fallback: an unreachable venue is skipped for a few minutes, not until reload", async (t) => {
  const ask = brokenNetwork(t);
  assert.equal(await ask(detail), 4);
  assert.equal(await ask(detail), 0);
  assert.equal(await ask(klines), 0);
  t.mock.timers.tick(5 * MIN);
  assert.equal(await ask(klines), 4);
  assert.equal(await ask(detail), 0);
});

test("browser fallback: failures while the device is offline don't count against the venues", async (t) => {
  const ask = brokenNetwork(t);
  const own = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  t.after(() => (own ? Object.defineProperty(globalThis, "navigator", own) : Reflect.deleteProperty(globalThis, "navigator")));
  assert.equal(await ask(detail), 4);
  assert.equal(await ask(detail), 4);
  assert.equal(await ask(klines), 4);
});
