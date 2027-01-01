import type { ScannerRow, Timeframe } from "./types.ts";

export type Mood = "asleep" | "calm" | "heating" | "fire" | "bleeding";

export const MOOD_LABEL: Record<Mood, string> = { asleep: "ASLEEP", calm: "CALM", heating: "HEATING UP", fire: "ON FIRE", bleeding: "BLEEDING" };

/**
 * Median |move| % that starts "calm", "heating" and "fire". Measured on 36 coins over three weeks:
 * about the lowest quarter, the top quarter and the top tenth of the time.
 */
const LEVELS: Record<Timeframe, readonly [number, number, number]> = {
  "15M": [0.11, 0.25, 0.36],
  "30M": [0.16, 0.35, 0.5],
  "1H": [0.23, 0.5, 0.76],
};
/** Share of coins falling, in a market that is moving, for "bleeding". */
const BLEEDING_SHARE = 0.7;
const MIN_COINS = 20;

/** How the whole list is moving, from the typical coin rather than the biggest movers. */
export function marketMood(rows: readonly ScannerRow[], tf: Timeframe): Mood | null {
  const moves: number[] = [];
  for (const r of rows) {
    const m = r.tf[tf].move;
    if (m !== null) moves.push(m);
  }
  if (moves.length < MIN_COINS) return null;
  const typical = moves.map(Math.abs).sort((a, b) => a - b)[Math.floor(moves.length / 2)];
  const [calm, heating, fire] = LEVELS[tf];
  if (typical >= heating && moves.filter((m) => m < 0).length / moves.length >= BLEEDING_SHARE) return "bleeding";
  return typical >= fire ? "fire" : typical >= heating ? "heating" : typical >= calm ? "calm" : "asleep";
}
