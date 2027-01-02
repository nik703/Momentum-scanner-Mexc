"use client";

import { useCallback, useMemo } from "react";
import { BREAKOUT_TFS_KEY, BREAKOUT_TFS, parseBreakoutTfs, type BreakoutTf } from "@/lib/breakoutAlerts";
import { chosenMarkets, MARKETS, MARKETS_KEY, parseMarkets, type Market, type MarketMode } from "@/lib/coinId";
import { parseOverlayParams, type ActiveOverlays, type OverlayId } from "@/lib/indicators";
import { isSourceId, SOURCE_IDS, type SourceId } from "@/lib/liqSources";
import { safeJsonParse } from "@/lib/sanitize";
import { CHART_TIMEFRAMES, DEFAULT_BIAS_TF, type ChartTf } from "@/lib/timeframes";
import { usePersistentRaw, usePersistentState } from "./usePersistentState";

/**
 * Every user-facing toggle, persisted in localStorage. They are shared stores, so the main-page
 * cog, the drawer cog and the chart all see the same value instantly.
 */
export const THEMES = ["dark", "light", "terminal"] as const;
export type Theme = (typeof THEMES)[number];
const THEME_LABEL: Record<Theme, string> = { dark: "Dark", light: "Light", terminal: "Terminal" };
/** Choices for the settings. The terminal look is a secret: only listed while it is on. */
export const themeOptions = (now: Theme) => THEMES.filter((t) => t !== "terminal" || now === t).map((t) => ({ value: t, label: THEME_LABEL[t] }));
const BOOL = ["true", "false"] as const;

export function useThemeSetting() {
  return usePersistentState<Theme>("mx-theme", "dark", THEMES);
}

/* ------------------------------------------------------------------ */
/* Leaderboard rows: a typed 20..50 count shared by Top Gainers and Top Losers */
/* ------------------------------------------------------------------ */
export const LEADERBOARD_LIMIT_KEY = "mexc_leaderboard_limit";
export const LEADERBOARD_MIN = 20;
export const LEADERBOARD_MAX = 50;
export const LEADERBOARD_DEFAULT = 25;
const LEGACY_LIMIT_KEY = "mx-limit"; // old Top 25 / Top 50 / All selector

/** Integer in [20, 50]. Non-numeric input -> `fallback` (default 25). Fractions are truncated. */
export function clampLeaderboardLimit(v: unknown, fallback = LEADERBOARD_DEFAULT): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && v.length <= 12 ? Number(v.trim()) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(LEADERBOARD_MAX, Math.max(LEADERBOARD_MIN, Math.trunc(n)));
}

/** Stored value -> rows. Missing or junk -> 25; out-of-range values are clamped. */
export function parseLeaderboardLimit(raw: string | null): number {
  return raw === null ? LEADERBOARD_DEFAULT : clampLeaderboardLimit(raw);
}

export function useLeaderboardLimit(): [number, (v: number) => void] {
  const [raw, setRaw] = usePersistentRaw(LEADERBOARD_LIMIT_KEY);
  const limit = parseLeaderboardLimit(raw);
  const set = useCallback((v: number) => setRaw(String(clampLeaderboardLimit(v, limit))), [setRaw, limit]);
  return [limit, set];
}

/** One-time carry-over from the old selector: "50" and "All" -> 50, "25" -> 25. */
export function migrateLegacyLeaderboardLimit(): void {
  try {
    const ls = window.localStorage;
    if (ls.getItem(LEADERBOARD_LIMIT_KEY) !== null) return;
    const old = ls.getItem(LEGACY_LIMIT_KEY);
    if (old === "50" || old === "all") ls.setItem(LEADERBOARD_LIMIT_KEY, "50");
    else if (old === "25") ls.setItem(LEADERBOARD_LIMIT_KEY, "25");
    if (old !== null) ls.removeItem(LEGACY_LIMIT_KEY);
  } catch {
    /* storage blocked */
  }
}

/* ------------------------------------------------------------------ */
/* Audio volume: one level shared by both cogs, all pings and auditions */
/* ------------------------------------------------------------------ */
export const DEFAULT_VOLUME = 75;
const VOLUME_VALUES = Array.from({ length: 101 }, (_, i) => String(i)) as readonly string[];
const PREV_VALUES = VOLUME_VALUES.slice(1);
const VOLUME_KEY = "mexc_audio_volume";
const PREV_VOLUME_KEY = "mexc_audio_prev_volume";

const clampVol = (v: number) => Math.min(100, Math.max(0, Math.round(Number.isFinite(v) ? v : 0)));

export interface AudioVolume {
  /** 0..100. 0 = muted. */
  volume: number;
  /** Last non-zero volume (1..100), restored by unmute. */
  prevVolume: number;
  /** Sets the volume. Any value > 0 also becomes the remembered unmute level. */
  setVolume: (v: number) => void;
  /** Mute (remembering the level) or unmute (restoring it, or 75). */
  toggleMute: () => void;
  /** Level for Test / Long / Short previews: the current volume, or the remembered one when muted. */
  auditionVolume: number;
}

export function useAudioVolume(): AudioVolume {
  const [vRaw, setVRaw] = usePersistentState(VOLUME_KEY, String(DEFAULT_VOLUME), VOLUME_VALUES);
  const [pRaw, setPRaw] = usePersistentState(PREV_VOLUME_KEY, String(DEFAULT_VOLUME), PREV_VALUES);
  const volume = Number(vRaw);
  const prevVolume = Number(pRaw);
  const setVolume = (v: number) => {
    const c = clampVol(v);
    setVRaw(String(c));
    if (c > 0) setPRaw(String(c));
  };
  const toggleMute = () => {
    if (volume > 0) {
      setPRaw(String(volume));
      setVRaw("0");
    } else {
      setVRaw(String(prevVolume > 0 ? prevVolume : DEFAULT_VOLUME));
    }
  };
  return { volume, prevVolume, setVolume, toggleMute, auditionVolume: volume > 0 ? volume : prevVolume || 50 };
}

/**
 * One-time migration from the old ON/OFF switches. Someone who explicitly turned the Top 10 ping
 * OFF (and never enabled liquidation pings) starts muted, with 75 remembered for unmute.
 * Everyone else gets the default volume.
 */
export function migrateLegacyAudio(): void {
  try {
    const ls = window.localStorage;
    if (ls.getItem(VOLUME_KEY) !== null) return;
    if (ls.getItem("mx-ping") === "off" && ls.getItem("mexc_liq_ping") !== "on") {
      ls.setItem(VOLUME_KEY, "0");
      ls.setItem(PREV_VOLUME_KEY, String(DEFAULT_VOLUME));
    }
  } catch {
    /* storage blocked */
  }
}

function useBoolSetting(key: string, defaultOn: boolean): [boolean, (v: boolean) => void] {
  const [v, set] = usePersistentState(key, defaultOn ? "true" : "false", BOOL);
  return [v === "true", (b: boolean) => set(b ? "true" : "false")];
}

/** Liquidation bars drawn over the chart's volume bars. Default ON. */
export const useLiqOverlaySetting = () => useBoolSetting("mexc_chart_liq_overlay", true);
/** Smoothed (gap-free Heikin-Ashi) 10S/1S candles. Default ON. */
export const useSmoothSetting = () => useBoolSetting("mexc_chart_smooth", true);
/** Large background price watermark behind the candles. Default ON. */
export const useBgPriceSetting = () => useBoolSetting("mexc_chart_bg_price", true);
/** Detected chart formation (rails, pivots, breakout projection) drawn on the canvas. Default ON. */
export const CHART_FORMATIONS_KEY = "mexc_chart_formations";
export const useChartFormationsSetting = () => useBoolSetting(CHART_FORMATIONS_KEY, true);

/** No live prices for the boards, only their refresh about once a minute. Default OFF. */
export const useDataSaver = () => useBoolSetting("mexc_data_saver", false);

/** Small extras on the main page. Default ON. */
export const useSeasonalThemes = () => useBoolSetting("mexc_seasonal", true);
export const useMarketMood = () => useBoolSetting("mexc_mood", true);
export const useBigMoveSweep = () => useBoolSetting("mexc_big_move", true);

/** MACD strip under the volume bars, with divergences. Default OFF. */
export const useMacdSetting = () => useBoolSetting("mexc_chart_macd", false);

/** EMA, SMA and Bollinger Bands over the candles. Default OFF. */
export function useOverlays() {
  const [ema, setEma] = useBoolSetting("mexc_ind_ema", false);
  const [sma, setSma] = useBoolSetting("mexc_ind_sma", false);
  const [bb, setBb] = useBoolSetting("mexc_ind_bb", false);
  const [emaRaw, setEmaRaw] = usePersistentRaw("mexc_ind_ema_len");
  const [smaRaw, setSmaRaw] = usePersistentRaw("mexc_ind_sma_len");
  const [bbRaw, setBbRaw] = usePersistentRaw("mexc_ind_bb_len");
  const active = useMemo<ActiveOverlays>(
    () => ({
      ...(ema && { ema: parseOverlayParams("ema", emaRaw) }),
      ...(sma && { sma: parseOverlayParams("sma", smaRaw) }),
      ...(bb && { bb: parseOverlayParams("bb", bbRaw) }),
    }),
    [ema, sma, bb, emaRaw, smaRaw, bbRaw],
  );
  const switches = { ema: setEma, sma: setSma, bb: setBb };
  const raws = { ema: setEmaRaw, sma: setSmaRaw, bb: setBbRaw };
  return {
    active,
    toggle: (id: OverlayId, on: boolean) => switches[id](on),
    setParams: (id: OverlayId, v: readonly number[]) => raws[id](JSON.stringify(v)),
  };
}

/** Breakout alerts for starred coins: the chosen timeframes (none = off, the default). */
export function useBreakoutTfs() {
  const [raw, setRaw] = usePersistentRaw(BREAKOUT_TFS_KEY);
  const tfs = parseBreakoutTfs(raw);
  return {
    tfs,
    raw: tfs.join(),
    toggle: (t: BreakoutTf) => setRaw(BREAKOUT_TFS.filter((x) => (x === t) !== tfs.includes(x)).join()),
  };
}

/** Exchanges the boards list coins from. Default: all. */
export function useMarkets() {
  const [raw, setRaw] = usePersistentRaw(MARKETS_KEY);
  const choice = useMemo(() => parseMarkets(raw), [raw]);
  return {
    choice,
    chosen: chosenMarkets(choice),
    setMode: (mode: MarketMode) => setRaw(JSON.stringify({ ...choice, mode })),
    /** Toggles an exchange of "several" (the last one stays), or chooses the one of "one". */
    pick: (m: Market) => {
      if (choice.mode === "one") return setRaw(JSON.stringify({ ...choice, one: m }));
      const several = MARKETS.filter((x) => (x === m) !== choice.several.includes(x));
      if (several.length) setRaw(JSON.stringify({ ...choice, several }));
    },
  };
}

/** Gold timeframe buttons where an unbroken formation is found. Off also stops the background checks. Default ON. */
export const useFormationHighlightsSetting = () => useBoolSetting("mexc_formation_highlights", true);

/** Drawer timeframe: chart, flow bias and formations (buttons above the chart). Default 15m; junk storage falls back to it. */
export const BIAS_TF_KEY = "mexc_bias_timeframe";
export function useChartTimeframe(): [ChartTf, (v: ChartTf) => void] {
  return usePersistentState<ChartTf>(BIAS_TF_KEY, DEFAULT_BIAS_TF, CHART_TIMEFRAMES);
}

/* ------------------------------------------------------------------ */
/* Cross-exchange data sources                                         */
/* ------------------------------------------------------------------ */

/** v3: the 8 forced-liquidation sources (v2 also held a taker-flow source, now removed). */
export const FEED_SOURCES_KEY = "mexc_liq_sources_v3";
const MAX_SOURCES_RAW = 512;

/**
 * Enabled source ids from the stored JSON array. Missing, corrupt or wrong-typed storage -> all 8
 * ON (the default). Unknown ids are dropped, order is canonical, an explicit [] means "None".
 */
export function parseFeedSources(raw: string | null): SourceId[] {
  if (raw === null || raw.length > MAX_SOURCES_RAW) return [...SOURCE_IDS];
  const v = safeJsonParse(raw, MAX_SOURCES_RAW);
  if (!Array.isArray(v)) return [...SOURCE_IDS];
  const set = new Set(v.filter(isSourceId));
  return SOURCE_IDS.filter((id) => set.has(id));
}

/** Shared by both Settings cogs and the drawer's feed: toggling anywhere applies everywhere. */
export function useFeedSources() {
  const [raw, setRaw] = usePersistentRaw(FEED_SOURCES_KEY);
  const enabled = useMemo(() => parseFeedSources(raw), [raw]);
  const write = useCallback((ids: readonly SourceId[]) => setRaw(JSON.stringify(SOURCE_IDS.filter((id) => ids.includes(id)))), [setRaw]);
  const toggle = useCallback(
    (id: SourceId, on: boolean) => write(on ? [...enabled, id] : enabled.filter((x) => x !== id)),
    [enabled, write],
  );
  return {
    enabled,
    isOn: (id: SourceId) => enabled.includes(id),
    toggle,
    setAll: () => write(SOURCE_IDS),
    setNone: () => write([]),
  };
}
