import { coinVenue } from "./coinId.ts";
import { plausiblePrice, reanchor } from "./candles.ts";
import { fetchKlinesInBrowser } from "./clientContractFallback.ts";
import type { VenueId } from "./contractHistory.ts";
import { isShortTimeframe, TF_MS, type BiasTimeframe } from "./timeframes.ts";
import type { Candle, ContractKline, HistorySource } from "./types.ts";

/**
 * Client cache of bias-timeframe candles for the Contract Inspection Drawer.
 *
 *  - keyed by (symbol, tf); fresh for 30s (≤ 15m) or 120s (≥ 30m), so switching timeframe back
 *    and forth is instant and never refetches inside the TTL
 *  - concurrent loads of one key share one request
 *  - the selected series is attached to the drawer's live feed (ContractFeed.attachSeries), which
 *    mutates its newest candle on every deal / ticker / kline price, so the chart and the formation
 *    detector see the live close/high/low between refreshes
 *  - /api/contract/[symbol]?tf= first; on 502/503/network the same venue cascade from the browser
 */

export interface TfSeries {
  symbol: string;
  tf: BiasTimeframe;
  /** Oldest first. Mutated in place by the live feed. v = contracts when known, a = USDT. */
  candles: Candle[];
  source: HistorySource;
  fetchedAt: number;
}

export const tfTtlMs = (tf: BiasTimeframe): number => (isShortTimeframe(tf) ? 30_000 : 120_000);

const CACHE_MAX = 64;
const cache = new Map<string, TfSeries>();
const inflight = new Map<string, Promise<TfSeries>>();
const keyOf = (symbol: string, tf: BiasTimeframe) => `${symbol}|${tf}`;
const VENUES = new Set<string>(["BYBIT", "BINANCE", "OKX", "GATE"]);
const FETCH_TIMEOUT_MS = 12_000;

/** Cached series (fresh or not) and whether it is still inside its TTL. */
export function peekTf(symbol: string, tf: BiasTimeframe, now = Date.now()): { series: TfSeries; fresh: boolean } | null {
  const s = cache.get(keyOf(symbol, tf));
  return s ? { series: s, fresh: now - s.fetchedAt < tfTtlMs(tf) } : null;
}

export function toCandles(klines: readonly ContractKline[], volumeUnit: "contracts" | "base", contractSize: number | null): Candle[] {
  const div = volumeUnit === "base" && contractSize && contractSize > 0 ? contractSize : 1;
  const out: Candle[] = [];
  for (const k of klines) {
    if (![k.timestamp, k.open, k.high, k.low, k.close].every((x) => Number.isFinite(x)) || !(k.open > 0) || !(k.close > 0)) continue;
    out.push({ t: k.timestamp, o: k.open, h: k.high, l: k.low, c: k.close, v: Math.max(0, k.vol / div), a: Math.max(0, k.amount) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * A refreshed series replaces the cached one, but the live tail is kept: the REST answer can be a
 * few seconds (CDN) behind what the WebSocket already showed. A live candle opens at the last price
 * seen, which can be from long before (asleep, offline, coin closed): that open is not a high or low.
 */
function mergeTail(next: Candle[], prev: readonly Candle[] | undefined): Candle[] {
  if (!prev?.length || !next.length) return next;
  const nl = next[next.length - 1];
  let joined = false;
  for (const old of prev) {
    if (old.t < nl.t) continue;
    const p = old.t === nl.t ? reanchor(old, nl.o) : joined ? { ...old } : reanchor(old, nl.c);
    joined = true;
    if (p.t === nl.t) {
      nl.h = Math.max(nl.h, p.h);
      nl.l = Math.min(nl.l, p.l);
      nl.c = p.c;
    } else next.push(p);
  }
  return next;
}

const listeners = new Set<() => void>();
const errors = new Map<string, string>();
const notify = () => {
  for (const l of listeners) l();
};

/** Store subscription (useSyncExternalStore). Fires when a series is stored or a load fails. */
export function subscribeTf(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Current series for a key (stable identity until a refresh replaces it). */
export const getTf = (symbol: string, tf: BiasTimeframe): TfSeries | null => cache.get(keyOf(symbol, tf)) ?? null;

/** Last load error for a key, cleared by the next success. */
export const getTfError = (symbol: string, tf: BiasTimeframe): string | null => errors.get(keyOf(symbol, tf)) ?? null;

function store(s: TfSeries) {
  const k = keyOf(s.symbol, s.tf);
  cache.delete(k);
  cache.set(k, s);
  errors.delete(k);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  notify();
}

export interface LoadOptions {
  contractSize?: number | null;
  priceHint?: number | null;
  /** Ignore the TTL (still shares an in-flight request). */
  force?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function fetchSeries(symbol: string, tf: BiasTimeframe, o: LoadOptions): Promise<TfSeries> {
  let res: Response | null = null;
  let body: unknown = null;
  try {
    res = await fetch(`/api/contract/${encodeURIComponent(symbol)}?tf=${tf}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    body = await res.json().catch(() => null);
  } catch {
    res = null;
  }
  if (res && (res.status === 400 || res.status === 404)) throw new Error(`HTTP ${res.status}`);
  if (res?.ok && isObj(body) && Array.isArray(body.klines)) {
    const unit = body.volumeUnit === "base" ? "base" : "contracts";
    const source = (typeof body.source === "string" ? body.source : "MEXC") as HistorySource;
    const candles = toCandles(body.klines as ContractKline[], unit, o.contractSize ?? null);
    // Another venue's coin can share the ticker: its history is refused when the price can't be MEXC's.
    const sameCoin = source === (coinVenue(symbol) ?? "MEXC") || plausiblePrice(candles[candles.length - 1]?.c, o.priceHint);
    // No valid candles is not "ready": fall through to the browser cascade / an error state.
    if (candles.length && sameCoin) return { symbol, tf, candles, source, fetchedAt: Date.now() };
  }
  const serverUnlisted =
    isObj(body) && Array.isArray(body.attempts)
      ? body.attempts.flatMap((a) =>
          isObj(a) && a.outcome === "unlisted" && typeof a.source === "string" && VENUES.has(a.source) ? [a.source as VenueId] : [],
        )
      : [];
  if (!coinVenue(symbol) && serverUnlisted.length < VENUES.size) {
    const fb = await fetchKlinesInBrowser(symbol, tf, o.priceHint ?? null, serverUnlisted).catch(() => null);
    if (fb?.klines?.candles.length) {
      return { symbol, tf, candles: toCandles(fb.klines.candles, "base", o.contractSize ?? null), source: fb.klines.source, fetchedAt: Date.now() };
    }
  }
  throw new Error("No candle history for this timeframe");
}

/** Cached when fresh; otherwise one shared request per (symbol, tf). */
export function loadTf(symbol: string, tf: BiasTimeframe, o: LoadOptions = {}): Promise<TfSeries> {
  const k = keyOf(symbol, tf);
  const hit = peekTf(symbol, tf);
  if (hit?.fresh && !o.force) return Promise.resolve(hit.series);
  const running = inflight.get(k);
  if (running) return running;
  const p = fetchSeries(symbol, tf, o)
    .then((s) => {
      s.candles = mergeTail(s.candles, cache.get(k)?.candles);
      store(s);
      return s;
    })
    .catch((e: unknown) => {
      errors.set(k, e instanceof Error ? e.message : "load failed");
      notify();
      throw e;
    })
    .finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

export const tfIntervalMs = (tf: BiasTimeframe): number => TF_MS[tf];

/** Test hook. */
export function clearTfCache(): void {
  cache.clear();
  inflight.clear();
  errors.clear();
  notify();
}
