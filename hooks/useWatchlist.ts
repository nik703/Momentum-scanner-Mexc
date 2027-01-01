"use client";

import { useCallback } from "react";
import { parseWatchlist, toggleWatched, WATCH_KEY } from "@/lib/watchlist";
import { usePersistentRaw } from "./usePersistentState";

/** Starred coins, oldest first, and the star toggle. Shared by every component and tab. */
export function useWatchlist(): { starred: readonly string[]; toggle: (symbol: string) => void } {
  const [raw, setRaw] = usePersistentRaw(WATCH_KEY);
  const starred = parseWatchlist(raw);
  const toggle = useCallback((symbol: string) => setRaw(JSON.stringify(toggleWatched(starred, symbol))), [starred, setRaw]);
  return { starred, toggle };
}
