import { fetchVenueHistory, fetchVenueKlines, type Attempt, type FetchJson, type VenueId } from "../contractHistory.ts";
import { fetchContractDetail, fetchContractKlines, MexcError } from "../mexc.ts";
import type { BiasTimeframe } from "../timeframes.ts";
import { baseAsset } from "../symbol.ts";
import type { ContractDetail, ContractKline, ContractTicker, ContractTrade, HistorySource } from "../types.ts";
import { cachedLastPrice } from "./universe.ts";
import { fetchJsonStatus, UpstreamError } from "./upstream.ts";

/**
 * Per MEXC attempt, kept tight so a stall fails over soon. getJsonRetry (lib/mexc.ts) retries once
 * (never a 403/451) and candle requests also wait for a pacer slot, so MEXC can take over twice this.
 */
export const MEXC_TIMEOUT_MS = 3_500;
/** Per fallback-venue request. */
export const VENUE_TIMEOUT_MS = 3_500;
/** Whole cascade, well inside the route's maxDuration (15s). */
export const CASCADE_BUDGET_MS = 11_000;

export interface ContractWithFallback {
  symbol: string;
  source: HistorySource;
  /** Oldest first. Units per `detail.volumeUnit` ("contracts" for MEXC, "base" for fallback venues). */
  candles: ContractKline[];
  deals: ContractTrade[];
  ticker: ContractTicker | null;
  /** Ready-to-serve drawer payload; null when no venue had history ("LIVE"). */
  detail: ContractDetail | null;
  attempts: Attempt[];
}

export interface FallbackOptions {
  fetchJson?: FetchJson;
  venues?: readonly VenueId[];
  /** MEXC price that guards against same-ticker different assets. Default: the cached universe list; null = no check. */
  priceHint?: number | null;
  mexc?: (symbol: string) => Promise<ContractDetail>;
}

/** Read only once MEXC has failed, so it is as recent as the server has. */
const referencePrice = (symbol: string, opts: FallbackOptions) => (opts.priceHint === undefined ? cachedLastPrice(symbol) : opts.priceHint);

/**
 * MEXC first; on any MEXC failure other than a definitive "contract does not exist" (1001), the
 * same history from Bybit -> Binance -> OKX -> Gate.io. Never throws for upstream failures: when
 * nothing has history it returns source "LIVE" with empty arrays (the drawer then runs off the
 * live MEXC WebSocket). Throws MexcError(notFound) so the route can still answer 404.
 */
export async function fetchContractWithFallback(symbol: string, opts: FallbackOptions = {}): Promise<ContractWithFallback> {
  const attempts: Attempt[] = [];
  const deadline = AbortSignal.timeout(CASCADE_BUDGET_MS);
  try {
    const detail = await (opts.mexc ?? ((s) => fetchContractDetail(s, MEXC_TIMEOUT_MS)))(symbol);
    if (detail.klines.length > 0) {
      attempts.push({ source: "MEXC", outcome: "ok" });
      return { symbol, source: "MEXC", candles: detail.klines, deals: detail.trades, ticker: detail.ticker, detail, attempts };
    }
    attempts.push({ source: "MEXC", outcome: "error", detail: "no candles" });
  } catch (e) {
    if (e instanceof MexcError && e.notFound) throw e;
    const msg = e instanceof MexcError || e instanceof UpstreamError ? e.message : "MEXC request failed";
    attempts.push({ source: "MEXC", outcome: "error", detail: msg });
  }

  const fetchJson: FetchJson =
    opts.fetchJson ?? ((url) => fetchJsonStatus(url, { timeoutMs: VENUE_TIMEOUT_MS, signal: deadline, label: new URL(url).host }));
  const { history, attempts: venueAttempts } = await fetchVenueHistory(symbol, {
    fetchJson,
    venues: opts.venues,
    priceHint: referencePrice(symbol, opts),
  });
  attempts.push(...venueAttempts);
  if (!history) return { symbol, source: "LIVE", candles: [], deals: [], ticker: null, detail: null, attempts };

  const detail: ContractDetail = {
    symbol,
    source: history.source,
    volumeUnit: "base",
    baseCoin: baseAsset(symbol),
    contractSize: null, // MEXC's contract size is learned from the live stream on the client
    priceScale: null,
    ticker: history.ticker,
    klines: history.candles,
    trades: history.deals,
    generatedAt: Date.now(),
  };
  return { symbol, source: history.source, candles: history.candles, deals: history.deals, ticker: history.ticker, detail, attempts };
}

/** One-line, non-sensitive summary of a cascade for logs and error bodies: "MEXC:error(MEXC HTTP 403) BYBIT:error(...)". */
export function summarizeAttempts(attempts: readonly Attempt[]): string {
  return attempts.map((a) => `${a.source}:${a.outcome}${a.detail ? `(${a.detail.slice(0, 60)})` : ""}`).join(" ");
}

export interface KlinesWithFallback {
  symbol: string;
  tf: BiasTimeframe;
  source: HistorySource;
  volumeUnit: "contracts" | "base";
  klines: ContractKline[];
  attempts: Attempt[];
}

/**
 * Candles for one bias timeframe: MEXC first, then Bybit -> Binance -> OKX -> Gate.io with the
 * venue's own interval (3m / 12h folded where a venue lacks them). Same failure semantics as
 * fetchContractWithFallback: source "LIVE" with no klines when nobody has them.
 */
export async function fetchKlinesWithFallback(
  symbol: string,
  tf: BiasTimeframe,
  opts: FallbackOptions & { mexcKlines?: (symbol: string, tf: BiasTimeframe) => Promise<ContractKline[]> } = {},
): Promise<KlinesWithFallback> {
  const attempts: Attempt[] = [];
  const deadline = AbortSignal.timeout(CASCADE_BUDGET_MS);
  try {
    const klines = await (opts.mexcKlines ?? ((s, t) => fetchContractKlines(s, t, MEXC_TIMEOUT_MS)))(symbol, tf);
    if (klines.length > 0) {
      attempts.push({ source: "MEXC", outcome: "ok" });
      return { symbol, tf, source: "MEXC", volumeUnit: "contracts", klines, attempts };
    }
    attempts.push({ source: "MEXC", outcome: "error", detail: "no candles" });
  } catch (e) {
    if (e instanceof MexcError && e.notFound) throw e;
    const msg = e instanceof MexcError || e instanceof UpstreamError ? e.message : "MEXC request failed";
    attempts.push({ source: "MEXC", outcome: "error", detail: msg });
  }
  const fetchJson: FetchJson =
    opts.fetchJson ?? ((url) => fetchJsonStatus(url, { timeoutMs: VENUE_TIMEOUT_MS, signal: deadline, label: new URL(url).host }));
  const { klines, attempts: venueAttempts } = await fetchVenueKlines(symbol, tf, { fetchJson, venues: opts.venues, priceHint: referencePrice(symbol, opts) });
  attempts.push(...venueAttempts);
  if (!klines) return { symbol, tf, source: "LIVE", volumeUnit: "base", klines: [], attempts };
  return { symbol, tf, source: klines.source, volumeUnit: "base", klines: klines.candles, attempts };
}
