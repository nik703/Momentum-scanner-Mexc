"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { mexcSocket } from "@/lib/mexcSocket";
import { SearchPrices, type LivePrice } from "@/lib/searchPrices";

/** Typing changes the list with every letter; trades are only asked for once it settles. */
const SETTLE_MS = 200;
const NONE: ReadonlyMap<string, LivePrice> = new Map();

const prices = new SearchPrices();
let listening = false;
const idle = () => () => {};

/** Live prices of the coins in the search list, while it is in use. */
export function useSearchPrices(active: boolean, symbols: readonly string[]): ReadonlyMap<string, LivePrice> {
  const key = active ? symbols.join() : "";
  useEffect(() => {
    // From the start: on the leaderboards the tickers arrive anyway, so the first letter has prices.
    if (!listening) mexcSocket.addListener((m) => prices.onMessage(m));
    listening = true;
  }, []);
  useEffect(() => {
    if (!active) return;
    mexcSocket.setSearch([]);
    return () => mexcSocket.setSearch(null);
  }, [active]);
  useEffect(() => {
    if (!key) return;
    const t = setTimeout(() => mexcSocket.setSearch(key.split(",")), SETTLE_MS);
    return () => clearTimeout(t);
  }, [key]);
  const snapshot = useCallback(() => prices.snapshot(key), [key]);
  return useSyncExternalStore(active ? prices.subscribe : idle, snapshot, () => NONE);
}
