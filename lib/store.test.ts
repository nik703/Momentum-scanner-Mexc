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

/** Runs with a clock the test sets, and stops the stores it made. */
const withClock = (fn: (clock: { now: number }, make: () => ScannerStore) => void) => {
  const made: ScannerStore[] = [];
  const real = Date.now;
  const clock = { now };
  Date.now = () => clock.now;
  try {
    fn(clock, () => (made.push(new ScannerStore()), made[made.length - 1]));
  } finally {
    for (const st of made) st.stop();
    Date.now = real;
  }
};
const candles = (last: number, o: number[], a = 1_000) => ({ t: o.map((_, i) => last - (o.length - 1 - i) * 300_000), o, c: o, a: o.map(() => a) });

test("after a long pause the old boards stay, marked with their time, until the next sync", () =>
  withClock((clock, make) => {
    const st = make();
    let asked = 0;
    st.onGap(() => asked++);
    st.applyBootstrap({ ...pay(now, "MEXC"), symbols: [{ ...sym("A_USDT", 90, now), k: candles(t, [100, 100, 100, 100]) }] });
    st.pause();
    assert.equal(st.getSnapshot().rows[0].tf["15M"].move, -10);
    clock.now = now + 20 * 60_000;
    st.resume();
    st.applyTickers([{ symbol: "A_USDT", lastPrice: 90.1, amount24: 900 }]); // ticks before the sync
    const r = rows(st).A_USDT;
    assert.equal(r.tf["15M"].move, -10, "not measured against invented candles");
    assert.equal(st.getSnapshot().staleSince, now);
    assert.equal(st.exportBoards(), null);
    assert.equal(asked, 1);
    const at = clock.now;
    st.applyBootstrap({ ...pay(at, "MEXC"), symbols: [{ ...sym("A_USDT", 80, at), k: candles(Math.floor(at / 300_000) * 300_000, [100, 100, 100, 100]) }] });
    assert.equal(rows(st).A_USDT.tf["15M"].move, -20);
    assert.equal(st.getSnapshot().staleSince, null);
  }));

test("a fall of the 24h figure while the boards were paused isn't counted as turnover", () =>
  withClock((clock, make) => {
    clock.now = t + 60_000; // the minute that passes stays within the candle
    const st = make();
    st.applyBootstrap(pay(clock.now, "MEXC", { ...sym("A_USDT", 10, clock.now), amount24: 5_000_000 }));
    st.applyTickers([{ symbol: "A_USDT", lastPrice: 10, amount24: 5_000_000 }]);
    st.pause();
    clock.now += 60_000;
    st.applyBootstrap(pay(clock.now, "MEXC", { ...sym("A_USDT", 10, clock.now), amount24: 4_800_000 }));
    st.resume();
    assert.equal(rows(st).A_USDT.tf["15M"].turnover, 15);
    assert.equal(rows(st).A_USDT.amount24, 4_800_000);
  }));

test("a device clock that is far off doesn't empty the boards", () =>
  withClock((clock, make) => {
    for (const off of [20 * 60_000, -20 * 60_000]) {
      clock.now = now + off;
      const st = make();
      st.applyBootstrap({ ...pay(now, "MEXC"), symbols: [{ ...sym("A_USDT", 90, now), k: candles(t, [100, 100, 100, 100]) }] });
      assert.equal(rows(st).A_USDT.tf["15M"].move, -10);
      assert.equal(st.getSnapshot().staleSince, null);
      }
  }));

test("contracts that arrive after a sync with gaps are marked as late", () => {
  const st = new ScannerStore();
  st.applyBootstrap({ ...pay(now, "MEXC", sym("A_USDT", 10, now)), failed: 1 });
  assert.equal(st.getSnapshot().late.size, 0);
  st.applyBootstrap(pay(now + 1, "MEXC", sym("A_USDT", 10, now), sym("B_USDT", 10, now)));
  assert.deepEqual([...st.getSnapshot().late], ["B_USDT"]);
  st.applyBootstrap(pay(now + 2, "MEXC", sym("A_USDT", 10, now), sym("B_USDT", 10, now), sym("C_USDT", 10, now)));
  assert.equal(st.getSnapshot().late.size, 0);
});

test("data saver: every sync brings its own prices, also for other exchanges' coins", () => {
  const st = new ScannerStore();
  st.setSaver(true);
  const list = (generatedAt: number, price: number, at: number) => st.applyListings({ generatedAt, pending: 0, down: [], symbols: [sym("XMR_USDT.OKX", price, at)] });
  st.applyBootstrap(pay(now, "MEXC", sym("A_USDT", 10, now)));
  st.applyTickers([{ symbol: "A_USDT", lastPrice: 11 }]); // the last live one, from before it was switched on
  list(now, 5, now);
  assert.equal(rows(st).A_USDT.price, 11);
  st.applyBootstrap(pay(now + 1, "MEXC", sym("A_USDT", 12, now + 1)));
  list(now + 1, 6, now); // new price, same candles
  assert.equal(rows(st).A_USDT.price, 12);
  assert.equal(rows(st)["XMR_USDT.OKX"].price, 6);
  list(now + 2, 7, now + 2);
  assert.equal(rows(st)["XMR_USDT.OKX"].price, 7);
});
