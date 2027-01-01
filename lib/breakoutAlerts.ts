import { detectPattern } from "./formationScan.ts";
import { outsideRails, type Breakout, type FormationPattern } from "./formations.ts";
import { foldCandles } from "./timeframes.ts";
import { safeJsonParse } from "./sanitize.ts";
import type { Candle } from "./types.ts";

/** Breakout alerts for starred coins: a candle closed outside a formation that was intact until then. */
export const BREAKOUT_TFS = ["15M", "30M", "1H", "4H"] as const;
export type BreakoutTf = (typeof BREAKOUT_TFS)[number];
const MIN = 60_000;
export const BREAKOUT_TF_MS: Record<BreakoutTf, number> = { "15M": 15 * MIN, "30M": 30 * MIN, "1H": 60 * MIN, "4H": 240 * MIN };
/** Candles each timeframe is folded from, so 15M, 30M and 1H share one request. */
export const BREAKOUT_BASE: Record<BreakoutTf, "15m" | "1h"> = { "15M": "15m", "30M": "15m", "1H": "15m", "4H": "1h" };

export const BREAKOUT_TFS_KEY = "mexc_breakout_tfs";
/** Saved "15M,1H". Nothing saved, or nothing valid, is off. */
export const parseBreakoutTfs = (raw: string | null): BreakoutTf[] => {
  const set = new Set((raw ?? "").slice(0, 40).split(","));
  return BREAKOUT_TFS.filter((t) => set.has(t));
};

export interface ClosedBreakout {
  dir: Breakout;
  pattern: FormationPattern;
  /** Open time of the formation's first swing. */
  from: number;
  /** When the candle closed. */
  at: number;
}

/** Did the candle that closed at `closeT` break out? "wait": the candles don't reach that far yet. */
export function closedBreakout(base: readonly Candle[], tfMs: number, closeT: number): ClosedBreakout | "wait" | null {
  const closed = foldCandles(
    base.filter((c) => c.t < closeT).map((c) => ({ timestamp: c.t, open: c.o, high: c.h, low: c.l, close: c.c, vol: c.v, amount: c.a })),
    tfMs,
  ).map((k): Candle => ({ t: k.timestamp, o: k.open, h: k.high, l: k.low, c: k.close, v: k.vol, a: k.amount }));
  const last = closed[closed.length - 1];
  if (!last || last.t + tfMs !== closeT) return "wait";
  const f = detectPattern(closed.slice(0, -1), tfMs, last.t);
  if (!f || f.brokeOut) return null;
  const dir = outsideRails(f.upper, f.lower, f.lastIndex + 1, last.c, f.tol);
  return dir && { dir, pattern: f.pattern, from: f.times[f.startIndex], at: closeT };
}

/** Breakouts already announced, by "COIN|TF". Shared by all tabs, so each is announced once. */
export const BREAKOUT_SEEN_KEY = "mexc_breakout_seen";
export type SeenBreakouts = Record<string, { at: number; pattern: string }>;
const SEEN_MS = 14 * 24 * 60 * MIN;

export function parseSeen(raw: string | null, now: number): SeenBreakouts {
  const v = raw === null ? null : safeJsonParse(raw);
  const out: SeenBreakouts = {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
  for (const [k, e] of Object.entries(v)) {
    if (typeof e !== "object" || e === null) continue;
    const { at, pattern } = e as { at?: unknown; pattern?: unknown };
    if (typeof at === "number" && now - at < SEEN_MS && typeof pattern === "string") out[k] = { at, pattern };
  }
  return out;
}

/** One alert per formation: the same kind of pattern has to have begun after its last breakout. */
export const isNewBreakout = (seen: SeenBreakouts[string] | undefined, b: ClosedBreakout): boolean =>
  !seen || (b.at > seen.at && (b.pattern !== seen.pattern || b.from > seen.at));
