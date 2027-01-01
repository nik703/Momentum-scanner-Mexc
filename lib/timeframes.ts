import type { ContractKline } from "./types.ts";

/**
 * Bias / formation timeframes for the Contract Inspection Drawer, and how each one maps onto the
 * MEXC kline API and the four REST fallback venues.
 *
 * MEXC has no native 3m or 12h interval: 3m is 900 × Min1 folded 3:1 and 12h is 900 × Hour4 folded
 * 3:1, both into ~300 candles aligned to UTC multiples of the target interval. Gate.io has neither
 * either and is folded the same way.
 */
export const BIAS_TIMEFRAMES = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "12h", "1d", "1w"] as const;
export type BiasTimeframe = (typeof BIAS_TIMEFRAMES)[number];
export const DEFAULT_BIAS_TF: BiasTimeframe = "15m";

export const isBiasTimeframe = (v: unknown): v is BiasTimeframe =>
  typeof v === "string" && (BIAS_TIMEFRAMES as readonly string[]).includes(v);

const MIN = 60_000;
export const TF_MS: Record<BiasTimeframe, number> = {
  "1m": MIN,
  "3m": 3 * MIN,
  "5m": 5 * MIN,
  "15m": 15 * MIN,
  "30m": 30 * MIN,
  "1h": 60 * MIN,
  "4h": 240 * MIN,
  "12h": 720 * MIN,
  "1d": 1440 * MIN,
  "1w": 10_080 * MIN,
};

/**
 * Every timeframe the drawer offers, in button order. 10s and 1s have no exchange candles: they are
 * built from trades by the live feed.
 */
export const CHART_TIMEFRAMES = ["1w", "1d", "12h", "4h", "1h", "30m", "15m", "5m", "3m", "1m", "10s", "1s"] as const;
export type ChartTf = BiasTimeframe | "10s" | "1s";
export const CHART_TF_MS: Record<ChartTf, number> = { ...TF_MS, "10s": 10_000, "1s": 1_000 };
export const isSubMinute = (tf: ChartTf): tf is "10s" | "1s" => tf === "10s" || tf === "1s";

/** Timeframes up to 15m go stale quickly, so their candles are cached for less time. */
export const isShortTimeframe = (tf: BiasTimeframe): boolean => TF_MS[tf] <= TF_MS["15m"];

/** Candles returned per timeframe: a 200-candle average needs far more than the chart shows at once. */
export const TF_CANDLES = 300;

export interface VenueInterval {
  /** Interval string the venue expects. */
  interval: string;
  /** Source candles per output candle (1 = native). */
  fold: number;
}

const native = (interval: string): VenueInterval => ({ interval, fold: 1 });
const folded = (interval: string): VenueInterval => ({ interval, fold: 3 });

export const MEXC_INTERVALS: Record<BiasTimeframe, VenueInterval> = {
  "1m": native("Min1"),
  "3m": folded("Min1"),
  "5m": native("Min5"),
  "15m": native("Min15"),
  "30m": native("Min30"),
  "1h": native("Min60"),
  "4h": native("Hour4"),
  "12h": folded("Hour4"),
  "1d": native("Day1"),
  "1w": native("Week1"),
};

export const BYBIT_INTERVALS: Record<BiasTimeframe, VenueInterval> = {
  "1m": native("1"),
  "3m": native("3"),
  "5m": native("5"),
  "15m": native("15"),
  "30m": native("30"),
  "1h": native("60"),
  "4h": native("240"),
  "12h": native("720"),
  "1d": native("D"),
  "1w": native("W"),
};

export const BINANCE_INTERVALS: Record<BiasTimeframe, VenueInterval> = {
  "1m": native("1m"),
  "3m": native("3m"),
  "5m": native("5m"),
  "15m": native("15m"),
  "30m": native("30m"),
  "1h": native("1h"),
  "4h": native("4h"),
  "12h": native("12h"),
  "1d": native("1d"),
  "1w": native("1w"),
};

/** OKX's plain 12H/1D/1W bars are aligned to Hong Kong time; the *utc variants match MEXC's UTC candles. */
export const OKX_INTERVALS: Record<BiasTimeframe, VenueInterval> = {
  "1m": native("1m"),
  "3m": native("3m"),
  "5m": native("5m"),
  "15m": native("15m"),
  "30m": native("30m"),
  "1h": native("1H"),
  "4h": native("4H"),
  "12h": native("12Hutc"),
  "1d": native("1Dutc"),
  "1w": native("1Wutc"),
};

/** Gate.io futures: 1m 5m 15m 30m 1h 4h 8h 1d 1w (its 7d starts on Thursday). No 3m / 12h, so those are folded. */
export const GATE_INTERVALS: Record<BiasTimeframe, VenueInterval> = {
  "1m": native("1m"),
  "3m": folded("1m"),
  "5m": native("5m"),
  "15m": native("15m"),
  "30m": native("30m"),
  "1h": native("1h"),
  "4h": native("4h"),
  "12h": folded("4h"),
  "1d": native("1d"),
  "1w": native("1w"),
};

/** Source candles to request for one timeframe: 300, or 900 when folding 3:1. */
export const sourceLimit = (v: VenueInterval): number => TF_CANDLES * v.fold;

/**
 * Folds finer candles (oldest first) into `bucketMs` candles aligned to UTC multiples of bucketMs:
 * open = first open, close = last close, high/low = extremes, vol/amount summed. The oldest bucket
 * is dropped when it is missing its first source candle (a partial head would understate the range);
 * the newest bucket may be partial: it is the live candle. Returns at most `keep` candles.
 */
export function foldCandles(src: readonly ContractKline[], bucketMs: number, keep = TF_CANDLES): ContractKline[] {
  const out: ContractKline[] = [];
  let headStart = Number.NaN;
  for (const c of src) {
    if (!Number.isFinite(c.timestamp)) continue;
    const t = Math.floor(c.timestamp / bucketMs) * bucketMs;
    const last = out[out.length - 1];
    if (last && last.timestamp === t) {
      last.high = Math.max(last.high, c.high);
      last.low = Math.min(last.low, c.low);
      last.close = c.close;
      last.vol += c.vol;
      last.amount += c.amount;
    } else if (!last || t > last.timestamp) {
      if (!out.length) headStart = c.timestamp;
      out.push({ timestamp: t, open: c.open, high: c.high, low: c.low, close: c.close, vol: c.vol, amount: c.amount });
    }
    // An out-of-order source candle (t < last bucket) is ignored.
  }
  if (out.length > 1 && headStart !== out[0].timestamp) out.shift();
  return out.slice(-keep);
}

/** Native or folded output for one venue interval. `tf` sets the fold bucket width. */
export function toTimeframe(src: readonly ContractKline[], tf: BiasTimeframe, v: VenueInterval): ContractKline[] {
  const sorted = [...src].sort((a, b) => a.timestamp - b.timestamp);
  return v.fold > 1 ? foldCandles(sorted, TF_MS[tf]) : sorted.slice(-TF_CANDLES);
}

/** Wall-clock fraction of the candle starting at `t` that has elapsed at `now` (0..1). */
export function candleProgress(t: number, tf: BiasTimeframe, now: number): number {
  return Math.max(0, Math.min(1, (now - t) / TF_MS[tf]));
}

/** Short uppercase label, e.g. "15M", "4H", "1W". */
export const tfLabel = (tf: ChartTf): string => tf.toUpperCase();

/**
 * The only accepted query is a single allowlisted `tf` (1m 3m 5m 15m 30m 1h 4h 12h 1d 1w).
 * Returns the timeframe, "1m" for no query, or null for anything else (unknown keys, repeats,
 * values outside the allowlist, and other spellings such as `?tf=%31m` as far as Next.js leaves them as they were). A bare "?" has an empty search and counts as no query.
 */
export function parseTimeframeQuery(url: string): BiasTimeframe | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.search.length === 0) return "1m";
  const v = u.search.startsWith("?tf=") ? u.search.slice(4) : null;
  return isBiasTimeframe(v) ? v : null;
}
