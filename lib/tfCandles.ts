import { fetchKlinesInBrowser } from "./clientContractFallback.ts";
import type { VenueId } from "./contractHistory.ts";
import { isShortTimeframe, TF_MS, type BiasTimeframe } from "./timeframes.ts";
import type { Candle, ContractKline, HistorySource } from "./types.ts";

/**
 * Client cache of bias-timeframe candles for the Contract Inspection Drawer.
 *
 *  - keyed by (symbol, tf); fresh for 30s (≤ 15m) or 120s (≥ 30m), so switching the dropdown back
 *    and forth is instant and never refetches inside the TTL
 *  - concurrent loads of one key share one request
 *  - the newest candle is patched in place from live WebSocket ticks (patchLiveCandle), so the
 *    chart and the formation detector see the live close/high/low between refreshes
 *  - /api/contract/[symbol]?tf= first; on 502/503/network the same venue cascade from the browser
 */

export interface TfSeries {
  symbol: string;
  tf: BiasTimeframe;
  /** Oldest first. Mutated in place by patchLiveCandle. v = contracts when known, a = USDT. */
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
 * A refreshed series replaces the cached one, but the live-patched tail is kept: the REST answer
 * can be a few seconds (CDN) behind what the WebSocket already showed.
 */
function mergeTail(next: Candle[], prev: readonly Candle[] | undefined): Candle[] {
  if (!prev?.length || !next.length) return next;
  const nl = next[next.length - 1];
  for (const p of prev) {
    if (p.t < nl.t) continue;
    if (p.t === nl.t) {
      nl.h = Math.max(nl.h, p.h);
      nl.l = Math.min(nl.l, p.l);
      nl.c = p.c;
    } else next.push({ ...p });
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
    // No valid candles is not "ready": fall through to the browser cascade / an error state.
    if (candles.length) return { symbol, tf, candles, source, fetchedAt: Date.now() };
  }
  const serverUnlisted =
    isObj(body) && Array.isArray(body.attempts)
      ? body.attempts.flatMap((a) =>
          isObj(a) && a.outcome === "unlisted" && typeof a.source === "string" && VENUES.has(a.source) ? [a.source as VenueId] : [],
        )
      : [];
  if (serverUnlisted.length < VENUES.size) {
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

/**
 * Applies the live Min1 candle (and last price) to the newest candle of a coarser series, in place.
 * Same bucket: close = price, high/low extended. A Min1 candle past the newest bucket opens the next
 * bucket(s), stepping from the newest open time (so weekly candles keep their Monday anchor).
 * O(1). Returns whether anything changed.
 */
export function patchLiveCandle(series: Candle[], intervalMs: number, m1: Candle | undefined, price: number | null): boolean {
  const last = series[series.length - 1];
  if (!last || !m1 || !(intervalMs > 0)) return false;
  const px = price !== null && price > 0 ? price : m1.c;
  if (!(px > 0) || m1.t < last.t) return false;
  if (m1.t >= last.t + intervalMs) {
    const k = Math.floor((m1.t - last.t) / intervalMs);
    series.push({ t: last.t + k * intervalMs, o: m1.o, h: Math.max(m1.h, px), l: Math.min(m1.l, px), c: px, v: m1.v, a: m1.a });
    if (series.length > 120) series.splice(0, series.length - 120);
    return true;
  }
  const h = Math.max(last.h, m1.h, px);
  const l = Math.min(last.l, m1.l > 0 ? m1.l : px, px);
  if (h === last.h && l === last.l && px === last.c) return false;
  last.h = h;
  last.l = l;
  last.c = px;
  return true;
}

export const tfIntervalMs = (tf: BiasTimeframe): number => TF_MS[tf];

/** Test hook. */
export function clearTfCache(): void {
  cache.clear();
  inflight.clear();
  errors.clear();
  notify();
}
