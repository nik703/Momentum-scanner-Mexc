"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { playPriceAlert } from "@/lib/audio";
import { BREAKOUT_BASE, BREAKOUT_SEEN_KEY, BREAKOUT_TF_MS, closedBreakout, isNewBreakout, parseBreakoutTfs, parseSeen, type BreakoutTf, type ClosedBreakout } from "@/lib/breakoutAlerts";
import { coinVenue } from "@/lib/coinId";
import { trueNow } from "@/lib/sanitize";
import { loadTf } from "@/lib/tfCandles";

const QUARTER_MS = 15 * 60_000;
/** Exchanges publish a closed candle a moment later; open apps don't all ask at once. */
const SETTLE_MS = 3_000;
const SPREAD_MS = 4_000;
/** The tab in view looks first, so it is the one that is heard. */
const HIDDEN_MS = 6_000;
const RETRIES_MS = [15_000, 30_000];
/** Woken up later than this after a close: old news. */
const LATE_MS = 5 * 60_000;
const AT_ONCE = 4;

export interface FiredBreakout {
  id: string;
  symbol: string;
  tf: BreakoutTf;
  dir: ClosedBreakout["dir"];
  pattern: string;
}

/** True once per formation, across all tabs. */
function claim(symbol: string, tf: BreakoutTf, b: ClosedBreakout): boolean {
  const key = `${symbol}|${tf}`;
  try {
    const seen = parseSeen(window.localStorage.getItem(BREAKOUT_SEEN_KEY), Date.now());
    if (!isNewBreakout(seen[key], b)) return false;
    window.localStorage.setItem(BREAKOUT_SEEN_KEY, JSON.stringify({ ...seen, [key]: { at: b.at, pattern: b.pattern } }));
  } catch {
    /* storage blocked: alert anyway */
  }
  return true;
}

/**
 * While the app is open: after each candle close, checks the starred coins on the chosen timeframes for
 * a close outside a formation. `tfs` is the saved setting, e.g. "15M,1H".
 */
export function useBreakoutAlerts(symbols: readonly string[], tfs: string, volume: number): { fired: readonly FiredBreakout[]; dismiss: (id: string) => void } {
  const [fired, setFired] = useState<readonly FiredBreakout[]>([]);
  const volumeRef = useRef(volume);
  useEffect(() => {
    volumeRef.current = volume;
  }, [volume]);

  const coins = symbols.join();
  useEffect(() => {
    const on = parseBreakoutTfs(tfs);
    if (!on.length || !coins) return;
    let off = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };

    const check = async (closeT: number, symbol: string, due: readonly BreakoutTf[], tries: number): Promise<void> => {
      const waiting: BreakoutTf[] = [];
      for (const base of new Set(due.map((t) => BREAKOUT_BASE[t]))) {
        const mine = due.filter((t) => BREAKOUT_BASE[t] === base);
        try {
          const s = await loadTf(symbol, base, { force: true });
          if (off) return;
          if (s.source !== (coinVenue(symbol) ?? "MEXC")) continue; // a stand-in's prices differ a little: not good enough here
          // Without a candle after the close, the closing price may still be a moment old.
          const settled = (s.candles[s.candles.length - 1]?.t ?? 0) >= closeT;
          for (const tf of mine) {
            const b = settled || tries >= RETRIES_MS.length ? closedBreakout(s.candles, BREAKOUT_TF_MS[tf], closeT) : "wait";
            if (b === "wait") waiting.push(tf);
            else if (b && claim(symbol, tf, b)) {
              setFired((f) => [{ id: `breakout:${symbol}:${tf}:${closeT}`, symbol, tf, dir: b.dir, pattern: b.pattern }, ...f]);
              playPriceAlert(volumeRef.current);
            }
          }
        } catch {
          waiting.push(...mine);
        }
      }
      if (waiting.length && tries < RETRIES_MS.length && !off) later(() => void check(closeT, symbol, waiting, tries + 1), RETRIES_MS[tries]);
    };

    let done = Math.floor(trueNow() / QUARTER_MS) * QUARTER_MS; // the close before this moment isn't news
    const look = setInterval(() => {
      const closeT = Math.floor(trueNow() / QUARTER_MS) * QUARTER_MS;
      if (closeT <= done) return;
      done = closeT;
      const due = on.filter((t) => closeT % BREAKOUT_TF_MS[t] === 0);
      if (!due.length || trueNow() - closeT > LATE_MS) return;
      const queue = coins.split(",");
      const worker = async () => {
        for (let s = queue.shift(); s !== undefined && !off; s = queue.shift()) await check(closeT, s, due, 0);
      };
      later(() => {
        for (let i = 0; i < AT_ONCE; i++) void worker();
      }, SETTLE_MS + Math.random() * SPREAD_MS + (document.hidden ? HIDDEN_MS : 0));
    }, 2_000);
    return () => {
      off = true;
      clearInterval(look);
      for (const t of timers) clearTimeout(t);
    };
  }, [coins, tfs]);

  const dismiss = useCallback((id: string) => setFired((f) => f.filter((b) => b.id !== id)), []);
  return { fired, dismiss };
}
