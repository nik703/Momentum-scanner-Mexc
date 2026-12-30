"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { playPriceAlert } from "@/lib/audio";
import { parseDealPush } from "@/lib/candles";
import { mexcSocket } from "@/lib/mexcSocket";
import { checkAlerts, getAlerts, getServerAlerts, subscribeAlerts, type PriceAlert } from "@/lib/priceAlerts";
import { priceNum } from "@/lib/sanitize";

/** Trades this much older than an alert don't count: they happened before it was set. */
const CLOCK_SLACK_MS = 2_000;

export function usePriceAlerts(): readonly PriceAlert[] {
  return useSyncExternalStore(subscribeAlerts, getAlerts, getServerAlerts);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * Watches every alert while the app is open, on the leaderboards and on any coin page. Returns the
 * alerts that went off, until they are dismissed.
 */
export function usePriceAlertWatch(volume: number): { fired: readonly PriceAlert[]; dismiss: (id: string) => void } {
  const alerts = usePriceAlerts();
  const [fired, setFired] = useState<readonly PriceAlert[]>([]);
  const volumeRef = useRef(volume);
  useEffect(() => {
    volumeRef.current = volume;
  }, [volume]);

  // On a coin page the market-wide stream is off, so other coins with an alert need their own.
  const symbols = [...new Set(alerts.map((a) => a.symbol))].sort().join();
  useEffect(() => mexcSocket.setWatch(symbols ? symbols.split(",") : []), [symbols]);

  useEffect(
    () =>
      mexcSocket.addListener((m) => {
        const all = getAlerts();
        if (!all.length) return;
        const hits: PriceAlert[] = [];
        const check = (symbol: unknown, raw: unknown) => {
          if (typeof symbol !== "string" || !all.some((a) => a.symbol === symbol)) return;
          const price = priceNum(raw);
          if (price !== null) hits.push(...checkAlerts(symbol, price));
        };
        if (m.channel === "push.tickers" && Array.isArray(m.data)) {
          for (const t of m.data) if (isObj(t)) check(t.symbol, t.lastPrice);
        } else if (m.channel === "push.ticker" && isObj(m.data)) {
          check(m.symbol ?? m.data.symbol, m.data.lastPrice);
        } else if (m.channel === "push.deal") {
          const mine = all.filter((a) => a.symbol === m.symbol);
          if (!mine.length) return;
          const since = Math.max(...mine.map((a) => a.at)) - CLOCK_SLACK_MS;
          for (const d of parseDealPush(m.data)) if (d.t >= since) check(m.symbol, d.p);
        }
        if (!hits.length) return;
        playPriceAlert(volumeRef.current);
        setFired((f) => [...hits, ...f].slice(0, 3));
      }),
    [],
  );

  const dismiss = useCallback((id: string) => setFired((f) => f.filter((a) => a.id !== id)), []);
  return { fired, dismiss };
}
