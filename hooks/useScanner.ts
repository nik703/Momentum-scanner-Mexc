"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { parseFormations } from "@/lib/formationScan";
import { marketsPath, type Market } from "@/lib/coinId";
import { mexcSocket } from "@/lib/mexcSocket";
import { loadBoards, onLeave, RESUME_ATTR, saveBoards } from "@/lib/resume";
import type { SocketStatus } from "@/lib/reconnectingSocket";
import { ScannerStore, type WsTicker } from "@/lib/store";
import type { BootstrapPayload, ListingsPayload, WsStatus } from "@/lib/types";

const RECONCILE_MS = 60_000;
const NO_MARKETS: readonly Market[] = [];
/** While the server is still collecting candles for some contracts, ask again this soon, this many times. */
const PARTIAL_MS = 5_000;
const PARTIAL_TRIES = 6;
/** On leaving focus mode, catch up with one immediate sync if the last one is older than this. */
const RESUME_STALE_MS = 45_000;
const FETCH_TIMEOUT_MS = 20_000;
const FORMATIONS_MS = 60_000;
const FORMATIONS_RETRY_MS = 10_000;
const FORMATIONS_TIMEOUT_MS = 35_000;
/** Without a refresh for this long (the device slept, the tab was in the background) a scan is thrown away. */
const FORMATIONS_EXPIRE_MS = 3 * 60_000;
/** A request older than this when the tab comes back probably died while it was away. */
const FORMATIONS_HUNG_MS = 10_000;

function isBootstrapPayload(v: unknown): v is BootstrapPayload {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Partial<BootstrapPayload>;
  return typeof p.generatedAt === "number" && Array.isArray(p.symbols);
}

async function fetchBootstrap(signal: AbortSignal): Promise<BootstrapPayload> {
  // Caller abort + timeout without AbortSignal.any (missing on iOS Safari < 17.4).
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, FETCH_TIMEOUT_MS);
  let res: Response;
  let body: unknown;
  try {
    res = await fetch("/api/scanner", { cache: "no-store", signal: ctrl.signal });
    // Inside the timeout too: an answer can stall half-way.
    body = await res.json().catch((e: unknown) => {
      if (ctrl.signal.aborted) throw e;
      return null;
    });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error(timedOut ? "Bootstrap request timed out" : "Network unavailable");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
  if (!res.ok) {
    const detail =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${res.status}`;
    throw new Error(`Bootstrap failed: ${detail}`);
  }
  if (!isBootstrapPayload(body) || body.symbols.length === 0) throw new Error("Bootstrap returned no contracts");
  return body;
}

function toWsStatus(s: SocketStatus, everOpen: boolean): WsStatus {
  if (s === "open") return "CONNECTED";
  return everOpen ? "RECONNECTING" : "CONNECTING";
}

export interface ScannerState {
  /** Chosen exchanges that didn't answer the last sync. */
  down: readonly Market[];
  store: ScannerStore;
  snap: ReturnType<ScannerStore["getSnapshot"]>;
  /** True from drawer close until the catch-up sync (if one was needed) has landed. */
  resyncing: boolean;
  /** The last formation scan request failed (it is retried). */
  formationsFailed: boolean;
  /** Waiting for a usable formation scan: the first since the filter became active, or after a long absence. Refreshes are silent. */
  scanning: boolean;
}

/**
 * Multi-coin scanner data: /api/scanner bootstrap + 60s background sync + the market-wide
 * `sub.tickers` stream (not with `saver`), all on the shared MEXC multiplexer.
 *
 * `focusSymbol` (the drawer's contract) adds that contract's sub.ticker/kline/deal. With `live`
 * (desktop, where the boards stay next to it) nothing else changes. Without, it switches the app into Single-Coin Focus Mode:
 *  - the multiplexer swaps sub.tickers for that contract's sub.ticker/kline/deal
 *  - the 60s /api/scanner interval is cleared, in-flight syncs are aborted (except the first load,
 *    which finishes in the background so the boards are ready on close), and no visibility,
 *    online or reconnect sync runs
 *  - the store is paused (no 250ms flush, no leaderboard re-sort or re-render)
 * Leaving focus resubscribes sub.tickers, runs one catch-up sync if the last one is older than 45s,
 * and restarts the interval.
 */
export function useScanner(focusSymbol: string | null, live: boolean, formationsOn: boolean, markets: readonly Market[], saver: boolean): ScannerState {
  const [store] = useState(() => new ScannerStore());
  const [resyncing, setResyncing] = useState(false);
  const focused = focusSymbol !== null && !live;
  const focusedRef = useRef(focused);
  const saverRef = useRef(saver);
  const lastFetchAt = useRef(0);
  const ctl = useRef<{ reconcile: () => Promise<void>; startPolling: () => void; stopPolling: () => void } | null>(null);

  // ---- lifecycle: bootstrap, stream listeners, polling (mount/unmount) ----
  useEffect(() => {
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let inflight: AbortController | null = null;
    let attempts = 0;
    let everOpen = false;
    let hydrated = false;

    const offMsg = mexcSocket.addListener((m) => {
      // In focus mode these only come for the search list; the paused boards must not take part of a minute.
      if (focusedRef.current) return;
      if (m.channel === "push.tickers" && Array.isArray(m.data)) store.applyTickers(m.data as WsTicker[]);
      // Single tickers only count with the saver on: otherwise push.tickers has these coins too, and older
      // prices would alternate with newer ones. Other exchanges' coins always come as push.tickers.
      else if (saverRef.current && m.channel === "push.ticker" && typeof m.symbol === "string" && !m.symbol.includes(".") && m.data) store.applyTickers([{ ...(m.data as WsTicker), symbol: m.symbol }]);
    });
    const offStatus = mexcSocket.onStatus((s) => {
      if (s === "open") everOpen = true;
      store.setStatus(toWsStatus(s, everOpen));
    });
    const offConnected = mexcSocket.onConnected((reconnect) => {
      if (reconnect && hydrated && !focusedRef.current) void reconcile();
    });

    let pending = 0;
    let quick = 0;
    let quickTimer: ReturnType<typeof setTimeout> | undefined;
    function askAgain() {
      clearTimeout(quickTimer);
      if (!(pending > 0)) quick = 0;
      else if (quick < PARTIAL_TRIES && !focusedRef.current && !disposed) {
        quickTimer = setTimeout(() => {
          quick++;
          void reconcile();
        }, PARTIAL_MS);
      }
    }

    async function reconcile() {
      if (focusedRef.current || disposed) return; // never fetch multi-coin data in focus mode
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      try {
        const p = await fetchBootstrap(ctrl.signal);
        lastFetchAt.current = Date.now();
        if (disposed || ctrl.signal.aborted) return;
        store.applyBootstrap(p);
        pending = p.pending ?? 0;
        askAgain();
      } catch {
        /* silent: live data keeps flowing; next tick retries */
      } finally {
        if (inflight === ctrl) inflight = null;
      }
    }

    function startPolling() {
      if (poll || disposed || !hydrated) return;
      poll = setInterval(() => void reconcile(), RECONCILE_MS);
      askAgain();
    }
    function stopPolling() {
      if (poll) clearInterval(poll);
      poll = null;
      clearTimeout(quickTimer);
      if (!hydrated) return; // the first load carries on behind the drawer
      inflight?.abort(); // a sync started before focus must not land on the paused boards
      inflight = null;
    }

    async function hydrate() {
      const ctrl = new AbortController();
      inflight = ctrl;
      try {
        const p = await fetchBootstrap(ctrl.signal);
        lastFetchAt.current = Date.now();
        if (disposed || ctrl.signal.aborted) return;
        store.applyBootstrap(p);
        pending = p.pending ?? 0;
        hydrated = true;
        if (!focusedRef.current) startPolling();
      } catch (e) {
        if (disposed || ctrl.signal.aborted) {
          if (!disposed) retry = setTimeout(hydrate, 500);
          return;
        }
        store.setError(e instanceof Error ? e.message : "Bootstrap failed");
        retry = setTimeout(hydrate, Math.min(30_000, 1500 * 2 ** attempts++));
      } finally {
        if (inflight === ctrl) inflight = null;
      }
    }

    function onVisible() {
      if (document.visibilityState !== "visible" || !hydrated || focusedRef.current) return;
      void reconcile();
    }

    ctl.current = { reconcile, startPolling, stopPolling };
    const saved = loadBoards();
    if (saved) store.restore(saved);
    else document.documentElement.removeAttribute(RESUME_ATTR);
    const offLeave = onLeave(() => {
      const b = store.exportBoards();
      if (b) saveBoards(b);
    });
    store.onGap(() => {
      if (hydrated && !inflight) void reconcile();
    });
    store.start();
    void hydrate();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);

    return () => {
      disposed = true;
      ctl.current = null;
      if (retry) clearTimeout(retry);
      store.onGap(null);
      stopPolling();
      inflight?.abort();
      offLeave();
      offMsg();
      offStatus();
      offConnected();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
      store.stop();
    };
  }, [store]);

  // Turning the saver off resubscribes, and the first prices follow within seconds.
  useEffect(() => {
    saverRef.current = saver;
    store.setSaver(saver);
    mexcSocket.setSaver(saver);
  }, [saver, store]);

  // ---- focus mode switching (single owner of the multiplexer mode) ----
  useEffect(() => {
    const wasFocused = focusedRef.current;
    focusedRef.current = focused;
    // Diffed on the shared socket: every unsub is sent before the new subs.
    mexcSocket.setFocus(focusSymbol, live);

    const c = ctl.current;
    if (focused) {
      c?.stopPolling();
      store.pause();
      return;
    }
    store.resume();
    if (wasFocused && c) {
      if (lastFetchAt.current === 0) return; // first load still running; it starts the polling itself
      const stale = Date.now() - lastFetchAt.current > RESUME_STALE_MS;
      if (stale) {
        // Flag the catch-up for the alert engine. setState runs in callbacks, not the effect body.
        queueMicrotask(() => setResyncing(true));
        void c.reconcile().finally(() => {
          setResyncing(false);
          if (!focusedRef.current) c.startPolling(); // the drawer may have reopened meanwhile
        });
        return;
      }
      c.startPolling();
    }
  }, [focused, focusSymbol, live, store]);

  // ---- coins of the other exchanges ----
  const path = marketsPath(markets);
  const venuePath = path === "mexc" ? "" : path;
  const [down, setDown] = useState<readonly Market[]>([]);
  const chosenPath = useRef("");
  useEffect(() => {
    if (chosenPath.current === path) return;
    chosenPath.current = path;
    store.resetListings(path.split("-").includes("mexc"));
    store.clearFormations();
    mexcSocket.setListings([]);
  }, [path, store]);
  useEffect(() => {
    if (focused || !venuePath) return;
    let ctrl: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let quick = 0;
    let at = 0;
    const run = async () => {
      clearTimeout(timer);
      ctrl?.abort();
      if (document.visibilityState === "hidden") return; // onVisible starts it again
      const mine = (ctrl = new AbortController());
      const timeout = setTimeout(() => mine.abort(), FETCH_TIMEOUT_MS);
      let wait = PARTIAL_MS * 2;
      try {
        const res = await fetch(`/api/listings/${venuePath}`, { signal: mine.signal, cache: "no-store" });
        const p = res.ok ? ((await res.json()) as Partial<ListingsPayload>) : null;
        if (ctrl !== mine) return;
        if (p && typeof p.generatedAt === "number" && Array.isArray(p.symbols)) {
          const pending = p.pending ?? 0;
          const gone = Array.isArray(p.down) ? p.down : [];
          store.applyListings({ generatedAt: p.generatedAt, symbols: p.symbols, pending, down: gone });
          mexcSocket.setListings(store.listedIds());
          setDown(gone);
          at = Date.now();
          wait = pending > 0 && quick++ < PARTIAL_TRIES ? PARTIAL_MS : RECONCILE_MS;
          if (!pending) quick = 0;
        }
      } catch {
        /* retried below; live prices keep flowing */
      } finally {
        clearTimeout(timeout);
      }
      if (ctrl === mine) timer = setTimeout(run, wait);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - at > PARTIAL_MS) void run();
    };
    void run();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      const last = ctrl;
      ctrl = null;
      last?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [focused, venuePath, store]);

  // ---- formation scan: only while its filter is on, and never while a coin is open ----
  const [formationsFailed, setFormationsFailed] = useState(false);
  const formationsActive = formationsOn && !focused;
  const [scanned, setScanned] = useState(false);
  const formationsOkAt = useRef(0);
  useEffect(() => {
    if (!formationsActive) return;
    let inflight: { ctrl: AbortController; at: number } | null = null;
    let parked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      clearTimeout(timer);
      parked = document.visibilityState === "hidden";
      if (parked) return; // onVisible starts it again
      if (formationsOkAt.current && Date.now() - formationsOkAt.current > FORMATIONS_EXPIRE_MS) {
        // Patterns this old have mostly run out, which would look like "no coins" instead of "loading".
        formationsOkAt.current = 0;
        store.clearFormations();
        setFormationsFailed(false);
        setScanned(false);
      }
      const ctrl = new AbortController();
      inflight = { ctrl, at: Date.now() };
      const timeout = setTimeout(() => ctrl.abort(), FORMATIONS_TIMEOUT_MS);
      let ok = false;
      try {
        const get = async (url: string) => {
          const res = await fetch(url, { signal: ctrl.signal });
          return res.ok ? parseFormations(await res.json()) : null;
        };
        // The other exchanges' coins are a bonus: without them MEXC's scan still counts.
        const [p, more] = await Promise.all([get("/api/formations"), venuePath ? get(`/api/listing-formations/${venuePath}`).catch(() => null) : null]);
        if (p && more) p.symbols = { ...more.symbols, ...p.symbols };
        ok = p !== null;
        if (p && inflight?.ctrl === ctrl) store.applyFormations(p);
      } catch {
        /* retried below */
      } finally {
        clearTimeout(timeout);
      }
      if (inflight?.ctrl !== ctrl) return; // switched off, or replaced by a newer request
      inflight = null;
      if (ok) formationsOkAt.current = Date.now();
      setFormationsFailed(!ok);
      setScanned(true);
      timer = setTimeout(run, ok ? FORMATIONS_MS : FORMATIONS_RETRY_MS);
    };
    // Timers stop while a phone sleeps, and nothing is fetched while hidden: catch up at once.
    const onVisible = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (inflight ? now - inflight.at < FORMATIONS_HUNG_MS : !parked && now - formationsOkAt.current < FORMATIONS_MS) return;
      inflight?.ctrl.abort();
      void run();
    };
    void run();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      const last = inflight;
      inflight = null;
      last?.ctrl.abort();
      clearTimeout(timer);
      setScanned(false);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [formationsActive, store, venuePath]);

  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { store, down: venuePath ? down : NO_MARKETS, snap, resyncing, formationsFailed, scanning: formationsActive && !scanned };
}
