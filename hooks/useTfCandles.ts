"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { mexcSocket } from "@/lib/mexcSocket";
import { getTf, getTfError, loadTf, peekTf, subscribeTf, tfTtlMs, type TfSeries } from "@/lib/tfCandles";
import { BIAS_TIMEFRAMES, TF_MS, type BiasTimeframe } from "@/lib/timeframes";
import type { Candle } from "@/lib/types";

/** After a failed load: the first wait, doubled each time up to the normal refresh. */
const RETRY_MS = 8_000;

/** The drawer's ContractFeed: applies every live price to an attached series in the same tick as its own buffers. */
interface LiveSource {
  attachSeries: (series: Candle[], intervalMs: number) => () => void;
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
 * this timeframe stays selected. The series is attached to the live feed, which mutates its newest
 * candle on every deal / ticker / kline price (or opens the next one), so the chart repaints it on
 * the next animation frame without waiting for a refresh.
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
    let failures = 0;
    const run = (force: boolean) => {
      loadTf(symbol, tf, { ...optsRef.current, force })
        .then(
          () => {
            failures = 0;
            return ttl;
          },
          (e: unknown) => (e instanceof Error && e.message.startsWith("HTTP ") ? ttl : Math.min(ttl, RETRY_MS * 2 ** failures++)),
        )
        .then((wait) => {
          clearTimeout(timer);
          if (!cancelled) timer = setTimeout(() => run(true), wait);
        });
    };
    const hit = peekTf(symbol, tf);
    if (hit?.fresh) timer = setTimeout(() => run(true), Math.max(1_000, ttl - (Date.now() - hit.series.fetchedAt)));
    else run(false);
    // Back after a dropped connection: the candles missed meanwhile are wanted now.
    const off = mexcSocket.onConnected((again) => {
      if (!again) return;
      clearTimeout(timer);
      run(true);
    });
    return () => {
      cancelled = true;
      off();
      if (timer) clearTimeout(timer);
    };
  }, [symbol, tf, native]);

  // Live ticks: the feed mutates this series in place (re-attached when a refresh replaces it).
  useEffect(() => {
    if (native || !live || !series) return;
    return live.attachSeries(series.candles, TF_MS[tf]);
  }, [native, live, series, tf]);

  return {
    series,
    status: native ? "native" : series ? "ready" : error ? "error" : "loading",
    error,
  };
}

/** Whether candles are still on their way for the first time: the selected timeframe's, or with `all` every one's. */
export function useTfPending(symbol: string, selected: string, all: boolean): boolean {
  return useSyncExternalStore(
    subscribeTf,
    () => BIAS_TIMEFRAMES.some((tf) => tf !== "1m" && (all || tf === selected) && !getTf(symbol, tf) && !getTfError(symbol, tf)),
    () => false,
  );
}
