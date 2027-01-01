"use client";

import { useEffect } from "react";
import { coinVenue } from "@/lib/coinId";
import { mexcSocket } from "@/lib/mexcSocket";
import type { ScannerStore } from "@/lib/store";
import { loadTf } from "@/lib/tfCandles";

const REFRESH_MS = 120_000;
const AT_ONCE = 4;

/**
 * Data for starred coins the boards don't track: their candles are loaded one coin at a time, then
 * follow the live prices. `symbols` is null while the watchlist isn't showing.
 */
export function useWatchExtras(store: ScannerStore, symbols: readonly string[] | null): void {
  const key = symbols?.join() ?? null;
  useEffect(() => {
    if (key === null) return;
    const list = key ? key.split(",") : [];
    store.keepExtras(new Set(list));
    mexcSocket.setStarred(list);
    if (!list.length) return;
    let off = false;
    let at = 0;
    const run = async () => {
      if (document.visibilityState === "hidden") return;
      at = Date.now();
      const queue = [...list];
      const worker = async () => {
        for (let s = queue.shift(); s !== undefined && !off; s = queue.shift()) {
          try {
            const r = await loadTf(s, "5m");
            if (!off) store.setExtra(s, r.candles, r.source === (coinVenue(s) ?? "MEXC"));
          } catch {
            /* shown without figures until the next round */
          }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
    };
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - at > REFRESH_MS / 4) void run();
    };
    void run();
    const timer = setInterval(() => void run(), REFRESH_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [store, key]);
}
