"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isAudioUnlocked, playPriceAlert } from "@/lib/audio";
import { parseDealPush } from "@/lib/candles";
import { mexcSocket } from "@/lib/mexcSocket";
import { checkAlerts, getAlerts, getServerAlerts, parseAlerts, subscribeAlerts, type PriceAlert } from "@/lib/priceAlerts";
import { normalizeTimestampMs, priceNum } from "@/lib/sanitize";

/** How long open tabs agree on which one makes the sound. */
const CLAIM_MS = 120;

export function usePriceAlerts(): readonly PriceAlert[] {
  return useSyncExternalStore(subscribeAlerts, getAlerts, getServerAlerts);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Exchange time of a ticker; a ticker without one counts as new. */
const tickerTime = (...times: unknown[]) => {
  const t = times.find((x): x is number => typeof x === "number" && Number.isFinite(x));
  return t === undefined ? Number.POSITIVE_INFINITY : normalizeTimestampMs(t);
};

/** Between tabs: alerts that went off, the sender's claim to the sound, and dismissed messages. */
interface TabMessage {
  fired?: PriceAlert[];
  /** Lowest claim plays the sound. Null when the sender can't (its audio is still locked). */
  claim?: string | null;
  dismiss?: string;
}

/**
 * Watches every alert while the app is open, on the leaderboards and on any coin page. Returns the
 * alerts that went off, until they are dismissed. With several tabs open they show in all of them,
 * and one tab that is allowed to make sound does so.
 */
export function usePriceAlertWatch(volume: number): { fired: readonly PriceAlert[]; dismiss: (id: string) => void } {
  const alerts = usePriceAlerts();
  const [fired, setFired] = useState<readonly PriceAlert[]>([]);
  const volumeRef = useRef(volume);
  const channelRef = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    volumeRef.current = volume;
  }, [volume]);

  const symbols = [...new Set(alerts.map((a) => a.symbol))].sort().join();
  useEffect(() => mexcSocket.setWatch(symbols ? symbols.split(",") : []), [symbols]);

  useEffect(() => {
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("mexc_price_alerts");
    channelRef.current = channel;
    const tab = Math.random().toString(36).slice(2);
    const seen = new Set<string>();
    const rivals = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const announce = (hits: readonly PriceAlert[]) => {
      const fresh = hits.filter((a) => !seen.has(a.id));
      if (!fresh.length) return;
      for (const a of fresh) seen.add(a.id);
      setFired((f) => [...fresh, ...f]);
      const claim = isAudioUnlocked() ? `${document.hidden ? 1 : 0}${tab}` : null; // the tab in view first
      channel?.postMessage({ fired: fresh, claim } satisfies TabMessage);
      if (claim === null || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (![...rivals].some((r) => r < claim)) playPriceAlert(volumeRef.current);
        rivals.clear();
      }, channel ? CLAIM_MS : 0);
    };

    if (channel) {
      channel.onmessage = (e: MessageEvent<TabMessage>) => {
        const m = e.data;
        if (typeof m.dismiss === "string") setFired((f) => f.filter((a) => a.id !== m.dismiss));
        if (!Array.isArray(m.fired)) return;
        announce(parseAlerts(JSON.stringify(m.fired)));
        if (typeof m.claim === "string" && timer !== undefined) rivals.add(m.claim);
      };
    }

    const offMessage = mexcSocket.addListener((m) => {
      const all = getAlerts();
      if (!all.length) return;
      const hits: PriceAlert[] = [];
      const check = (symbol: unknown, raw: unknown, ts: number) => {
        if (typeof symbol !== "string" || !all.some((a) => a.symbol === symbol)) return;
        const price = priceNum(raw);
        if (price !== null) hits.push(...checkAlerts(symbol, price, ts));
      };
      if (m.channel === "push.tickers" && Array.isArray(m.data)) {
        for (const t of m.data) if (isObj(t)) check(t.symbol, t.lastPrice, tickerTime(t.timestamp, m.ts));
      } else if (m.channel === "push.ticker" && isObj(m.data)) {
        check(m.symbol ?? m.data.symbol, m.data.lastPrice, tickerTime(m.data.timestamp, m.ts));
      } else if (m.channel === "push.deal") {
        for (const d of parseDealPush(m.data)) check(m.symbol, d.p, d.t);
      }
      announce(hits);
    });
    return () => {
      offMessage();
      clearTimeout(timer);
      channel?.close();
      channelRef.current = null;
    };
  }, []);

  const dismiss = useCallback((id: string) => {
    setFired((f) => f.filter((a) => a.id !== id));
    channelRef.current?.postMessage({ dismiss: id } satisfies TabMessage);
  }, []);
  return { fired, dismiss };
}
