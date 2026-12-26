import { averageTrueRange, detectChartFormation, FORMATION_PATTERNS, outsideRails, type Formation, type FormationPattern, type Rail } from "./formations.ts";
import { finiteNum } from "./sanitize.ts";
import { foldCandles } from "./timeframes.ts";
import type { BootstrapSource, Candle, ContractKline, Timeframe } from "./types.ts";
import { TIMEFRAMES } from "./types.ts";

/**
 * Leaderboard formation scan, shared by the server (which finds the patterns) and the browser (which
 * checks live prices against their rails, so a breakout drops a coin at once instead of at the next
 * scan).
 */
export const SCAN_TF_MS: Record<Timeframe, number> = { "15M": 15 * 60_000, "30M": 30 * 60_000, "1H": 60 * 60_000 };
/** Min15 candles per contract: 60 hours, i.e. 60 candles of 1H. */
export const SCAN_CANDLES = 240;

/** Rails of one intact pattern. `t` is the open time of bar 0. */
export interface FormationLevels {
  p: FormationPattern;
  t: number;
  u: Rail;
  l: Rail;
  tol: number;
}
export type SymbolFormations = Partial<Record<Timeframe, FormationLevels>>;
export interface FormationsPayload {
  generatedAt: number;
  source: BootstrapSource;
  /** Contracts checked. */
  scanned: number;
  /** Only contracts with at least one intact formation. */
  symbols: Record<string, SymbolFormations>;
}

/** Pattern geometry doesn't depend on the flow bias; only the direction estimate does. */
const NEUTRAL = { netScore: 0, priceScore: 0, cvdScore: 0 };

/** The drawer's detector, without the flow bias. */
export function detectPattern(candles: readonly Candle[], intervalMs: number, now = Date.now(), price?: number): Formation | null {
  return detectChartFormation(candles, NEUTRAL, averageTrueRange(candles, 14), { intervalMs, now, currentPrice: price });
}

const toCandle = (k: ContractKline): Candle => ({ t: k.timestamp, o: k.open, h: k.high, l: k.low, c: k.close, v: k.vol, a: k.amount });

/**
 * Intact formations on 15M / 30M / 1H from Min15 candles (oldest first). `extraTol` (fraction of
 * price) widens the margin for another venue's candles, whose prices sit slightly off MEXC's.
 */
export function scanFormations(min15: readonly ContractKline[], now = Date.now(), extraTol = 0): SymbolFormations {
  const out: SymbolFormations = {};
  for (const tf of TIMEFRAMES) {
    const ms = SCAN_TF_MS[tf];
    const f = detectPattern(foldCandles(min15, ms).map(toCandle), ms, now);
    if (!f || f.brokeOut) continue;
    out[tf] = { p: f.pattern, t: f.times[f.lastIndex] - f.lastIndex * ms, u: f.upper, l: f.lower, tol: f.tol + extraTol * f.current };
  }
  return out;
}

/** Whether `price` is inside the pattern now. A coin that just left must come fully back inside. */
export function insideFormation(f: FormationLevels, tf: Timeframe, price: number, now: number, wasInside: boolean): boolean {
  const i = Math.floor((now - f.t) / SCAN_TF_MS[tf]);
  return outsideRails(f.u, f.l, i, price, wasInside ? f.tol : 0) === null;
}

export const isPattern = (v: unknown): v is FormationPattern => (FORMATION_PATTERNS as readonly unknown[]).includes(v);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function parseRail(v: unknown): Rail | null {
  if (!isObj(v)) return null;
  const m = finiteNum(v.m);
  const b = finiteNum(v.b);
  return m === null || b === null ? null : { m, b };
}

/** /api/formations body -> payload with only well-formed entries, or null. */
export function parseFormations(v: unknown): FormationsPayload | null {
  if (!isObj(v) || !isObj(v.symbols)) return null;
  const generatedAt = finiteNum(v.generatedAt);
  if (generatedAt === null) return null;
  const symbols: Record<string, SymbolFormations> = {};
  for (const [sym, tfs] of Object.entries(v.symbols)) {
    if (!isObj(tfs)) continue;
    const out: SymbolFormations = {};
    for (const tf of TIMEFRAMES) {
      const f = tfs[tf];
      if (!isObj(f) || !isPattern(f.p)) continue;
      const t = finiteNum(f.t);
      const tol = finiteNum(f.tol);
      const u = parseRail(f.u);
      const l = parseRail(f.l);
      if (t !== null && tol !== null && tol >= 0 && u && l) out[tf] = { p: f.p, t, u, l, tol };
    }
    symbols[sym] = out;
  }
  return { generatedAt, source: (typeof v.source === "string" ? v.source : "MEXC") as BootstrapSource, scanned: finiteNum(v.scanned) ?? 0, symbols };
}
