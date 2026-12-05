"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { getTf, getTfError, loadTf, patchLiveCandle, peekTf, subscribeTf, tfTtlMs, type TfSeries } from "@/lib/tfCandles";
import { TF_MS, type BiasTimeframe } from "@/lib/timeframes";
import type { LiveView } from "@/lib/contractFeed";

interface LiveSource {
  onTick: (fn: () => void) => () => void;
  live: () => LiveView;
}

export interface TfCandlesState {
  /** null for "1m" (the drawer's own Min1 buffer is used) and before the first load. */
  series: TfSeries | null;
  status: "native" | "loading" | "ready" | "error";
  error: string | null;
}

/**
 * Candles for the drawer's bias timeframe, from the shared (symbol, tf) cache. A cached series
 * renders immediately; a stale or missing one is (re)loaded once, then refreshed on its TTL while
 * this timeframe stays selected. Every live tick patches the newest candle in place, so the chart
 * repaints it on the next frame without waiting for a refresh.
 */
export function useTfCandles(
  symbol: string,
  tf: BiasTimeframe,
  live: LiveSource | null,
  opts: { contractSize: number | null; priceHint: number | null },
): TfCandlesState {
  const native = tf === "1m";
  const series = useSyncExternalStore(
    subscribeTf,
    () => (native ? null : getTf(symbol, tf)),
    () => null,
  );
  const error = useSyncExternalStore(
    subscribeTf,
    () => (native ? null : getTfError(symbol, tf)),
    () => null,
  );
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  });

  // Load (or refresh) on selection, then on every TTL expiry while selected.
  useEffect(() => {
    if (native) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ttl = tfTtlMs(tf);
    const run = (force: boolean) => {
      loadTf(symbol, tf, { ...optsRef.current, force })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) timer = setTimeout(() => run(true), ttl);
        });
    };
    const hit = peekTf(symbol, tf);
    if (hit?.fresh) timer = setTimeout(() => run(true), Math.max(1_000, ttl - (Date.now() - hit.series.fetchedAt)));
    else run(false);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [symbol, tf, native]);

  // Live ticks: newest candle close/high/low (or the next candle) from the feed's Min1 buffer.
  useEffect(() => {
    if (native || !live) return;
    const interval = TF_MS[tf];
    const apply = () => {
      const s = getTf(symbol, tf);
      if (!s) return;
      const v = live.live();
      patchLiveCandle(s.candles, interval, v.min1[v.min1.length - 1], v.price);
    };
    apply();
    return live.onTick(apply);
  }, [symbol, tf, native, live]);

  return {
    series,
    status: native ? "native" : series ? "ready" : error ? "error" : "loading",
    error,
  };
}
