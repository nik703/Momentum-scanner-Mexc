"use client";

import { useEffect, useRef, useState } from "react";
import type { ContractFeed } from "@/lib/contractFeed";
import { detectPattern } from "@/lib/formationScan";
import { outsideRails, type Breakout, type FormationPattern } from "@/lib/formations";
import { getTf, loadTf, peekTf, subscribeTf } from "@/lib/tfCandles";
import { BIAS_TIMEFRAMES, TF_MS, type BiasTimeframe, type ChartTf } from "@/lib/timeframes";
import type { Candle } from "@/lib/types";

const CHECK_MS = 1_000;
/** How long background candles are kept before a refetch. Live prices keep them current in between. */
const REFRESH_MS = 180_000;
/** Background requests at once, so opening a coin isn't a burst. */
const PARALLEL = 2;

/** `brokeOut`: the side price left through, null while it is still inside. */
export type FormationMap = Partial<Record<ChartTf, { pattern: FormationPattern; brokeOut: Breakout | null }>>;
const NONE: FormationMap = {};

/**
 * Timeframes of the open coin with a chart formation, and whether price has broken out of it. The selected timeframe's candles are
 * already loaded by the chart (1m by the live feed); the others are fetched in the background into
 * the same cache, so switching to them is instant too. All follow live prices.
 */
export function useFormationHighlights(
  symbol: string,
  selected: ChartTf,
  enabled: boolean,
  live: ContractFeed | null,
  min1: readonly Candle[],
  opts: { contractSize: number | null; priceHint: number | null },
): FormationMap {
  const [found, setFound] = useState<FormationMap>(NONE);
  const latest = useRef({ min1, opts });
  useEffect(() => {
    latest.current = { min1, opts };
  });

  // Load the timeframes the chart isn't showing, and keep them live.
  useEffect(() => {
    if (!enabled || !live) return;
    // Not the selected one: useTfCandles attaches it, and attaching twice would double its volume.
    const others = BIAS_TIMEFRAMES.filter((tf) => tf !== "1m" && tf !== selected);
    let stopped = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attached = new Map<BiasTimeframe, { series: unknown; off: () => void }>();
    const attach = () => {
      for (const tf of others) {
        const s = getTf(symbol, tf);
        const cur = attached.get(tf);
        if (!s || cur?.series === s) continue;
        cur?.off();
        attached.set(tf, { series: s, off: live.attachSeries(s.candles, TF_MS[tf]) });
      }
    };
    const refresh = async () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      const now = Date.now();
      const queue =
        document.visibilityState === "hidden" ? [] : others.filter((tf) => now - (peekTf(symbol, tf)?.series.fetchedAt ?? 0) >= REFRESH_MS);
      const worker = async () => {
        for (let tf = queue.shift(); tf && !stopped; tf = queue.shift()) {
          await loadTf(symbol, tf, { ...latest.current.opts, force: true }).catch(() => undefined);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      busy = false;
      if (!stopped) timer = setTimeout(refresh, 30_000);
    };
    attach();
    const off = subscribeTf(attach);
    void refresh();
    // Nothing is loaded in a hidden tab: catch up as soon as it is looked at.
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(timer);
      off();
      for (const a of attached.values()) a.off();
    };
  }, [symbol, selected, enabled, live]);

  // Re-check every second. State changes only when a timeframe's formation appears, breaks out or goes.
  useEffect(() => {
    if (!enabled || !live) return;
    let prev: FormationMap = NONE;
    const seen = new Set<ChartTf>();
    const check = () => {
      const price = live.live().price ?? undefined;
      const now = live.serverNow();
      const next: FormationMap = {};
      for (const tf of BIAS_TIMEFRAMES) {
        const candles = tf === "1m" ? latest.current.min1 : getTf(symbol, tf)?.candles;
        if (!candles?.length) continue;
        const f = detectPattern(candles, TF_MS[tf], now, price);
        const was = prev[tf];
        if (f?.brokeOut) next[tf] = { pattern: f.pattern, brokeOut: f.brokeOut };
        else if (f) {
          // Once out, price must come fully back inside: no flicker right on a rail.
          const back = was?.brokeOut === null || !seen.has(tf) || outsideRails(f.upper, f.lower, f.lastIndex, f.current, 0) === null;
          if (back) next[tf] = { pattern: f.pattern, brokeOut: null };
          else if (was) next[tf] = { pattern: f.pattern, brokeOut: was.brokeOut };
        }
        seen.add(tf);
      }
      if (BIAS_TIMEFRAMES.some((tf) => prev[tf]?.pattern !== next[tf]?.pattern || prev[tf]?.brokeOut !== next[tf]?.brokeOut)) setFound(next);
      prev = next;
    };
    const id = setInterval(check, CHECK_MS);
    return () => {
      clearInterval(id);
      setFound(NONE);
    };
  }, [symbol, enabled, live]);

  return found;
}
