import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSaved, RESUME_MAX_AGE_MS } from "./resume.ts";
import { ScannerStore } from "./store.ts";

const now = Date.UTC(2026, 11, 24);
const m = { move: 1, turnover: 10, volChange: null };
const row = { symbol: "BTC_USDT", price: 100, amount24: 5, tickDir: 1, tickSeq: 9, tf: { "15M": m, "30M": m, "1H": m } };
const raw = (at: number, rows: unknown[]) => JSON.stringify({ at, rows });

test("parseSaved keeps valid recent rows and drops the rest", () => {
  const s = parseSaved(raw(now - 1000, [row, { ...row, price: "x" }, { ...row, tf: {} }, null]), now);
  assert.equal(s?.rows.length, 1);
  assert.equal(s?.rows[0].tickSeq, 0);
  assert.equal(parseSaved(raw(now - RESUME_MAX_AGE_MS - 1, [row]), now), null);
  assert.equal(parseSaved(raw(now + 1000, [row]), now), null);
  for (const bad of [null, "", "{", "null", "[]", raw(now, [])]) assert.equal(parseSaved(bad, now), null);
});

const t0 = Math.floor(Date.now() / 300_000) * 300_000;
const payload = {
  generatedAt: Date.now(),
  interval: "Min5" as const,
  failed: 0,
  symbols: [{ symbol: "ETH_USDT", lastPrice: 2, amount24: 1, volume24: 1, k: { t: [t0], o: [1], c: [2], a: [1] } }],
};

test("restored boards stay through status changes, are never re-saved, and yield to live data", () => {
  const st = new ScannerStore();
  st.restore({ at: 5, rows: parseSaved(raw(now, [row]), now)!.rows });
  st.setError("offline"); // flushes
  assert.equal(st.getSnapshot().rows[0].symbol, "BTC_USDT");
  assert.equal(st.getSnapshot().staleSince, 5);
  assert.equal(st.exportBoards(), null);
  st.applyBootstrap(payload);
  const s = st.getSnapshot();
  assert.deepEqual([s.rows[0].symbol, s.staleSince, s.resumed], ["ETH_USDT", null, true]);
  assert.equal(st.exportBoards()?.rows.length, 1);
});

test("first load is published even in focus mode; later syncs are not", () => {
  const st = new ScannerStore();
  st.pause();
  st.applyBootstrap(payload);
  const first = st.getSnapshot();
  assert.equal(first.rows.length, 1);
  st.applyBootstrap({ ...payload, generatedAt: payload.generatedAt + 1 });
  assert.equal(st.getSnapshot(), first);
});
