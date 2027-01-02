"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  themeOptions,
  useBgPriceSetting,
  useChartTimeframe,
  useChartFormationsSetting,
  useLiqOverlaySetting,
  useAudioVolume,
  useFeedSources,
  useFormationHighlightsSetting,
  useMacdSetting,
  useOverlays,
  useSmoothSetting,
  useThemeSetting,
} from "@/hooks/useAppSettings";
import { COIN_VIEW_CLASS, useCoinView, type CoinView } from "@/hooks/useCoinView";
import { useContractFeed } from "@/hooks/useContractFeed";
import { useCrossExchangeLiquidations } from "@/hooks/useCrossExchangeLiquidations";
import { useFormationHighlights } from "@/hooks/useFormationHighlights";
import { useTfCandles, useTfPending } from "@/hooks/useTfCandles";
import { playLongLiqPing, playShortLiqPing, unlockAudio } from "@/lib/audio";
import { calculateBiasScore, type BiasDeal, type BiasLiq, type BiasResult } from "@/lib/biasScore";
import { coinName, coinVenue, MARKET_LABEL, type Market } from "@/lib/coinId";
import { averageTrueRange, detectChartFormation, type Formation } from "@/lib/formations";
import { CHART_TF_MS, CHART_TIMEFRAMES, isSubMinute, tfLabel, type ChartTf } from "@/lib/timeframes";
import type { ContractFeed, ContractSeed, ContractSnapshot } from "@/lib/contractFeed";
import { usePriceAlerts } from "@/hooks/usePriceAlerts";
import { addAlert, MAX_ALERTS, removeAlert, type PriceAlert } from "@/lib/priceAlerts";
import type { Trade } from "@/lib/candles";
import type { Candle } from "@/lib/types";
import { fmtPct, fmtUsd1, makePriceFormatter } from "@/lib/format";
import type { ContractTicker, HistorySource } from "@/lib/types";
import { DirectionalBiasBar } from "./DirectionalBiasBar";
import { ContractLookup } from "./ContractLookup";
import { ErrorBoundary } from "./ErrorBoundary";
import { IndicatorsPanel } from "./IndicatorsPanel";
import { LiquidationsPanel } from "./LiquidationsPanel";
import { LoadingLine } from "./LoadingLine";
import { MicroChart } from "./MicroChart";
import { StarButton } from "./StarButton";
import {
  DataSourcesSection,
  openSettings,
  SettingsAction,
  SettingsDivider,
  SettingsPopover,
  SettingsRow,
  SettingsSwitch,
  VolumeControl,
} from "./SettingsPopover";
import { Badge, SegmentedControl, cx } from "./ui/primitives";

const TF_OPTIONS = CHART_TIMEFRAMES.map((tf) => ({
  value: tf,
  label: tfLabel(tf),
  hint: `${tfLabel(tf)} chart and flow bias${isSubMinute(tf) ? " (candles built from trades)" : ""}`,
}));

const EMPTY_CANDLES: readonly Candle[] = [];

type PriceDir = -1 | 0 | 1;
const DIR_CLASS: Record<PriceDir, string> = { 1: "text-gain", [-1]: "text-loss", 0: "text-fg" };

/**
 * Live last price, painted straight into the DOM. Every push.deal / push.ticker schedules one
 * requestAnimationFrame that writes `textContent` and the direction class through refs, so the
 * headline moves on the very next frame instead of waiting for the 250ms React flush. React
 * renders this element once and never re-renders its text (it has no text children), so the two
 * paths can't fight. Each change re-triggers the background flash by alternating between two
 * identical keyframe classes (restarts the animation without forcing a layout).
 */
function LivePrice({ live, value, format }: { live: ContractFeed | null; value: number | null; format: (p: number) => string }) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const priceTextRef = useRef<HTMLSpanElement>(null);
  const flashRef = useRef<HTMLSpanElement>(null);
  const rafIdRef = useRef<number | null>(null);
  const shownRef = useRef<{ price: number | null; text: string; dir: PriceDir; flips: number }>({ price: null, text: "", dir: 0, flips: 0 });
  const formatRef = useRef(format);
  const valueRef = useRef(value);

  const paint = useCallback(() => {
    rafIdRef.current = null;
    const root = rootRef.current;
    const textEl = priceTextRef.current;
    const flash = flashRef.current;
    if (!root || !textEl || !flash) return;
    const price = live?.live().price ?? valueRef.current;
    const shown = shownRef.current;
    const text = price !== null && price > 0 ? formatRef.current(price) : "—";
    if (text !== shown.text) textEl.textContent = text;
    if (price !== shown.price && price !== null && shown.price !== null) {
      const dir: PriceDir = price > shown.price ? 1 : -1;
      if (dir !== shown.dir) {
        root.classList.remove(DIR_CLASS[shown.dir]);
        root.classList.add(DIR_CLASS[dir]);
      }
      shown.flips++;
      const alt = shown.flips % 2 ? "" : "-alt";
      flash.className = `pointer-events-none absolute -inset-x-1 -inset-y-0.5 ${dir > 0 ? "flash-gain" : "flash-loss"}${alt}`;
      shown.dir = dir;
      root.dataset.dir = String(dir);
    }
    if (price !== shown.price) root.dataset.price = price === null ? "" : String(price);
    shown.price = price;
    shown.text = text;
  }, [live]);

  const scheduleDraw = useCallback(() => {
    if (!rafIdRef.current) rafIdRef.current = requestAnimationFrame(paint);
  }, [paint]);

  // React-side changes (hydration, format precision) repaint too; the first paint is synchronous.
  useLayoutEffect(() => {
    formatRef.current = format;
    valueRef.current = value;
    shownRef.current.text = ""; // force the text write (precision may have changed)
    if (shownRef.current.price === null) paint();
    else scheduleDraw();
  }, [format, value, paint, scheduleDraw]);

  useEffect(() => {
    if (!live) return;
    const off = live.onTick(scheduleDraw);
    return () => {
      off();
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    };
  }, [live, scheduleDraw]);

  return (
    <span
      ref={rootRef}
      data-testid="drawer-price"
      data-dir="0"
      className="num relative block whitespace-nowrap text-lg font-semibold leading-none tracking-tight tabular-nums text-fg sm:text-2xl"
    >
      <span ref={flashRef} aria-hidden className="pointer-events-none absolute -inset-x-1 -inset-y-0.5" />
      <span ref={priceTextRef} className="relative" data-testid="drawer-price-text" />
    </span>
  );
}

/** One cell of the 2x2 metadata grid: short label on mobile, full label from sm up. */
function MetaCell({
  stat,
  short,
  long,
  value,
  tone,
}: {
  stat: string;
  short: string;
  long: string;
  value: string;
  tone?: string;
}) {
  return (
    <div data-stat={stat} className="whitespace-nowrap" title={`${long}: ${value}`}>
      <span className="mr-1 text-[9px] uppercase tracking-wider text-fg-3 sm:text-[9.5px]">
        <span className="sm:hidden">{short}</span>
        <span className="hidden sm:inline">{long}</span>
      </span>
      <span className={tone ?? "text-fg"}>{value}</span>
    </div>
  );
}

/**
 * Price + ticker strip. A single row at every width: the live price on the left and a 2x2
 * metadata grid (Mark / Index / Funding / 24h turnover) on the right. On mobile it stays
 * ≤ 44px tall and fits a 12-character sub-cent price at 360px. From sm up it gets more
 * padding, a larger price and full labels.
 */
function PriceStrip({
  ticker: t,
  priceScale,
  live,
  source,
  own,
}: {
  ticker: ContractTicker | null;
  priceScale: number | null;
  live: ContractFeed | null;
  source: HistorySource | null;
  own: Market;
}) {
  const fmt = useMemo(() => makePriceFormatter(t?.lastPrice ?? 0, priceScale), [t?.lastPrice, priceScale]);
  const change = t ? t.riseFallRate * 100 : null;
  // Mark, index and some funding rates are only known for MEXC's own coins.
  const funding = t && (own === "MEXC" || t.fundingRate !== 0) ? t.fundingRate * 100 : null;
  return (
    <div
      data-testid="drawer-price-row"
      className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5 full:col-span-2 sm:flex-row sm:items-center sm:justify-between sm:px-4 sm:py-2.5"
    >
      <div data-testid="drawer-price-block" className="shrink-0">
        <LivePrice live={live} value={t?.lastPrice ?? null} format={fmt} />
        <div
          className={cx(
            "num mt-px whitespace-nowrap text-[11px] leading-[12px] tabular-nums sm:mt-1",
            change === null ? "text-fg-3" : change >= 0 ? "text-gain" : "text-loss",
          )}
        >
          {fmtPct(change)} <span className="text-fg-3">24h</span>
        </div>
      </div>
      {source && <HistorySourceTag source={source} own={own} />}
      <div
        data-testid="drawer-stats-grid"
        className="num grid min-w-0 grid-cols-2 grid-rows-2 gap-x-2.5 gap-y-0.5 text-right text-[10px] leading-tight tabular-nums sm:gap-x-5 sm:gap-y-1 sm:text-[11px] full:grid-cols-4 full:grid-rows-1 full:gap-x-8 full:text-[12px]"
      >
        <MetaCell stat="mark" short="MRK" long="Mark" value={t && own === "MEXC" ? fmt(t.fairPrice) : "—"} />
        <MetaCell stat="index" short="IDX" long="Index" value={t && own === "MEXC" ? fmt(t.indexPrice) : "—"} />
        <MetaCell
          stat="funding"
          short="FND"
          long="Funding"
          value={funding === null ? "—" : fmtPct(funding, 4)}
          tone={funding === null || funding === 0 ? "text-fg" : funding > 0 ? "text-gain" : "text-loss"}
        />
        <MetaCell stat="turnover" short="24H" long="24h Vol" value={t ? fmtUsd1(t.amount24) : "—"} />
      </div>
    </div>
  );
}

/** Where the chart's history comes from; `own` is the exchange the coin belongs to. */
function historyTitle(source: HistorySource, own: Market): string {
  const live = MARKET_LABEL[own];
  if (source === "LIVE") return `No history available: the chart builds from ${live}'s live prices`;
  if (source === own) return `Chart history and live prices from ${live}`;
  return `${live} history unavailable: chart history from ${MARKET_LABEL[source]}, live prices from ${live}`;
}

/** 10px monospace tag naming where the drawer's history came from. Amber when running on live data only. */
function HistorySourceTag({ source, own }: { source: HistorySource; own: Market }) {
  const live = source === "LIVE";
  return (
    <span
      data-testid="hist-source"
      data-source={source}
      title={historyTitle(source, own)}
      className={cx(
        // On narrow phones the stats grid needs the room, so the tag steps aside.
        "hidden shrink-0 whitespace-nowrap rounded-[2px] border px-1 font-mono text-[10px] leading-[14px] tabular-nums min-[412px]:block",
        live ? "border-alert text-alert" : "border-line text-fg-3",
      )}
    >
      {live ? `${own} LIVE ONLY` : `HIST: ${source}`}
    </span>
  );
}

/** One-click copy of the contract symbol (moved here from the leaderboard rows). */
function CopySymbol({ symbol }: { symbol: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      data-testid="drawer-copy"
      aria-label={copied ? `Copied ${symbol}` : `Copy ${symbol}`}
      title={copied ? "Copied" : "Copy symbol"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(symbol);
          setCopied(true);
        } catch {
          /* clipboard unavailable (insecure context / permission denied) */
        }
      }}
      className={cx("inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px]", copied ? "text-gain" : "text-fg-3 hover:text-fg")}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <path d="M3 8.5l3 3 7-7" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
          <rect x="5" y="5" width="8.5" height="8.5" rx="1" />
          <path d="M10.5 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h2" />
        </svg>
      )}
    </button>
  );
}

/** Drawer cog: theme, shared alert volume (+ Long/Short audition), smoothing, background price, liquidation sources. */
function DrawerSettings() {
  const [theme, setTheme] = useThemeSetting();
  const { auditionVolume } = useAudioVolume();
  const [smooth, setSmooth] = useSmoothSetting();
  const [bgPrice, setBgPrice] = useBgPriceSetting();
  const audition = async (side: "LONG" | "SHORT") => {
    await unlockAudio(); // a click is a user gesture: also unlocks live pings
    // While muted, preview at the remembered level so the tone can still be heard.
    if (side === "LONG") playLongLiqPing(auditionVolume);
    else playShortLiqPing(auditionVolume);
  };
  return (
    <SettingsPopover label="Chart & drawer settings" testId="drawer-settings">
      <SettingsRow label="Theme">
        <SegmentedControl
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={themeOptions(theme)}
          compact
        />
      </SettingsRow>
      <SettingsDivider />
      <div className="px-2.5 pt-1 text-[9.5px] uppercase tracking-wider text-fg-3">Alert volume · liquidation pings</div>
      <VolumeControl />
      <SettingsRow label="Audition">
        <SettingsAction label="Play long liquidation ping (740 → 554 Hz)" testId="preview-long-ping" tone="liq-long" onClick={() => void audition("LONG")}>
          ▼ Long
        </SettingsAction>
        <SettingsAction label="Play short liquidation ping (880 → 1245 Hz)" testId="preview-short-ping" tone="liq-short" onClick={() => void audition("SHORT")}>
          ▲ Short
        </SettingsAction>
      </SettingsRow>
      <SettingsDivider />
      <SettingsRow label="Smoothing" hint="Gap-free Heikin-Ashi candles on 10S / 1S (prices stay exact)">
        <SettingsSwitch label="Candle smoothing" testId="set-smooth" checked={smooth} onChange={setSmooth} />
      </SettingsRow>
      <SettingsRow label="BG price" hint="Large live price watermark behind the candles">
        <SettingsSwitch label="Background price watermark" testId="set-bg-price" checked={bgPrice} onChange={setBgPrice} />
      </SettingsRow>
      <SettingsDivider />
      <DataSourcesSection testIdPrefix="drawer-src" />
    </SettingsPopover>
  );
}

/** Line under the drawer's top bar: green while the coin and its chart load, gold while the other timeframes are checked. */
function DrawerLoadingLine({ symbol, status }: { symbol: string; status: ContractSnapshot["status"] }) {
  const [tf] = useChartTimeframe();
  const [highlightsOn] = useFormationHighlightsSetting();
  const chart = useTfPending(symbol, tf, false);
  const others = useTfPending(symbol, tf, true);
  const loading = status === "loading" || (status === "ready" && chart);
  const scanning = status === "ready" && highlightsOn && others;
  return (
    <LoadingLine
      active={loading || scanning}
      label={loading ? "Loading contract" : "Checking timeframes for formations"}
      tone={scanning && !loading ? "gold" : "gain"}
    />
  );
}

/**
 * Contract Inspection Drawer. On desktop it has the right half of the page or, maximised, all of it,
 * and the boards stay live. In small windows it is a 520px slide-over, on phones the whole screen: there
 * the scanner and its Top 10 alerts are on hold while a coin is open.
 */
export function ContractDrawer({
  symbol,
  seed = null,
  onClose,
  onOpenContract,
}: {
  symbol: string;
  seed?: ContractSeed | null;
  onClose: () => void;
  onOpenContract: (symbol: string) => void;
}) {
  const [feed, liveFeed] = useContractFeed(symbol, seed);
  const [lookup, setLookup] = useState("");
  const { view, toggle } = useCoinView();
  const closeRef = useRef<HTMLButtonElement>(null);
  // Liquidation pings only fire for events received after this moment. The drawer is keyed by
  // symbol, so switching contracts remounts it and re-arms the guard.
  const drawerOpenedAtRef = useRef(0);
  useEffect(() => {
    drawerOpenedAtRef.current = Date.now();
  }, []);

  // Where the drawer covers the boards (phones, maximised) they can't be reached by keyboard or screen
  // reader, or scrolled. Before the next effect: closing has to lift this before focus goes back.
  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const phone = window.matchMedia("(max-width: 639.9px)");
    const behind = [...(rootRef.current?.parentElement?.children ?? [])].filter((el) => el !== rootRef.current) as HTMLElement[];
    const cover = () => behind.forEach((el) => (el.inert = view === "full" || phone.matches));
    cover();
    phone.addEventListener("change", cover);
    if (view === "full") document.documentElement.style.overflow = "hidden";
    return () => {
      phone.removeEventListener("change", cover);
      behind.forEach((el) => (el.inert = false));
      document.documentElement.style.overflow = "";
    };
  }, [view]);

  // Move focus into the drawer on open, and give it back to the trigger on close.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => prev?.focus({ preventScroll: true });
  }, []);

  const wsOk = feed.ws === "open";
  const venue = coinVenue(symbol);

  return (
    <aside
      ref={rootRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby="drawer-title"
      data-testid="contract-drawer"
      data-view={view}
      className={cx("drawer-enter fixed flex flex-col border-line bg-panel", COIN_VIEW_CLASS[view])}
    >
      {/* Swiping over the bar must not scroll the boards behind it. */}
      <header className="relative flex h-[44px] shrink-0 touch-none items-center gap-2 border-b border-line px-2 sm:px-3">
        <h2 id="drawer-title" className="num truncate text-[13px] font-semibold" data-testid="drawer-symbol">
          {coinName(symbol)}
          <span className="hidden font-normal text-fg-3 min-[400px]:inline">_USDT</span>
        </h2>
        <StarButton symbol={symbol} className="-mx-1 h-8 w-7 shrink-0" />
        <CopySymbol symbol={`${coinName(symbol)}_USDT`} />
        {/* "Perp" yields its slot to the lookup on narrow screens. */}
        <span className="hidden sm:contents">
          <Badge>{venue ? MARKET_LABEL[venue] : "Perp"}</Badge>
        </span>
        {feed.status !== "error" && (
          <span
            className={cx("h-1.5 w-1.5 shrink-0", wsOk ? "bg-gain" : "blink bg-alert")}
            title={`${MARKET_LABEL[venue ?? "MEXC"]} stream: ${feed.ws}`}
            aria-label={`${MARKET_LABEL[venue ?? "MEXC"]} stream ${feed.ws}`}
          />
        )}
        {/* Jump straight to another contract; the drawer swaps coins and Close returns to the boards. */}
        <ContractLookup
          query={lookup}
          onQuery={setLookup}
          onOpenContract={onOpenContract}
          focused
          menuAlign="container"
          placeholder="Search"
          className="min-w-[4.5rem] flex-1 sm:max-w-[11rem]"
        />
        {/* To the right edge, whatever width the lookup leaves. */}
        <span aria-hidden className="ml-auto" />
        <DrawerSettings />
        {view !== "sheet" && (
          <button
            type="button"
            onClick={toggle}
            aria-label={view === "full" ? "Show next to the coin lists" : "Use the whole page"}
            title={view === "full" ? "Half page, next to the coin lists" : "Whole page"}
            data-testid="drawer-maximise"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[3px] border border-line text-fg-2 hover:text-fg"
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.4">
              {view === "full" ? <path d="M2.5 2.5h11v11h-11zM8 2.5v11" /> : <path d="M9.5 2.5h4v4M6.500 13.500h-4v-4M13.500 2.500L9 7M2.500 13.500L7 9" />}
            </svg>
          </button>
        )}
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label="Close inspection drawer (Esc)"
          title="Close (Esc)"
          data-testid="drawer-close"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[3px] border border-line text-fg-2 hover:text-fg"
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
          </svg>
        </button>
        <DrawerLoadingLine symbol={symbol} status={feed.status} />
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {feed.status === "error" ? (
          <div role="alert" className="m-3 border border-line bg-loss-tint px-3 py-3 text-[12px] text-loss" data-testid="drawer-error">
            <div className="font-semibold">{feed.error?.status === 404 ? "Contract not found" : "Could not load contract"}</div>
            <div className="mt-0.5 text-fg-2">{feed.error?.message}</div>
          </div>
        ) : (
          // Mounted only for a valid contract, so a 404 never opens liquidation sockets.
          <ErrorBoundary
            resetKey={symbol}
            fallback={(reset) => (
              <div role="alert" className="m-3 border border-line px-3 py-3 text-[12px] text-fg-2" data-testid="drawer-crash">
                <div className="font-semibold text-fg">This panel hit unexpected data and was paused.</div>
                <button type="button" onClick={reset} className="mt-2 rounded-[3px] border border-line px-2 py-1 text-[11px] hover:text-fg">
                  Retry
                </button>
              </div>
            )}
          >
            <InspectorBody view={view} symbol={symbol} feed={feed} live={liveFeed} drawerOpenedAtRef={drawerOpenedAtRef} />
          </ErrorBoundary>
        )}
      </div>
    </aside>
  );
}

function InspectorBody({
  view,
  symbol,
  feed,
  live,
  drawerOpenedAtRef,
}: {
  view: CoinView;
  symbol: string;
  feed: ContractSnapshot;
  live: ContractFeed;
  drawerOpenedAtRef: RefObject<number>;
}) {
  const { volume } = useAudioVolume();
  const [liqOverlay] = useLiqOverlaySetting();
  const [smooth] = useSmoothSetting();
  const [bgPrice] = useBgPriceSetting();
  const [formationsOn] = useChartFormationsSetting();
  const [macdOn] = useMacdSetting();
  const { active: overlays } = useOverlays();
  const [tf, setTf] = useChartTimeframe();
  const { enabled: sources } = useFeedSources();
  const liqs = useCrossExchangeLiquidations(symbol, feed.detail?.baseCoin, {
    enabled: feed.status === "ready",
    sources,
    volume,
    drawerOpenedAtRef,
  });
  const subMinute = isSubMinute(tf);
  const tfData = useTfCandles(symbol, subMinute ? "1m" : tf, live, {
    contractSize: feed.detail?.contractSize ?? null,
    priceHint: feed.ticker?.lastPrice ?? null,
  });
  const [highlightsOn] = useFormationHighlightsSetting();
  const highlights = useFormationHighlights(symbol, tf, highlightsOn && feed.status === "ready", live, feed.min1, {
    contractSize: feed.detail?.contractSize ?? null,
    priceHint: feed.ticker?.lastPrice ?? null,
  });
  const tfOptions = useMemo(
    () =>
      TF_OPTIONS.map((o) => {
        const f = highlights[o.value];
        if (!f) return o;
        const state = f.brokeOut ? `broke out ${f.brokeOut === "UP" ? "upwards" : "downwards"}` : "not broken out";
        return { ...o, highlight: `${f.pattern.toLowerCase()}, ${state}`, faded: f.brokeOut !== null };
      }),
    [highlights],
  );
  const tfCandles =
    tf === "1m" ? feed.min1 : tf === "10s" ? feed.sec10 : tf === "1s" ? feed.sec1 : (tfData.series?.candles ?? EMPTY_CANDLES);

  // Flow bias + formation: math runs on its own 250ms cadence, never inside a frame or a render.
  // Both follow the selected timeframe.
  const { bias, formation } = useThrottledBias({
    timeframe: tf,
    min1: feed.min1,
    tfCandles,
    tfSeries: tfData.series,
    deals: feed.deals,
    latestPrice: feed.ticker?.lastPrice ?? feed.min1[feed.min1.length - 1]?.c ?? 0,
    amount24: feed.ticker?.amount24 ?? 0,
    shortLiqUsd15m: liqs.shortLiqUsd15m,
    longLiqUsd15m: liqs.longLiqUsd15m,
    liqVwap15m: liqs.liqVwap15m,
    liqEvents: liqs.history,
  });
  const allAlerts = usePriceAlerts();
  const alerts = useMemo(() => allAlerts.filter((a) => a.symbol === symbol), [allAlerts, symbol]);
  const chartTf = tf === "1m" ? "1M" : tf === "10s" ? "10S" : tf === "1s" ? "1S" : "TF";

  // Same decimals as the price strip, so the watermark matches the headline price exactly.
  const chartFmt = useMemo(
    () => makePriceFormatter(feed.ticker?.lastPrice ?? 0, feed.detail?.priceScale ?? null),
    [feed.ticker?.lastPrice, feed.detail?.priceScale],
  );
  // The LIQ bias component is "live" once any liquidation source is connected, or if none is going to be.
  const liqReady = liqs.enabled.some((id) => liqs.status[id] === "open") || liqs.enabled.every((id) => liqs.status[id] === "closed");

  return (
    // Whole page: the chart on the left, everything else in a column on the right.
    <div className="full:grid full:min-h-full full:grid-cols-[minmax(0,1fr)_clamp(340px,27vw,440px)] full:grid-rows-[auto_auto_auto_1fr]">
      {/* Price + 2x2 ticker strip (single row at all widths) */}
      <PriceStrip ticker={feed.ticker} priceScale={feed.detail?.priceScale ?? null} live={live} source={feed.source ?? null} own={coinVenue(symbol) ?? "MEXC"} />

      {/* Bias */}
      <div className="border-b border-line px-2 pb-3 pt-2.5 sm:px-3 full:col-start-2 full:border-l">
        <DirectionalBiasBar bias={bias} liqReady={liqReady} pending={bias.timeframe !== tf || !tfCandles.length} />
      </div>
      {formationsOn && (
        <FormationStrip
          formation={formation}
          tf={tf}
          loading={tfData.status === "loading"}
          unavailable={tfData.status === "error"}
          format={chartFmt}
        />
      )}

      {/* Chart: the toolbar (zoom, timeframes) is rendered by MicroChart */}
      <div className="border-b border-line px-2 py-2 sm:px-3 full:sticky full:top-0 full:col-start-1 full:row-span-3 full:row-start-2 full:self-start full:border-b-0">
        <MicroChart
          size={view}
          candles={tfCandles}
          timeframe={chartTf}
          tfIntervalMs={CHART_TF_MS[tf]}
          formation={formationsOn && formation && bias.timeframe === tf ? formation : null}
          timeframeControl={<SegmentedControl label="Chart and flow bias timeframe" value={tf} onChange={setTf} options={tfOptions} mono dense />}
          livePrice={feed.ticker?.lastPrice ?? null}
          formatPrice={chartFmt}
          bgPrice={bgPrice}
          smooth={smooth}
          macd={macdOn}
          overlays={overlays}
          indicators={<IndicatorsPanel />}
          liqOverlay={liqOverlay}
          liquidations={liqs.history}
          live={live}
          alerts={alerts}
          onAddAlert={(price, text) => {
            const now = live.live();
            addAlert(symbol, price, text, now.price, now.priceAt);
          }}
          emptyLabel={
            feed.status === "loading"
              ? `Loading ${symbol}…`
              : chartTf === "TF"
                ? tfData.status === "error"
                  ? `No ${tfLabel(tf)} history`
                  : `Loading ${tfLabel(tf)} candles…`
                : chartTf === "1M"
                  ? "No candles"
                  : "Waiting for trades…"
          }
        />
        <AlertChips symbol={symbol} all={allAlerts} />
      </div>

      {/* Liquidations */}
      <div className="px-2 py-2 sm:px-3 full:col-start-2 full:border-l full:border-line">
        <LiquidationsPanel snap={liqs} onOpenSources={() => openSettings("drawer-settings", "sources")} />
      </div>
    </div>
  );
}

/** This coin's alerts, and on request (or at the limit, to make room) those of other coins. A click deletes one. */
function AlertChips({ symbol, all }: { symbol: string; all: readonly PriceAlert[] }) {
  const [others, setOthers] = useState(false);
  if (all.length === 0) return null;
  const full = all.length >= MAX_ALERTS;
  const elsewhere = all.filter((a) => a.symbol !== symbol);
  const remove = (id: string, row: HTMLElement | null) => {
    removeAlert(id);
    // The focused chip is gone: keep the keyboard on the next one, or on the chart.
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const next = (row?.isConnected && row.querySelector("button")) || document.querySelector<HTMLElement>("canvas[data-chart-timeframe]");
      next?.focus({ preventScroll: true });
    });
  };
  const chip = "inline-flex h-6 items-center gap-1.5 rounded-[3px] border border-line px-2 hover:border-line-strong hover:bg-row-hover";
  const chips = (list: readonly PriceAlert[]) =>
    list.map((a) => {
      const coin = a.symbol === symbol ? "" : coinName(a.symbol);
      return (
        <button
          key={a.id}
          type="button"
          onClick={(e) => remove(a.id, e.currentTarget.parentElement)}
          aria-label={`Delete the ${coin && `${coin} `}alert at ${a.text}`}
          title="Delete this alert"
          className={cx(chip, "text-alert")}
        >
          {coin && <span className="text-fg">{coin}</span>}
          {a.text}{" "}
          <span aria-hidden className="text-fg-2">
            ×
          </span>
        </button>
      );
    });
  return (
    <div className="num mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="price-alerts">
      <span className="text-[9.5px] uppercase tracking-wider text-fg-3">{full ? `Alerts: ${MAX_ALERTS} max, delete one to add another` : "Alerts"}</span>
      {chips(all.filter((a) => a.symbol === symbol))}
      {elsewhere.length > 0 && !full && (
        <button type="button" aria-expanded={others} onClick={() => setOthers(!others)} className={cx(chip, "text-fg-2")} data-testid="alerts-elsewhere">
          {others ? "Hide other coins" : `${elsewhere.length} on other coins`}
        </button>
      )}
      {(others || full) && chips(elsewhere)}
    </div>
  );
}

interface BiasInputs {
  timeframe: ChartTf;
  min1: readonly Candle[];
  /** Candles of the timeframe. Patched in place by live ticks. */
  tfCandles: readonly Candle[];
  /** Cache entry identity: changes when the series is (re)loaded. */
  tfSeries: unknown;
  liqEvents: readonly BiasLiq[];
  deals: readonly Trade[];
  latestPrice: number;
  amount24: number;
  shortLiqUsd15m: number;
  longLiqUsd15m: number;
  liqVwap15m: number;
}

const BIAS_MS = 250;

/** Rolling 15-minute window of the deal log (REST history + live push.deal, intent fields kept). */
function biasFrom(i: BiasInputs): BiasResult {
  const lastDeal = i.deals.length ? i.deals[i.deals.length - 1].t : 0;
  const lastCandle = i.min1.length ? i.min1[i.min1.length - 1].t + 59_999 : 0;
  // Window end = newest known event, not the wall clock, so the result is reproducible.
  const from = Math.max(lastDeal, lastCandle) - 900_000;
  const deals: BiasDeal[] = [];
  for (const d of i.deals) {
    if (d.t >= from) deals.push({ price: d.p, vol: d.v, side: d.T === 2 ? 2 : 1, openFlag: d.O, timestampMs: d.t });
  }
  return calculateBiasScore({
    timeframe: i.timeframe,
    tfCandles: i.tfCandles,
    liqEvents: i.liqEvents,
    candles: i.min1,
    deals,
    latestPrice: i.latestPrice,
    amount24: i.amount24,
    shortLiqUsd15m: i.shortLiqUsd15m,
    longLiqUsd15m: i.longLiqUsd15m,
    liqVwap15m: i.liqVwap15m,
  });
}

interface BiasOutput {
  bias: BiasResult;
  formation: Formation | null;
}

function evaluate(i: BiasInputs): BiasOutput {
  const bias = biasFrom(i);
  const c = i.tfCandles;
  // 10s / 1s candles are too noisy (and often flat) for pattern detection.
  const formation = !isSubMinute(i.timeframe) && c.length >= 10 ? detectChartFormation(c, bias, averageTrueRange(c, 14), { intervalMs: CHART_TF_MS[i.timeframe], currentPrice: i.latestPrice }) : null;
  return { bias, formation };
}

const sameInputs = (a: BiasInputs, b: BiasInputs) =>
  a.timeframe === b.timeframe &&
  a.tfCandles === b.tfCandles &&
  a.tfSeries === b.tfSeries &&
  a.liqEvents === b.liqEvents &&
  a.min1 === b.min1 &&
  a.deals === b.deals &&
  a.latestPrice === b.latestPrice &&
  a.amount24 === b.amount24 &&
  a.shortLiqUsd15m === b.shortLiqUsd15m &&
  a.longLiqUsd15m === b.longLiqUsd15m &&
  a.liqVwap15m === b.liqVwap15m;

/**
 * calculateBiasScore on a fixed 250ms interval (and once on mount), decoupled from rendering: the
 * latest inputs are parked in a ref and the score is only recomputed when one of them changed.
 */
function useThrottledBias(inputs: BiasInputs): BiasOutput {
  const [out, setOut] = useState(() => evaluate(inputs));
  const latestRef = useRef(inputs);
  const usedRef = useRef(inputs);
  useLayoutEffect(() => {
    latestRef.current = inputs;
  });
  useEffect(() => {
    const id = setInterval(() => {
      const cur = latestRef.current;
      if (sameInputs(cur, usedRef.current)) return;
      usedRef.current = cur;
      setOut(evaluate(cur));
    }, BIAS_MS);
    return () => clearInterval(id);
  }, []);
  // A timeframe switch is applied on the next frame, not the next 250ms tick.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const cur = latestRef.current;
      usedRef.current = cur;
      setOut(evaluate(cur));
    });
    return () => cancelAnimationFrame(id);
  }, [inputs.timeframe, inputs.tfSeries]);
  return out;
}

/**
 * 28px hairline row under the bias gauge: pattern + confidence, the bias-weighted estimate, and
 * trigger / target prices. Muted "no active formation" line otherwise.
 */
function FormationStrip({
  formation: f,
  tf,
  loading,
  unavailable,
  format,
}: {
  formation: Formation | null;
  tf: ChartTf;
  loading: boolean;
  unavailable: boolean;
  format: (p: number) => string;
}) {
  const bull = f?.direction === "BULLISH";
  return (
    <div
      data-testid="formation-strip"
      data-pattern={f?.pattern ?? ""}
      data-direction={f?.direction ?? ""}
      data-confidence={f?.confidence ?? ""}
      data-broke-out={f?.brokeOut ?? ""}
      data-target-pct={f?.estimate ? f.targetPct.toFixed(2) : ""}
      className="num flex h-[28px] items-center gap-x-3 overflow-hidden whitespace-nowrap border-b border-line px-2 font-mono text-[11px] tabular-nums sm:px-3 full:col-start-2 full:border-l"
      title={
        f?.brokeOut
          ? `${f.pattern} on ${tfLabel(tf)}: price has left the pattern ${f.brokeOut === "UP" ? "upwards" : "downwards"}.`
          : f
          ? `${f.pattern} on ${tfLabel(tf)} (${f.classical.toLowerCase()} pattern; flow bias sets the side when |net| ≥ 5). ${f.estimate ? `Trigger ${format(f.trigger)}, target ${format(f.target)}, invalid ${format(f.invalid)}.` : "Too volatile for a sensible target."}`
          : undefined
      }
    >
      {f?.brokeOut ? (
        <>
          <span className="min-w-0 truncate font-semibold text-fg" data-testid="formation-name">
            {f.pattern}
          </span>
          <span className={cx("shrink-0 font-semibold", f.brokeOut === "UP" ? "text-gain" : "text-loss")} data-testid="formation-broke">
            BROKE OUT {f.brokeOut === "UP" ? "↑" : "↓"}
          </span>
        </>
      ) : f ? (
        <>
          <span className="min-w-0 truncate font-semibold text-fg" data-testid="formation-name">
            {f.pattern} · {f.confidence}
          </span>
          <span className={cx("shrink-0 font-semibold", bull ? "text-gain" : "text-loss")} data-testid="formation-est">
            EST {bull ? "BULL" : "BEAR"} {f.estimate && fmtPct(f.targetPct)}
          </span>
          {f.estimate && (
            <>
              <span className="ml-auto hidden shrink-0 text-fg-3 min-[380px]:inline">
                TRG <span className="text-fg">{format(f.trigger)}</span>
              </span>
              <span className="shrink-0 text-fg-3">
                TGT <span className="text-fg">{format(f.target)}</span>
              </span>
            </>
          )}
        </>
      ) : (
        <span className="text-fg-3" data-testid="formation-none">
          {loading ? `LOADING ${tfLabel(tf)} CANDLES…` : unavailable ? `NO ${tfLabel(tf)} HISTORY` : isSubMinute(tf) ? "FORMATIONS START AT 1M" : `NO ACTIVE FORMATION ON ${tfLabel(tf)}`}
        </span>
      )}
    </div>
  );
}
