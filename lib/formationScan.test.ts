import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPattern, insideFormation, parseFormations, scanFormations, type FormationLevels } from "./formationScan.ts";
import { railAt } from "./formations.ts";
import { ScannerStore } from "./store.ts";
import type { Candle } from "./types.ts";

const M15 = 15 * 60_000;
const NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
/** Symmetrical triangle around 100: swings of ±(6 → ~1) every 8 bars. The last candle has just closed. */
const triangle = (n = 50): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const mid = (x: number) => 100 + (6 - x * 0.09) * Math.sin((x / 8) * Math.PI * 2);
    const o = mid(i - 0.5);
    const c = mid(i + 0.5);
    return { t: NOW - (n - i) * M15, o, c, h: Math.max(o, c, mid(i)) + 0.05, l: Math.min(o, c, mid(i)) - 0.05, v: 1, a: 100 };
  });
const at = (c: Candle[], price: number) => detectPattern(c, M15, NOW, price);

test("a pattern is intact until a close or the live price is outside; wicks don't count", () => {
  const c = triangle();
  const f = at(c, 100);
  assert.ok(f, "pattern found");
  assert.equal(f.brokeOut, null);
  const top = railAt(f.upper, f.lastIndex);
  assert.equal(at(c, top + f.tol * 3)?.brokeOut, "UP");
  assert.equal(at(c, railAt(f.lower, f.lastIndex) - f.tol * 3)?.brokeOut, "DOWN");

  const wick = c.map((x, i) => (i === c.length - 1 ? { ...x, h: top + 1 } : x));
  assert.equal(at(wick, 100)?.brokeOut, null);
  const close = c.map((x, i) => (i === c.length - 1 ? { ...x, c: top + 1, h: top + 1 } : x));
  assert.equal(at(close, 100)?.brokeOut, "UP", "stays broken after price returns");
});

test("the scan lists only intact patterns, and its rails match the detector's", () => {
  const c = triangle();
  const k = (cs: Candle[]) => cs.map((x) => ({ timestamp: x.t, open: x.o, high: x.h, low: x.l, close: x.c, vol: x.v, amount: x.a }));
  const f = detectPattern(c, M15, NOW)!;
  const s = scanFormations(k(c), NOW)["15M"];
  assert.equal(s?.p, f.pattern);
  assert.ok(insideFormation(s!, "15M", 100, NOW, true));
  assert.ok(!insideFormation(s!, "15M", 120, NOW, true));
  const out = c.map((x, i) => (i === c.length - 1 ? { ...x, c: 110, h: 110 } : x));
  assert.equal(scanFormations(k(out), NOW)["15M"], undefined);
});

const flat: FormationLevels = { p: "HORIZONTAL RANGE", t: NOW - 50 * M15, u: { m: 0, b: 110 }, l: { m: 0, b: 90 }, tol: 1 };
test("a coin that left must come fully back inside", () => {
  assert.ok(insideFormation(flat, "15M", 110.5, NOW, true));
  assert.ok(!insideFormation(flat, "15M", 110.5, NOW, false));
  assert.ok(insideFormation(flat, "15M", 109.9, NOW, false));
});

test("parseFormations drops malformed entries", () => {
  const p = parseFormations({ generatedAt: 1, scanned: 2, symbols: { A_USDT: { "15M": flat, "1H": { ...flat, p: "X" }, "30M": { ...flat, u: { m: "1", b: null } } }, B_USDT: 3 } });
  assert.deepEqual(Object.keys(p!.symbols.A_USDT), ["15M"]);
  assert.equal(p!.symbols.B_USDT, undefined);
  for (const bad of [null, [], {}, { symbols: {} }]) assert.equal(parseFormations(bad), null);
});

test("live prices drop and restore a coin's formation in the store", () => {
  const st = new ScannerStore();
  const t0 = Math.floor(Date.now() / 300_000) * 300_000;
  st.applyBootstrap({ generatedAt: Date.now(), interval: "Min5", failed: 0, symbols: [{ symbol: "A_USDT", lastPrice: 100, amount24: 1, volume24: 1, k: { t: [t0], o: [100], c: [100], a: [1] } }] });
  st.applyFormations({ generatedAt: 1, source: "MEXC", scanned: 1, symbols: { A_USDT: { "15M": flat } } });
  const seen = (price: number) => {
    st.applyTickers([{ symbol: "A_USDT", lastPrice: price }]);
    st.setError(null); // flushes
    return st.getSnapshot().rows[0].tf["15M"];
  };
  assert.equal(seen(100).formation, "HORIZONTAL RANGE");
  assert.deepEqual([seen(112).formation, seen(112).formationLeft], [undefined, true]);
  assert.equal(seen(110.5).formation, undefined);
  assert.equal(seen(105).formation, "HORIZONTAL RANGE");
});
