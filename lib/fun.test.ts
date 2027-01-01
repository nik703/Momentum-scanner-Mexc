import assert from "node:assert/strict";
import { test } from "node:test";
import { BigMoves } from "./bigMoves.ts";
import { marketMood } from "./mood.ts";
import { easterSunday, seasonOn } from "./season.ts";
import type { ScannerRow } from "./types.ts";

test("seasons start and end on the agreed days", () => {
  const on = (s: string) => seasonOn(new Date(`${s}T12:00:00`));
  assert.equal(new Date(easterSunday(2027)).toISOString().slice(0, 10), "2027-03-28");
  assert.equal(new Date(easterSunday(2038)).toISOString().slice(0, 10), "2038-04-25");
  for (const d of ["2026-12-01", "2026-12-31", "2027-01-01", "2027-01-07"]) assert.equal(on(d), "winter", d);
  for (const d of ["2027-03-21", "2027-03-28", "2027-04-04"]) assert.equal(on(d), "easter", d);
  for (const d of ["2027-10-24", "2027-10-31", "2027-11-07"]) assert.equal(on(d), "halloween", d);
  for (const d of ["2026-11-30", "2027-01-08", "2027-03-20", "2027-04-05", "2027-10-23", "2027-11-08"]) assert.equal(on(d), null, d);
});

test("market mood follows the typical coin", () => {
  const rows = (moves: Array<number | null>) => moves.map((move, i) => ({ symbol: `C${i}_USDT`, tf: { "15M": { move } } }) as unknown as ScannerRow);
  const half = (x: number) => Array.from({ length: 40 }, (_, i) => (i % 2 ? x : -x));
  assert.equal(marketMood(rows(half(0.05)), "15M"), "asleep");
  assert.equal(marketMood(rows([...half(0.17), 25]), "15M"), "calm");
  assert.equal(marketMood(rows(half(0.3)), "15M"), "heating");
  assert.equal(marketMood(rows(half(1)), "15M"), "fire");
  assert.equal(marketMood(rows(Array(40).fill(-1)), "15M"), "bleeding");
  assert.equal(marketMood(rows(Array(40).fill(-0.05)), "15M"), "asleep");
  assert.equal(marketMood(rows([1, null]), "15M"), null);
});

test("a big move counts once, when the coin passes it", () => {
  const b = new BigMoves();
  const at = (move: number, now: number, w = "15M") => b.update(w, [{ symbol: "A", move }, { symbol: "B", move: 12 }], now);
  assert.deepEqual(at(9, 0), []);
  assert.deepEqual(at(10.2, 1), ["A"]); // B was there already
  assert.deepEqual(at(9, 2), []);
  assert.deepEqual(at(10.5, 3), []);
  assert.deepEqual(at(7, 4), []);
  assert.deepEqual(at(11, 5), []); // too soon
  assert.deepEqual(at(7, 6), []);
  assert.deepEqual(at(11, 16 * 60_000), ["A"]);
  assert.deepEqual(at(11, 17 * 60_000, "1H"), []); // another window starts over
});
