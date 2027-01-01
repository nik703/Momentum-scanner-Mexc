"use client";

import { useCallback, useSyncExternalStore } from "react";
import { coinName } from "@/lib/coinId";
import type { UniverseItem } from "@/lib/types";

interface UniverseState {
  status: "idle" | "loading" | "ready" | "error";
  items: readonly UniverseItem[];
}

const REFRESH_MS = 5 * 60_000;
/** Typing retries a failed load, but not on every keystroke. */
const RETRY_MS = 3_000;

// Shared module-level store: every lookup box reuses one list, prefetched after the first bootstrap
// or fetched when a lookup is first used, whichever comes first.
let state: UniverseState = { status: "idle", items: [] };
let loadedAt = 0;
let failedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function set(next: UniverseState) {
  state = next;
  for (const l of listeners) l();
}

function load(): Promise<void> {
  if (inflight) return inflight;
  if (state.status === "ready" && Date.now() - loadedAt < REFRESH_MS) return Promise.resolve();
  if (Date.now() - failedAt < RETRY_MS) return Promise.resolve();
  if (state.status !== "ready") set({ ...state, status: "loading" });
  inflight = fetch("/api/symbols", { signal: AbortSignal.timeout(15_000) })
    .then(async (r) => {
      const body: unknown = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(body)) throw new Error(`HTTP ${r.status}`);
      const items = body.filter(
        (x): x is UniverseItem =>
          typeof x === "object" && x !== null && typeof (x as UniverseItem).symbol === "string",
      );
      loadedAt = Date.now();
      set({ status: "ready", items });
    })
    .catch(() => {
      // Keep any earlier list. Otherwise surface the error; the next focus or keystroke retries.
      failedAt = Date.now();
      set({ status: state.items.length ? "ready" : "error", items: state.items });
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const getSnapshot = () => state;

/** The cached lookup-list entry for a symbol (no request), e.g. to seed the drawer. */
export function universeItem(symbol: string): UniverseItem | undefined {
  return state.items.find((i) => i.symbol === symbol);
}

/**
 * Loads the lookup list while the scanner is showing (called after the first bootstrap), so
 * searching inside an open drawer normally needs no request.
 */
export function prefetchUniverse(): void {
  void load();
}

/** Every active MEXC *_USDT perpetual (loaded lazily; call `ensure()` when a lookup is used). */
export function useContractUniverse() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const ensure = useCallback(() => void load(), []);
  return { ...snap, ensure };
}

/** Ranks lookup matches: exact base, then prefix, then substring; ties go to higher 24h turnover. */
export function searchUniverse(items: readonly UniverseItem[], query: string, limit = 8): UniverseItem[] {
  const q = query.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/USDT$/, "");
  if (!q) return [];
  const exact: UniverseItem[] = [];
  const prefix: UniverseItem[] = [];
  const contains: UniverseItem[] = [];
  for (const it of items) {
    const base = coinName(it.symbol);
    if (base === q) exact.push(it);
    else if (base.startsWith(q)) prefix.push(it);
    else if (base.includes(q)) contains.push(it);
  }
  // items arrive sorted by turnover, so each bucket keeps that order
  return [...exact, ...prefix, ...contains].slice(0, limit);
}
