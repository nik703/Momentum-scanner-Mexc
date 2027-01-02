"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useScanner } from "@/hooks/useScanner";
import { migrateLegacyAudio, migrateLegacyLeaderboardLimit, useAudioVolume, useBreakoutTfs, useDataSaver, useBigMoveSweep, useLeaderboardLimit, useMarketMood, useMarkets, useThemeSetting } from "@/hooks/useAppSettings";
import { useCoinView } from "@/hooks/useCoinView";
import { prefetchUniverse, universeItem } from "@/hooks/useContractUniverse";
import type { ContractSeed } from "@/lib/contractFeed";
import { useLeaderboardAlerts } from "@/hooks/useLeaderboardAlerts";
import { useBigMoves } from "@/hooks/useBigMoves";
import { useBreakoutAlerts } from "@/hooks/useBreakoutAlerts";
import { useWatchExtras } from "@/hooks/useWatchExtras";
import { useWatchlist } from "@/hooks/useWatchlist";
import { openLayer } from "@/lib/backLayers";
import { coinName, marketsPath } from "@/lib/coinId";
import { usePriceAlertWatch } from "@/hooks/usePriceAlerts";
import { usePersistentState } from "@/hooks/usePersistentState";
import { isAudioUnlocked, onAudioState, playLeaderboardPing, unlockAudio } from "@/lib/audio";
import { marketMood, type Mood } from "@/lib/mood";
import { loadCoin, onLeave, saveCoin } from "@/lib/resume";
import { symbolMatcher } from "@/lib/symbol";
import { TIMEFRAMES, type ScannerRow, type Timeframe } from "@/lib/types";
import { LazyDrawer, preloadDrawer } from "./LazyDrawer";
import { LeaderboardTable, type BoardRow } from "./LeaderboardTable";
import { PriceAlertBanner, type FiredAlert } from "./PriceAlertBanner";
import { SeasonBackdrop } from "./SeasonBackdrop";
import { StartupOverlay } from "./StartupOverlay";
import { StatusBar } from "./StatusBar";
import {
  MIN_VOLUMES,
  TerminalHeader,
  type MinVolume,
  type Theme,
} from "./TerminalHeader";
import { Badge, cx } from "./ui/primitives";

const ON_OFF = ["0", "1"] as const;
/** A contract hidden for a volume % between this and 0 may flicker back: it doesn't alert again. */
const VOL_HOLD_PCT = -10;
/** The same for one just under the 24h volume limit, and for one so close to 0% that it keeps changing boards. */
const MIN_VOL_HOLD = 0.9;
const ZERO_HOLD_PCT = 0.05;
const NO_BADGES: ReadonlyMap<string, number> = new Map();
/** The browser or phone bar around the app. */
const BAR_COLOR: Record<Theme, string> = { dark: "#090B0E", light: "#F4F6F8", terminal: "#020602" };
/** The market mood is read this often, so the word doesn't flicker. */
const MOOD_MS = 10_000;
// One-time: carry an explicit old "Ping: OFF" over to a muted volume. Runs at module load, before
// any component reads the persisted volume.
if (typeof window !== "undefined") {
  migrateLegacyAudio();
  migrateLegacyLeaderboardLimit();
}

function focusVisibleSearch(): void {
  // The open drawer's lookup first: on mobile the drawer covers the top bar.
  const inputs = [
    ...document.querySelectorAll<HTMLInputElement>("[data-testid=contract-drawer] input[data-symbol-search]"),
    ...document.querySelectorAll<HTMLInputElement>("input[data-symbol-search]"),
  ];
  for (const el of inputs) {
    if (el.offsetParent !== null) {
      el.focus();
      el.select();
      return;
    }
  }
}

export function Scanner() {
  const [tf, setTf] = usePersistentState<Timeframe>("mx-tf", "15M", TIMEFRAMES);
  const [minVol, setMinVol] = usePersistentState<MinVolume>("mx-minvol", "0", MIN_VOLUMES);
  const [posVol, setPosVol] = usePersistentState<"0" | "1">("mx-posvol", "0", ON_OFF);
  const [formOnly, setFormOnly] = usePersistentState<"0" | "1">("mx-formations", "0", ON_OFF);
  const [watch, setWatch] = usePersistentState<"0" | "1">("mx-watch", "0", ON_OFF);
  const { starred } = useWatchlist();
  const { chosen: markets } = useMarkets();
  const [limit] = useLeaderboardLimit();
  const [theme, setTheme] = useThemeSetting();
  const { volume, auditionVolume } = useAudioVolume();
  const [query, setQuery] = useState("");
  const [inspect, setInspect] = useState<string | null>(null);
  // Closing the drawer (or opening a coin from a lookup) always lands on the full boards: the
  // search that found a coin never stays behind as a one-row filter.
  const closeDrawer = useCallback(() => {
    setInspect(null);
    setQuery("");
  }, []);
  const openContract = useCallback((symbol: string) => {
    setQuery("");
    setInspect(symbol);
  }, []);
  // The phone's back button closes the coin. Switching coins keeps the one history entry.
  const drawerOpen = inspect !== null;
  useEffect(() => (drawerOpen ? openLayer(closeDrawer) : undefined), [drawerOpen, closeDrawer]);
  // Shows the offline page when there is no connection (public/sw.js).
  useEffect(() => {
    if (process.env.NODE_ENV === "production") navigator.serviceWorker?.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }, []);
  const [saver] = useDataSaver();
  // Desktop: the boards stay live next to (or behind) the coin page. Elsewhere it covers them, and they
  // pause while it is open (Single-Coin Focus Mode): see useScanner.
  const { view: coinView } = useCoinView();
  const paused = drawerOpen && coinView === "sheet";
  const split = drawerOpen && coinView === "half";
  const { store, snap, down, resyncing, formationsFailed, scanning } = useScanner(inspect, coinView !== "sheet", formOnly === "1", markets, saver);
  const mexcOn = markets.includes("MEXC");

  // Back on a discarded or reloaded tab: reopen the coin that was open in it.
  useEffect(() => {
    if (!snap.resumed) return;
    const coin = loadCoin();
    if (coin) queueMicrotask(() => setInspect((cur) => cur ?? coin));
  }, [snap.resumed]);
  useEffect(() => onLeave(() => saveCoin(inspect)), [inspect]);

  // Freeze every leaderboard input while paused, so the hidden or stale boards never re-sort or
  // re-render (search typing, filter clicks and store snapshots included). React's "adjust state
  // during render" pattern: no effects, no refs.
  type BoardInputs = { rows: typeof snap.rows; tf: Timeframe; minVol: MinVolume; posVol: boolean; formOnly: boolean; scanned: boolean; extras: typeof snap.extras; listedAt: number | null; query: string; limit: number; stale: boolean; syncedAt: number | null };
  const [frozen, setFrozen] = useState<BoardInputs | null>(null);
  const current: BoardInputs = { rows: snap.rows, tf, minVol, posVol: posVol === "1", formOnly: formOnly === "1", scanned: snap.formationsAt !== null, extras: snap.extras, listedAt: snap.listingsAt, query, limit, stale: snap.staleSince !== null, syncedAt: snap.bootstrapAt };
  // The one snapshot published while focused is the first load finishing: let it in.
  if (paused && frozen?.syncedAt !== snap.bootstrapAt) setFrozen(current);
  if (!paused && frozen) setFrozen(null);
  const board: BoardInputs = frozen ?? current;

  const [sweepOn] = useBigMoveSweep();
  const sweeps = useBigMoves(board.rows, board.tf, sweepOn && !paused && !board.stale);
  const [moodOn] = useMarketMood();
  const [mood, setMood] = useState<{ key: string; value: Mood | null }>({ key: "", value: null });
  const moodKey = `${board.tf}|${board.stale}|${board.rows.length > 0}|${Math.floor(snap.flushedAt / MOOD_MS)}`;
  if (mood.key !== moodKey) setMood({ key: moodKey, value: board.stale ? null : marketMood(board.rows, board.tf) });

  // ---- watchlist: every starred coin, whatever the filters say ----
  const watching = watch === "1";
  const onBoards = useMemo(() => new Set(board.rows.map((r) => r.symbol)), [board.rows]);
  const offBoards = useMemo(() => starred.filter((s) => !onBoards.has(s)), [starred, onBoards]);
  useWatchExtras(store, watching && !paused && snap.bootstrapAt !== null && snap.staleSince === null ? offBoards : null);
  const watchRows = useMemo(() => {
    if (!watching) return [];
    const by = new Map([...board.extras, ...board.rows].map((r) => [r.symbol, r]));
    const rows = starred.map((symbol): BoardRow => {
      const r = by.get(symbol);
      const m = r?.tf[board.tf];
      return { rank: 0, symbol, price: r?.price ?? null, tickDir: r?.tickDir ?? 0, tickSeq: r?.tickSeq ?? 0, move: m?.move ?? null, volChange: m?.volChange ?? null, turnover: m && Number.isFinite(m.turnover) ? m.turnover : null };
    });
    rows.sort((a, b) => Math.abs(b.move ?? -1) * (b.move === null ? -1 : 1) - Math.abs(a.move ?? -1) * (a.move === null ? -1 : 1));
    rows.forEach((r, i) => (r.rank = i + 1));
    return rows;
  }, [watching, starred, board.rows, board.extras, board.tf]);

  // Lookup list and coin page: prefetched after the first scanner bootstrap, but not while focused (a coin restored
  // on load): the drawer's lookup then fetches it when used.
  const hydrated = snap.bootstrapAt !== null;
  useEffect(() => {
    if (!hydrated) return;
    if (!inspect) prefetchUniverse();
    preloadDrawer().catch(() => {}); // tried again when a coin is opened
  }, [hydrated, inspect]);
  // The real audio state, whichever control unlocked it (first gesture, unmute, slider, Test).
  const audioReady = useSyncExternalStore(onAudioState, isAudioUnlocked, () => false);

  // The head script already set data-theme before first paint, so skip the first run.
  const themeMounted = useRef(false);
  useEffect(() => {
    if (!themeMounted.current) {
      themeMounted.current = true;
      return;
    }
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  useEffect(() => {
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR_COLOR[theme]);
  }, [theme]);
  const toggleTheme = useCallback(() => setTheme(theme === "dark" ? "light" : "dark"), [theme, setTheme]);

  // Browsers only start audio after a user gesture. If the volume is above 0, unlock audio on the first
  // gesture that works (not every key or touch counts as one).
  useEffect(() => {
    if (volume <= 0 || audioReady) return;
    const unlock = () => void unlockAudio();
    const gestures = ["pointerdown", "pointerup", "click", "keydown"]; // a touch only counts once it lifts
    for (const g of gestures) window.addEventListener(g, unlock);
    return () => {
      for (const g of gestures) window.removeEventListener(g, unlock);
    };
  }, [volume, audioReady]);

  // Test plays at the current volume, or at the remembered level while muted.
  const onTestPing = useCallback(async () => {
    await unlockAudio();
    playLeaderboardPing(auditionVolume);
  }, [auditionVolume]);

  const priceAlerts = usePriceAlertWatch(volume);
  const { raw: breakoutTfs } = useBreakoutTfs();
  const breakouts = useBreakoutAlerts(starred, breakoutTfs, volume);
  const fired = useMemo<FiredAlert[]>(
    () => [
      ...breakouts.fired.map((b) => ({ id: b.id, symbol: b.symbol, text: `closed ${b.dir === "UP" ? "above" : "below"} its`, value: `${b.tf} ${b.pattern.toLowerCase()}` })),
      ...priceAlerts.fired.map((a) => ({ id: a.id, symbol: a.symbol, text: a.dir === 1 ? "rose to" : "fell to", value: a.text })),
    ],
    [breakouts.fired, priceAlerts.fired],
  );
  const dismissAlert = (id: string) => (id.startsWith("breakout:") ? breakouts.dismiss(id) : priceAlerts.dismiss(id));
  // The lookup names MEXC's listing of a coin. Without MEXC, its row on the boards is the one meant.
  const openFromLookup = useCallback(
    (symbol: string) => openContract(mexcOn ? symbol : (store.getSnapshot().rows.find((r) => coinName(r.symbol) === coinName(symbol))?.symbol ?? symbol)),
    [openContract, mexcOn, store],
  );

  // Keyboard shortcuts: 1/2/3 timeframe, T theme, / focus search, Esc clear search.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) {
        // The lookup calls preventDefault when its own Esc closed the result list.
        if (e.key === "Escape" && !e.defaultPrevented && el.hasAttribute("data-symbol-search")) {
          setQuery("");
          el.blur();
        }
        return;
      }
      if (e.key === "Escape") {
        closeDrawer();
        return;
      }
      if (e.key === "1" || e.key === "2" || e.key === "3") setTf(TIMEFRAMES[Number(e.key) - 1]);
      else if (e.key === "t" || e.key === "T") toggleTheme();
      else if (e.key === "/") {
        e.preventDefault();
        focusVisibleSearch();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setTf, toggleTheme, closeDrawer]);

  // Ranks the contracts that pass the volume filters. Values for every timeframe are already in memory,
  // so switching timeframe is just a re-sort with no refetch.
  const ranked = useMemo(() => {
    const min = Number(board.minVol);
    type Ranked = BoardRow & { move: number };
    const gainers: Ranked[] = [];
    const losers: Ranked[] = [];
    const hold = new Set<string>();
    for (const r of board.rows) {
      const m = r.tf[board.tf];
      if (m.move !== null && Math.abs(m.move) < ZERO_HOLD_PCT) hold.add(r.symbol);
      if (r.amount24 < min) {
        if (r.amount24 >= min * MIN_VOL_HOLD) hold.add(r.symbol);
        continue;
      }
      if (m.move === null) continue;
      if (board.formOnly && !m.formation) {
        if (m.formationLeft) hold.add(r.symbol); // may step back inside: not a new entry
        continue;
      }
      if (board.posVol && m.volChange !== null && m.volChange < 0) {
        if (m.volChange >= VOL_HOLD_PCT) hold.add(r.symbol);
        continue;
      }
      const row: Ranked = {
        rank: 0,
        symbol: r.symbol,
        price: r.price,
        tickDir: r.tickDir,
        tickSeq: r.tickSeq,
        move: m.move,
        volChange: m.volChange,
        turnover: m.turnover,
      };
      if (m.move > 0) gainers.push(row);
      else if (m.move < 0) losers.push(row);
    }
    gainers.sort((a, b) => b.move - a.move);
    losers.sort((a, b) => a.move - b.move);
    gainers.forEach((r, i) => (r.rank = i + 1));
    losers.forEach((r, i) => (r.rank = i + 1));
    return { gainers, losers, hold, tracked: new Set(board.rows.map((r) => r.symbol)), gSyms: gainers.map((r) => r.symbol), lSyms: losers.map((r) => r.symbol) };
  }, [board.rows, board.tf, board.minVol, board.posVol, board.formOnly]);

  const alerts = useLeaderboardAlerts({
    gainers: ranked.gSyms,
    losers: ranked.lSyms,
    timeframe: board.tf,
    volumeFilter: `${board.minVol}|${board.posVol}|${board.formOnly ? (board.scanned ? "form" : "form-wait") : ""}|${marketsPath(markets)}|${board.listedAt !== null}`,
    hold: ranked.hold,
    loaded: board.syncedAt !== null && (!board.formOnly || board.scanned),
    tracked: ranked.tracked,
    late: snap.late,
    live: snap.status === "CONNECTED",
    volume,
    isDrawerOpen: paused,
    resyncing: resyncing || board.stale, // restored ranks seed silently
    lastTickAt: snap.lastTickAt,
  });

  // Search and row count only change what is shown. Ranks stay the same.
  const view = useMemo(() => {
    const matches = symbolMatcher(board.query);
    const n = board.limit; // 20..50, applied to both boards
    const pick = (rows: BoardRow[]) => {
      const out: BoardRow[] = [];
      for (const r of rows) {
        if (out.length >= n) break;
        if (!matches(r.symbol)) continue;
        out.push(r);
      }
      return out;
    };
    return { gainers: pick(ranked.gainers), losers: pick(ranked.losers) };
  }, [ranked, board.query, board.limit]);

  const loading = snap.bootstrapAt === null || (!mexcOn && snap.listingsAt === null);
  // The formation filter can't match anything until the first scan is in: say so.
  const emptyNote =
    board.formOnly && !board.scanned
      ? formationsFailed
        ? "Formation scan unavailable. Retrying automatically."
        : "Scanning contracts for formations…"
      : undefined;

  return (
    <>
      <SeasonBackdrop active={!loading && (!drawerOpen || split)} />
      <div className="flex min-h-screen flex-col" data-split={split || undefined} data-leaderboard-muted={paused ? "true" : "false"}>
        <TerminalHeader
          timeframe={tf}
          onTimeframe={setTf}
          minVolume={minVol}
          onMinVolume={setMinVol}
          positiveVolOnly={posVol === "1"}
          onPositiveVolOnly={(v) => setPosVol(v ? "1" : "0")}
          formationsOnly={formOnly === "1"}
          onFormationsOnly={(v) => setFormOnly(v ? "1" : "0")}
          watchlist={watching}
          onWatchlist={(v) => setWatch(v ? "1" : "0")}
          down={down}
          query={query}
          onQuery={setQuery}
          theme={theme}
          onTheme={setTheme}
          onTestPing={onTestPing}
          onOpenContract={openFromLookup}
          focused={inspect !== null}
          split={split}
          loading={!snap.error && (loading || snap.staleSince !== null || resyncing)}
          scanning={scanning}
        />

        {snap.error && (loading || board.stale) && (
          <div role="alert" className={cx("flex items-center gap-2 border-b border-line bg-loss-tint px-3 py-1.5 text-[12px] text-loss", split && "mr-[50%]")}>
            <Badge tone="loss">Error</Badge>
            {snap.error}. Retrying automatically.
          </div>
        )}

        <main className={cx("grid flex-1 grid-cols-1 content-start gap-2 p-2 sm:p-3", split ? "mr-[50%] min-[1600px]:grid-cols-2" : "lg:grid-cols-2", board.stale && "opacity-75")}>
          {watching && (
            <LeaderboardTable
              title="Watchlist"
              side="watch"
              rows={watchRows}
              timeframe={board.tf}
              newBadges={NO_BADGES}
              now={snap.flushedAt}
              totalRanked={watchRows.length}
              paused={paused}
              loading={false}
              emptyNote="Tap the star on a coin to add it here."
              selectedSymbol={inspect}
              onSelectContract={setInspect}
              sweeps={sweeps}
              className={split ? "min-[1600px]:col-span-2" : "lg:col-span-2"}
            />
          )}
          <LeaderboardTable
            title="Top Gainers"
            side="gain"
            rows={view.gainers}
            timeframe={board.tf}
            newBadges={alerts.gainersNew}
            now={snap.flushedAt}
            totalRanked={ranked.gainers.length}
            paused={paused}
            loading={loading}
            emptyNote={emptyNote}
            selectedSymbol={inspect}
            onSelectContract={setInspect}
            sweeps={sweeps}
          />
          <LeaderboardTable
            title="Top Losers"
            side="loss"
            rows={view.losers}
            timeframe={board.tf}
            newBadges={alerts.losersNew}
            now={snap.flushedAt}
            totalRanked={ranked.losers.length}
            paused={paused}
            loading={loading}
            emptyNote={emptyNote}
            selectedSymbol={inspect}
            onSelectContract={setInspect}
            sweeps={sweeps}
          />
        </main>

        <StatusBar
          focusSymbol={paused ? inspect : null}
          saver={saver}
          mood={moodOn ? mood.value : null}
          status={snap.status}
          tracked={snap.tracked}
          lastTickAt={snap.lastTickAt}
          syncedAt={snap.bootstrapAt}
          staleSince={snap.staleSince}
          baselineSource={snap.baselineSource}
          audioLocked={volume > 0 && !audioReady}
        />

        {/* Keyed by symbol: switching contracts tears down one feed (sending unsubs) and starts the next. */}
        {inspect && <LazyDrawer key={inspect} symbol={inspect} seed={board.stale ? null : seedFor(inspect, [...(frozen?.rows ?? snap.rows), ...(frozen?.extras ?? snap.extras)])} onClose={closeDrawer} onOpenContract={openFromLookup} />}
      </div>
      <PriceAlertBanner fired={fired} onOpen={openContract} onDismiss={dismissAlert} />
      {/* Sibling of the container, so its backdrop blur covers the whole viewport. */}
      {!snap.resumed && <StartupOverlay marketLoaded={!loading} drawerOpen={inspect !== null} />}
    </>
  );
}

/**
 * What the main page already knows about a contract: the scanner row (MEXC live price, 24h
 * turnover, contract volume) and the lookup list (24h change). Seeds the drawer's header, and its
 * contract size, if MEXC REST history is unavailable.
 */
function seedFor(symbol: string, rows: readonly ScannerRow[]): ContractSeed | null {
  const row = rows.find((r) => r.symbol === symbol);
  const item = universeItem(symbol);
  const lastPrice = row?.price ?? item?.lastPrice ?? 0;
  if (!(lastPrice > 0)) return null;
  return {
    lastPrice,
    amount24: row?.amount24 ?? item?.amount24,
    volume24: row?.volume24,
    riseFallRate: item?.riseFallRate,
  };
}
