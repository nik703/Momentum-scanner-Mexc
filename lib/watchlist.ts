import { safeJsonParse } from "./sanitize.ts";
import { isCoinId } from "./coinId.ts";

/** Starred coins, kept in this browser. */
export const WATCH_KEY = "mexc_watchlist";
export const MAX_WATCH = 30;

const NONE: readonly string[] = [];
let memo: { raw: string; list: readonly string[] } | null = null;

/** Saved text is untrusted: anything that isn't a coin is left out. The same text gives the same array. */
export function parseWatchlist(raw: string | null): readonly string[] {
  if (raw === null || raw.length > 4_000) return NONE;
  if (memo?.raw !== raw) {
    const v = safeJsonParse(raw);
    memo = { raw, list: Array.isArray(v) ? [...new Set(v.filter(isCoinId))].slice(0, MAX_WATCH) : NONE };
  }
  return memo.list;
}

/** Adds or removes a coin. A full list stays as it is. */
export function toggleWatched(list: readonly string[], symbol: string): readonly string[] {
  if (list.includes(symbol)) return list.filter((s) => s !== symbol);
  return list.length >= MAX_WATCH ? list : [...list, symbol];
}
