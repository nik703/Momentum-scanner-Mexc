import assert from "node:assert/strict";
import { test } from "node:test";
import { MexcError } from "../mexc.ts";
import { ScannerStore } from "../store.ts";
import type { BootstrapPayload } from "../types.ts";
import { Pacer } from "./pacer.ts";
import { SeriesPool } from "./seriesPool.ts";

test("the pacer never exceeds its window, serves priority first, and honours aborts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const p = new Pacer(4, 100);
  const at: number[] = [];
  const order: number[] = [];
  const go = (prio: number) => p.take(prio).then(() => (at.push(Date.now()), order.push(prio)));
  const ac = new AbortController();
  const jobs = [2, 2, 2, 2, 2, 2, 1, 1, 0].map(go);
  const dead = assert.rejects(p.take(0, ac.signal));
  ac.abort();
  for (let ms = 0; ms < 400; ms++) {
    await Promise.resolve();
    t.mock.timers.tick(1);
  }
  await Promise.all([...jobs, dead]);
  assert.deepEqual(order, [2, 2, 2, 2, 0, 1, 1, 2, 2]);
  for (let i = 4; i < at.length; i++) assert.ok(at[i] - at[i - 4] >= 99, `${at[i] - at[i - 4]}ms`);

  const pass = async (ms: number) => {
    for (let i = 0; i < ms; i++) {
      t.mock.timers.tick(1);
      await Promise.resolve();
    }
  };
  p.backOff(500);
  let sent = 0;
  void p.take(0).then(() => sent++);
  await pass(490);
  assert.equal(sent, 0, "waits out a back-off");
  await pass(20);
  assert.equal(sent, 1);
});

test("the pool retries rate limits, fetches missing contracts first and replaces stand-ins", async () => {
  const calls: string[] = [];
  let refuse = 2;
  const pool = new SeriesPool<string>({
    freshMs: 1_000, keepMs: 5_000, priority: 1, pacer: new Pacer(50, 10),
    fetch: async (s) => {
      calls.push(s);
      if (s === "B" && refuse-- > 0) throw new MexcError("too frequent", 510);
      return `mexc ${s}`;
    },
  });
  pool.standIn("A", "other A", "OKX");
  assert.deepEqual(pool.missing(["A", "B", "C"]), ["B", "C"]);
  await pool.refresh(["A", "B", "C"], AbortSignal.timeout(6_000));
  assert.deepEqual(calls.slice(0, 3), ["B", "C", "A"]);
  assert.equal(pool.get("B")?.value, "mexc B");
  assert.equal(pool.get("A")?.via, "MEXC");
  pool.standIn("A", "other A", "OKX");
  assert.equal(pool.get("A")?.value, "mexc A");
  const n = calls.length;
  await pool.refresh(["A", "B", "C"], AbortSignal.timeout(6_000));
  assert.equal(calls.length, n, "fresh entries aren't requested again");
});

test("the store keeps its live state for unchanged candles, and coins the server missed", () => {
  const st = new ScannerStore();
  const now = Date.now();
  const t = Math.floor(now / 300_000) * 300_000;
  const sym = (symbol: string, at: number) => ({ symbol, lastPrice: 10, amount24: 1000, volume24: 1, at, k: { t: [t - 600_000, t - 300_000, t], o: [10, 10, 10], c: [10, 10, 10], a: [5, 5, 5] } });
  const pay = (generatedAt: number, failed: number, ...symbols: BootstrapPayload["symbols"]): BootstrapPayload => ({ generatedAt, interval: "Min5", symbols, failed });
  st.applyBootstrap(pay(now - 2, 0, sym("A_USDT", now), sym("B_USDT", now)));
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 11, amount24: 1100 }]);
  st.applyBootstrap(pay(now - 1, 1, sym("A_USDT", now)));
  const rows = () => Object.fromEntries((st.setError(null), st.getSnapshot().rows).map((r) => [r.symbol, r]));
  assert.equal(rows().A_USDT.tf["15M"].turnover, 115);
  assert.equal(rows().A_USDT.price, 11);
  assert.ok(rows().B_USDT, "kept while the server reports gaps");
  st.applyBootstrap(pay(now + 1000, 0, sym("A_USDT", now)));
  assert.equal(rows().B_USDT, undefined);
});
