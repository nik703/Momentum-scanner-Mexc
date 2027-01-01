/** A rise this big, in %, in the current window gets a gold sweep over its row. */
export const BIG_MOVE_PCT = 10;
/** Not again for the same coin until it has been below this, and this long has passed. */
const REARM_PCT = 8;
const COOLDOWN_MS = 15 * 60_000;

interface Seen {
  armed: boolean;
  at: number;
}

/** Spots coins passing BIG_MOVE_PCT. A coin first seen above it doesn't count: it didn't just get there. */
export class BigMoves {
  private seen = new Map<string, Seen>();
  private window = "";

  update(window: string, rows: Iterable<{ symbol: string; move: number | null }>, now: number): string[] {
    if (window !== this.window) {
      this.window = window;
      this.seen.clear();
    }
    const passed: string[] = [];
    for (const { symbol, move } of rows) {
      if (move === null) continue;
      const s = this.seen.get(symbol);
      if (!s) this.seen.set(symbol, { armed: move < BIG_MOVE_PCT, at: Number.NEGATIVE_INFINITY });
      else if (move < REARM_PCT) s.armed = true;
      else if (move >= BIG_MOVE_PCT && s.armed && now - s.at >= COOLDOWN_MS) {
        s.armed = false;
        s.at = now;
        passed.push(symbol);
      }
    }
    return passed;
  }
}
