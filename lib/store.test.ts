import assert from "node:assert/strict";
import { test } from "node:test";
import { ScannerStore } from "./store.ts";
import type { BootstrapPayload, BootstrapSource, BootstrapSymbol } from "./types.ts";

const now = Date.now();
const t = Math.floor(now / 300_000) * 300_000;
const sym = (symbol: string, price: number, at?: number): BootstrapSymbol => ({
  symbol, lastPrice: price, amount24: 1000, volume24: 1, at,
  k: { t: [t - 600_000, t - 300_000, t], o: [price, price, price], c: [price, price, price], a: [5, 5, 5] },
});
const pay = (generatedAt: number, source: BootstrapSource, ...symbols: BootstrapSymbol[]): BootstrapPayload => ({ generatedAt, interval: "Min5", source, symbols, failed: 0 });
/** Rows by symbol, after a flush. */
const rows = (st: ScannerStore) => {
  st.setError(null);
  return Object.fromEntries(st.getSnapshot().rows.map((r) => [r.symbol, r]));
};

test("while paused, a status change is published and the boards stay frozen", () => {
  const st = new ScannerStore();
  st.applyBootstrap(pay(now, "MEXC", sym("A_USDT", 10)));
  st.setStatus("CONNECTED");
  st.setError(null); // flushes
  st.pause();
  const before = st.getSnapshot();
  let emits = 0;
  st.subscribe(() => emits++);
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 11 }]);
  assert.equal(emits, 0);
  st.setStatus("RECONNECTING");
  st.setStatus("RECONNECTING");
  assert.equal(emits, 1);
  const after = st.getSnapshot();
  assert.equal(after.rows, before.rows);
  assert.deepEqual(after, { ...before, status: "RECONNECTING" });
  st.resume();
  assert.equal(rows(st).A_USDT.price, 11, "ticks received meanwhile show after resume");
  st.stop();
});

test("a venue's candles for another coin with the same ticker are dropped, and never flicker back", () => {
  const st = new ScannerStore();
  st.applyBootstrap(pay(now, "OKX", sym("A_USDT", 10), sym("B_USDT", 10)));
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 10.9, amount24: 50 }, { symbol: "B_USDT", lastPrice: 0.5, amount24: 50 }]);
  assert.deepEqual(Object.keys(rows(st)), ["A_USDT"]);

  st.applyBootstrap(pay(now + 1, "OKX", sym("A_USDT", 10.8), sym("B_USDT", 10)));
  assert.deepEqual(Object.keys(rows(st)), ["A_USDT"], "hidden until checked again");
  st.applyTickers([{ symbol: "B_USDT", lastPrice: 0.5 }]);
  assert.deepEqual(Object.keys(rows(st)), ["A_USDT"]);

  // MEXC is back. Its figures are used even though a venue's unchecked copy is there.
  st.applyBootstrap(pay(now + 2, "OKX", sym("A_USDT", 10.8), sym("B_USDT", 10)));
  st.applyBootstrap(pay(now + 3, "MEXC", sym("A_USDT", 10.9), { ...sym("B_USDT", 0.5), amount24: 70 }));
  assert.deepEqual([rows(st).B_USDT.price, rows(st).B_USDT.amount24], [0.5, 70]);
});

test("a dropped ticker is the only tick: the venue's other symbols still wait for MEXC", () => {
  const st = new ScannerStore();
  st.applyBootstrap(pay(now, "OKX", sym("A_USDT", 10), sym("B_USDT", 10)));
  st.applyTickers([{ symbol: "B_USDT", lastPrice: 0.5 }]);
  assert.deepEqual(rows(st), {});
});

test("another coin's candles never replace a confirmed contract's", () => {
  const st = new ScannerStore();
  st.applyBootstrap(pay(now, "MEXC", sym("A_USDT", 0.5, now)));
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 0.51 }]);
  st.applyBootstrap(pay(now + 1, "OKX", sym("A_USDT", 10)));
  const move = rows(st).A_USDT.tf["15M"].move;
  assert.ok(move !== null && Math.abs(move - 2) < 1e-6, `${move}`);

  // Once MEXC's candles are too old to keep, the symbol goes instead.
  st.applyBootstrap(pay(now + 16 * 60_000, "OKX", sym("A_USDT", 10)));
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 0.51 }]);
  assert.deepEqual(rows(st), {});
});
