import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateTop10Entries, GONE_HOLD_MS, LeaderboardAlertEngine, seedKnownTop15, type AlertTick } from "./alerts.ts";

const list = (n: number) => Array.from({ length: n }, (_, i) => `S${i + 1}`); // S1 = rank 1
const moveTo = (arr: string[], sym: string, rank: number) => {
  const rest = arr.filter((s) => s !== sym);
  rest.splice(rank - 1, 0, sym);
  return rest;
};

test("seeding takes ranks 1-15 silently", () => {
  const known = new Set<string>();
  seedKnownTop15(known, list(30));
  assert.equal(known.size, 15);
  assert.ok(known.has("S15") && !known.has("S16"));
});

test("entry into top 10 from outside top 15 fires once", () => {
  const known = new Set<string>();
  const base = list(30);
  seedKnownTop15(known, base);
  const jumped = moveTo(base, "S20", 3);
  assert.deepEqual(evaluateTop10Entries(known, jumped), ["S20"]);
  assert.deepEqual(evaluateTop10Entries(known, jumped), []);
});

test("move from ranks 11-15 into top 10 is silent", () => {
  const known = new Set<string>();
  const base = list(30);
  seedKnownTop15(known, base);
  assert.deepEqual(evaluateTop10Entries(known, moveTo(base, "S13", 2)), []);
});

test("oscillating between rank 9 and 13 never re-fires", () => {
  const known = new Set<string>();
  const base = list(30);
  seedKnownTop15(known, base);
  let cur = moveTo(base, "S25", 9);
  assert.deepEqual(evaluateTop10Entries(known, cur), ["S25"]);
  for (let i = 0; i < 5; i++) {
    cur = moveTo(cur, "S25", 13);
    assert.deepEqual(evaluateTop10Entries(known, cur), []);
    cur = moveTo(cur, "S25", 9);
    assert.deepEqual(evaluateTop10Entries(known, cur), []);
  }
});

test("evicted only when rank > 15 or filtered out, then re-arms", () => {
  const known = new Set<string>();
  const base = list(30);
  seedKnownTop15(known, base);
  // S1 drops to rank 16 -> evicted
  evaluateTop10Entries(known, moveTo(base, "S1", 16));
  assert.equal(known.has("S1"), false);
  assert.deepEqual(evaluateTop10Entries(known, base), ["S1"]);
  // S2 filtered out entirely -> evicted -> re-fires on return
  evaluateTop10Entries(known, base.filter((s) => s !== "S2"));
  assert.equal(known.has("S2"), false);
  assert.deepEqual(evaluateTop10Entries(known, base), ["S2"]);
});

test("a held symbol flickering through a filter alerts once; a released one re-arms", () => {
  const known = new Set(["A"]);
  assert.deepEqual(evaluateTop10Entries(known, ["A", "B"]), ["B"]);
  assert.deepEqual(evaluateTop10Entries(known, ["A"], new Set(["B"])), []);
  assert.deepEqual(evaluateTop10Entries(known, ["A", "B"]), []);
  evaluateTop10Entries(known, ["A"], new Set());
  assert.deepEqual(evaluateTop10Entries(known, ["A", "B"]), ["B"]);
});

const tick = (o: Partial<AlertTick>): AlertTick => ({ gainers: [], losers: [], contextKey: "c", loaded: true, live: true, muted: false, ...o });

test("the first coin on two empty boards alerts; boards without data yet don't count as empty", () => {
  const e = new LeaderboardAlertEngine();
  assert.equal(e.tick(tick({ loaded: false })).reseeded, false);
  assert.equal(e.tick(tick({})).reseeded, true);
  assert.deepEqual(e.tick(tick({ gainers: ["A"] })), { gainers: ["A"], losers: [], audible: true, reseeded: false });
});

test("a coin that drops out of the data for a few minutes isn't a new entry when it returns", () => {
  const e = new LeaderboardAlertEngine();
  const both = new Set(["A", "B"]);
  e.tick(tick({ gainers: ["A", "B"], tracked: both, now: 0 }));
  for (const now of [1_000, GONE_HOLD_MS / 2]) e.tick(tick({ gainers: ["A"], tracked: new Set(["A"]), now }));
  assert.equal(e.tick(tick({ gainers: ["A", "B"], tracked: both, now: GONE_HOLD_MS / 2 + 1 })).audible, false);
  for (const now of [GONE_HOLD_MS, 2 * GONE_HOLD_MS]) e.tick(tick({ gainers: ["A"], tracked: new Set(["A"]), now }));
  assert.deepEqual(e.tick(tick({ gainers: ["A", "B"], tracked: both, now: 2 * GONE_HOLD_MS + 1 })).gainers, ["B"]);
  // Filtered out while still tracked: a real exit.
  e.tick(tick({ gainers: ["A"], tracked: both, now: 3 * GONE_HOLD_MS }));
  assert.deepEqual(e.tick(tick({ gainers: ["A", "B"], tracked: both, now: 3 * GONE_HOLD_MS + 1 })).gainers, ["B"]);
});

test("contracts whose data came late are ranked silently", () => {
  const e = new LeaderboardAlertEngine();
  e.tick(tick({ gainers: ["A"] }));
  assert.deepEqual(e.tick(tick({ gainers: ["L", "N", "A"], late: new Set(["L"]) })).gainers, ["N"]);
  assert.deepEqual(e.tick(tick({ gainers: ["L", "N", "A"] })).gainers, []);
});
