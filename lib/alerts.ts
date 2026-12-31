/** Ranks 1..ALERT_ZONE are the alert zone. */
export const ALERT_ZONE = 10;
/** Ranks 1..HYSTERESIS_ZONE stay in the known set (the re-arm band). */
export const HYSTERESIS_ZONE = 15;
/** A contract without data for less than this is the same entry when it comes back. */
export const GONE_HOLD_MS = 5 * 60_000;

/** Silent seeding: replace the registry with the current Ranks 1–15. */
export function seedKnownTop15(known: Set<string>, ranked: readonly string[]): void {
  known.clear();
  for (let i = 0; i < Math.min(HYSTERESIS_ZONE, ranked.length); i++) known.add(ranked[i]);
}

/**
 * Live evaluation + hysteresis eviction for one board.
 *
 * 1. Every symbol in Ranks 1–10 that is NOT in `known` is a fresh entry. A move
 *    up from Ranks 11–15 is already known, so it does not count.
 * 2. Then all current Ranks 1–15 are added to `known`. A symbol is removed only
 *    once its rank is above 15 or it is filtered out of the ranking. This stops
 *    a contract bouncing between Rank 9 and Rank 13 from re-triggering.
 *
 * Symbols in `hold` are hidden only by a filter they sit right at the edge of. They stay known, so
 * flickering in and out of the ranking doesn't re-trigger them.
 *
 * Mutates `known` in place and returns the fresh entries in rank order.
 */
export function evaluateTop10Entries(known: Set<string>, ranked: readonly string[], hold?: ReadonlySet<string>): string[] {
  const entered: string[] = [];
  for (let i = 0; i < Math.min(ALERT_ZONE, ranked.length); i++) {
    if (!known.has(ranked[i])) entered.push(ranked[i]);
  }
  const top15 = new Set(ranked.slice(0, HYSTERESIS_ZONE));
  for (const s of known) if (!top15.has(s) && !hold?.has(s)) known.delete(s);
  for (const s of top15) known.add(s);
  return entered;
}

export interface AlertTick {
  gainers: readonly string[];
  losers: readonly string[];
  /** Symbols to keep known while filtered out (see evaluateTop10Entries). */
  hold?: ReadonlySet<string>;
  /** Timeframe + volume filters. A change reseeds both registries silently. */
  contextKey: string;
  /** The boards have data: empty ones are really empty. */
  loaded: boolean;
  /** Every contract with data now, filtered out or not. One that drops out for a few minutes stays known. */
  tracked?: ReadonlySet<string>;
  /** Contracts whose data came late: where they rank isn't news. */
  late?: ReadonlySet<string>;
  now?: number;
  /** Live socket CONNECTED. */
  live: boolean;
  /** Inspection drawer open: registries keep updating, but nothing is audible. */
  muted: boolean;
}

export interface AlertDecision {
  /** Fresh Top 10 entries per board (they get the NEW badge). */
  gainers: string[];
  losers: string[];
  /** True only when there are fresh entries, the feed is live, and alerts are not muted. */
  audible: boolean;
  reseeded: boolean;
}

/**
 * Framework-free Top 10 / Top 15 alert engine behind useLeaderboardAlerts.
 *
 * Muting (drawer open) only suppresses sound. `gainersKnownTop15` / `losersKnownTop15` still
 * update on every tick, so a contract that entered the Top 10 while the drawer was open is
 * already known when it closes and never fires a late chime.
 */
export class LeaderboardAlertEngine {
  readonly gainersKnownTop15 = new Set<string>();
  readonly losersKnownTop15 = new Set<string>();
  private contextKey: string | null = null;
  /** Known contracts without data, and since when. */
  private gone = new Map<string, number>();

  /** Silently replaces both registries with the current Ranks 1–15 (no entries, no sound). */
  reseed(gainers: readonly string[], losers: readonly string[]): void {
    seedKnownTop15(this.gainersKnownTop15, gainers);
    seedKnownTop15(this.losersKnownTop15, losers);
  }

  tick(t: AlertTick): AlertDecision {
    if (!t.loaded) return { gainers: [], losers: [], audible: false, reseeded: false };
    if (this.contextKey !== t.contextKey) {
      this.contextKey = t.contextKey;
      seedKnownTop15(this.gainersKnownTop15, t.gainers);
      seedKnownTop15(this.losersKnownTop15, t.losers);
      return { gainers: [], losers: [], audible: false, reseeded: true };
    }
    const hold = this.holdGone(t);
    if (t.late?.size) {
      for (const s of t.gainers.slice(0, HYSTERESIS_ZONE)) if (t.late.has(s)) this.gainersKnownTop15.add(s);
      for (const s of t.losers.slice(0, HYSTERESIS_ZONE)) if (t.late.has(s)) this.losersKnownTop15.add(s);
    }
    const g = evaluateTop10Entries(this.gainersKnownTop15, t.gainers, hold);
    const l = evaluateTop10Entries(this.losersKnownTop15, t.losers, hold);
    if (!t.live) return { gainers: [], losers: [], audible: false, reseeded: false };
    const fresh = g.length > 0 || l.length > 0;
    return { gainers: g, losers: l, audible: fresh && !t.muted, reseeded: false };
  }

  /** `t.hold` plus known contracts that dropped out of the data (24h rank 151, a failed request) moments ago. */
  private holdGone(t: AlertTick): ReadonlySet<string> | undefined {
    if (!t.tracked) return t.hold;
    const now = t.now ?? Date.now();
    const hold = new Set(t.hold);
    for (const s of [...this.gainersKnownTop15, ...this.losersKnownTop15]) {
      if (t.tracked.has(s)) {
        this.gone.delete(s);
        continue;
      }
      const since = this.gone.get(s) ?? now;
      this.gone.set(s, since);
      if (now - since < GONE_HOLD_MS) hold.add(s);
      else this.gone.delete(s);
    }
    return hold;
  }
}
