import type {
  BootstrapCandles,
  ContractDetail,
  ContractKline,
  ContractTicker,
  ContractTrade,
  UniverseItem,
} from "./types.ts";
import { mexcKlinePacer } from "./server/pacer.ts";
import { fetchJsonBounded, UpstreamError, UPSTREAM_TIMEOUT_MS } from "./server/upstream.ts";
import { MAX_QTY, normalizeTimestampMs, priceNum, saneTs } from "./sanitize.ts";
import { isContractSymbol } from "./symbol.ts";
import { MEXC_INTERVALS, sourceLimit, TF_CANDLES, toTimeframe, type BiasTimeframe } from "./timeframes.ts";

const BASE = "https://contract.mexc.com/api/v1/contract";

export interface RawTicker {
  symbol: string;
  lastPrice: number;
  amount24: number;
  volume24: number;
}

interface RawKline {
  time: number[];
  open: number[];
  close: number[];
  amount: number[];
}

/** MEXC error code returned for unknown / delisted contracts. */
export const MEXC_CONTRACT_NOT_FOUND = 1001;

export class MexcError extends Error {
  /** MEXC business error code (e.g. 1001), or null for transport/HTTP failures. */
  readonly code: number | null;
  readonly httpStatus: number | null;

  constructor(message: string, code: number | null, httpStatus: number | null = null) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = "MexcError";
  }
  get notFound(): boolean {
    return this.code === MEXC_CONTRACT_NOT_FOUND;
  }
}

interface MexcEnvelope<T> {
  success: boolean;
  code?: number;
  message?: string;
  data: T;
}

/**
 * One MEXC REST call: bounded fetch (5s timeout incl. body, JSON content-type, 4MB cap) plus the
 * MEXC envelope check. Transport failures throw UpstreamError; business errors throw MexcError.
 */
async function getJson<T>(url: string, signal?: AbortSignal, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<T> {
  const body = await fetchJsonBounded<MexcEnvelope<T>>(url, { label: "MEXC", signal, timeoutMs });
  if (typeof body !== "object" || body === null || typeof body.success !== "boolean") {
    throw new MexcError("MEXC returned an unexpected payload", null);
  }
  if (!body.success) {
    const msg = typeof body.message === "string" ? body.message.slice(0, 200) : `MEXC error ${String(body.code)}`;
    throw new MexcError(msg, typeof body.code === "number" ? body.code : null);
  }
  return body.data;
}

const isFiniteArray = (a: unknown): a is number[] => Array.isArray(a) && a.every((x) => typeof x === "number" && Number.isFinite(x));

/** Runs `fn` over `items` with at most `limit` promises in flight. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        out[i] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** MEXC "requests are too frequent" (business code 510), or HTTP 429. */
export const isRateLimited = (e: unknown): boolean =>
  (e instanceof MexcError && e.code === 510) || (e instanceof UpstreamError && e.httpStatus === 429);

/** Min5 candles for the leaderboards, oldest first. The caller paces these requests. */
export async function fetchKline(symbol: string, limit: number, signal: AbortSignal): Promise<BootstrapCandles> {
  const k = await getJson<RawKline>(`${BASE}/kline/${encodeURIComponent(symbol)}?interval=Min5&limit=${limit}`, signal);
  // Every series must be an array of finite numbers, or the contract is skipped (never NaN on the board).
  if (!k || !isFiniteArray(k.time) || !k.time.length || !isFiniteArray(k.open) || !isFiniteArray(k.close) || !isFiniteArray(k.amount)) {
    throw new MexcError("MEXC returned an unexpected kline payload", null);
  }
  const len = Math.min(k.time.length, k.open.length, k.close.length, k.amount.length);
  const from = Math.max(0, len - limit);
  return {
    t: k.time.slice(from, len).map(normalizeTimestampMs),
    o: k.open.slice(from, len),
    c: k.close.slice(from, len),
    a: k.amount.slice(from, len),
  };
}

/** Ticker rows with a canonical symbol and finite, positive numbers (anything else is dropped). */
function validTickers(raw: unknown): RawTickerFull[] {
  if (!Array.isArray(raw)) throw new MexcError("MEXC returned an unexpected ticker payload", null);
  const rows = raw.filter(
    (t): t is RawTickerFull =>
      typeof t === "object" &&
      t !== null &&
      typeof t.symbol === "string" &&
      isContractSymbol(t.symbol) &&
      priceNum(t.lastPrice) !== null &&
      Number.isFinite(t.amount24) &&
      t.amount24 >= 0 &&
      Number.isFinite(t.volume24 ?? 0),
  );
  if (!rows.length) throw new MexcError("MEXC returned no usable tickers", null); // so the fallbacks run
  return rows;
}

/** Every contract's 24h figures and last price, in one request. */
export async function fetchTickers(): Promise<RawTicker[]> {
  return validTickers(await getJson<unknown>(`${BASE}/ticker`)).map((t) => ({ ...t, volume24: Number.isFinite(t.volume24) ? t.volume24 : 0 }));
}

/* ------------------------------------------------------------------ */
/* Contract Inspection Drawer                                          */
/* ------------------------------------------------------------------ */

interface RawKlineFull extends RawKline {
  high: number[];
  low: number[];
  vol: number[];
}

interface RawTickerFull extends RawTicker {
  fairPrice: number;
  indexPrice: number;
  fundingRate: number;
  riseFallRate: number;
  high24Price: number;
  lower24Price: number;
  holdVol: number;
  timestamp: number;
}

interface RawContractInfo {
  baseCoin: string;
  contractSize: number;
  priceScale: number;
}

const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** getJson with one short retry for transient failures. A definitive "not found" or a timeout is never retried. */
async function getJsonRetry<T>(url: string, timeoutMs: number): Promise<T> {
  // Candles share one paced queue, in which an opened coin goes first.
  const slot = () => (url.includes("/kline/") ? mexcKlinePacer.take(0) : undefined);
  await slot();
  try {
    return await getJson<T>(url, undefined, timeoutMs);
  } catch (e) {
    // A definitive "not found" and an HTTP 403/451 block are never retried: fail over instead.
    if (e instanceof MexcError && e.notFound) throw e;
    // Neither is a timeout: a second one would take longer than the page waits.
    if (e instanceof UpstreamError && (e.kind === "timeout" || e.httpStatus === 403 || e.httpStatus === 451)) throw e;
    if (isRateLimited(e)) mexcKlinePacer.backOff(500);
    await new Promise((r) => setTimeout(r, 300));
    await slot();
    return getJson<T>(url, undefined, timeoutMs);
  }
}

interface RawDeal {
  p: number;
  v: number;
  /** 1 = taker buy, 2 = taker sell */
  T: number;
  /** 1 = open, 2 = close, 3 = both/neutral */
  O?: number;
  t: number;
  i?: string | number;
}

/** Ticker time in ms (seconds are scaled); the local clock when missing or absurd. */
function tickerTs(v: unknown): number {
  const ts = normalizeTimestampMs(num(v, Number.NaN));
  return saneTs(ts) ? ts : Date.now();
}

/** Normalizes /deals (newest first, max 100) to oldest-first ContractTrade[]; malformed rows are dropped. */
export function normalizeDeals(raw: unknown): ContractTrade[] {
  if (!Array.isArray(raw)) return [];
  const out: ContractTrade[] = [];
  for (const d of raw as RawDeal[]) {
    if (!d || typeof d !== "object") continue;
    const price = priceNum(d.p);
    const vol = num(d.v, Number.NaN);
    const ts = normalizeTimestampMs(num(d.t, Number.NaN));
    if (price === null || !(vol >= 0) || vol > MAX_QTY || !saneTs(ts)) continue;
    const id = (typeof d.i === "string" && d.i.length <= 64) || typeof d.i === "number" ? String(d.i) : null;
    out.push({
      id: id ?? `${ts}:${price}:${vol}`,
      price,
      vol,
      side: d.T === 2 ? 2 : 1,
      openFlag: d.O === 1 || d.O === 2 || d.O === 3 ? d.O : 3,
      timestampMs: ts,
    });
  }
  return out.sort((a, b) => a.timestampMs - b.timestampMs);
}

/** MEXC kline arrays -> oldest-first ContractKline[] (last `cap` rows; malformed rows dropped). */
function parseMexcKlines(k: RawKlineFull, cap: number): ContractKline[] {
  if (typeof k !== "object" || k === null) throw new MexcError("MEXC returned an unexpected kline payload", null);
  const len = Math.min(
    k.time?.length ?? 0,
    k.open?.length ?? 0,
    k.high?.length ?? 0,
    k.low?.length ?? 0,
    k.close?.length ?? 0,
    k.vol?.length ?? 0,
    k.amount?.length ?? 0,
  );
  const klines: ContractKline[] = [];
  for (let i = Math.max(0, len - cap); i < len; i++) {
    const row = [k.time[i], k.open[i], k.high[i], k.low[i], k.close[i], k.vol[i], k.amount[i]];
    if (!row.every((x) => typeof x === "number" && Number.isFinite(x)) || !(k.open[i] > 0) || !(k.close[i] > 0)) continue;
    // MEXC REST kline times are 10-digit seconds. A far-future bar would become the "live" candle
    // and every real tick after it would be discarded as late.
    const timestamp = normalizeTimestampMs(k.time[i]);
    if (!saneTs(timestamp)) continue;
    klines.push({
      timestamp,
      open: k.open[i],
      high: k.high[i],
      low: k.low[i],
      close: k.close[i],
      vol: k.vol[i],
      amount: k.amount[i],
    });
  }
  return klines;
}

/** One contract's Min15 candles for the formation scan. The caller paces these requests. */
export async function fetchMin15(symbol: string, limit: number, signal: AbortSignal): Promise<ContractKline[]> {
  return parseMexcKlines(await getJson<RawKlineFull>(`${BASE}/kline/${encodeURIComponent(symbol)}?interval=Min15&limit=${limit}`, signal), limit);
}

/**
 * Candles for one bias timeframe (vol = contracts, amount = USDT). Native MEXC intervals return 300
 * candles; 3m and 12h fetch 180 × Min1 / Hour4 and fold 3:1. Throws MexcError / UpstreamError.
 */
export async function fetchContractKlines(symbol: string, tf: BiasTimeframe, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<ContractKline[]> {
  const v = MEXC_INTERVALS[tf];
  const limit = sourceLimit(v);
  const raw = await getJsonRetry<RawKlineFull>(`${BASE}/kline/${encodeURIComponent(symbol)}?interval=${v.interval}&limit=${limit}`, timeoutMs);
  return toTimeframe(parseMexcKlines(raw, limit), tf, v);
}

/**
 * Ticker + 300×Min1 klines (+ recent trades, and contract detail for contract size), fetched in parallel.
 * Throws MexcError / UpstreamError; `.notFound` is true when the contract does not exist.
 */
export async function fetchContractDetail(symbol: string, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<ContractDetail> {
  const q = encodeURIComponent(symbol);
  // All legs run in parallel. Trades are optional: a failure or empty list falls back to [].
  const [klineR, tickerR, infoR, dealsR] = await Promise.allSettled([
    getJsonRetry<RawKlineFull>(`${BASE}/kline/${q}?interval=Min1&limit=${TF_CANDLES}`, timeoutMs),
    getJsonRetry<RawTickerFull>(`${BASE}/ticker?symbol=${q}`, timeoutMs),
    getJsonRetry<RawContractInfo>(`${BASE}/detail?symbol=${q}`, timeoutMs),
    getJson<RawDeal[]>(`${BASE}/deals/${q}?limit=100`, undefined, timeoutMs),
  ]);

  // A 1001 from any leg means the contract does not exist.
  for (const r of [tickerR, klineR, infoR]) {
    if (r.status === "rejected" && r.reason instanceof MexcError && r.reason.notFound) throw r.reason;
  }
  if (tickerR.status === "rejected") throw tickerR.reason;
  if (klineR.status === "rejected") throw klineR.reason;

  const t = tickerR.value;
  // MEXC answers an unknown ?symbol= with the full ticker array on some edges. Treat that as not found.
  if (!t || Array.isArray(t) || t.symbol !== symbol) {
    throw new MexcError("Contract does not exist", MEXC_CONTRACT_NOT_FOUND);
  }
  const ticker: ContractTicker = {
    lastPrice: num(t.lastPrice),
    fairPrice: num(t.fairPrice, num(t.lastPrice)),
    indexPrice: num(t.indexPrice, num(t.lastPrice)),
    fundingRate: num(t.fundingRate),
    amount24: num(t.amount24),
    volume24: num(t.volume24),
    riseFallRate: num(t.riseFallRate),
    high24Price: num(t.high24Price),
    lower24Price: num(t.lower24Price),
    holdVol: num(t.holdVol),
    timestamp: tickerTs(t.timestamp),
  };

  const klines = parseMexcKlines(klineR.value, TF_CANDLES);

  const infoRaw = infoR.status === "fulfilled" ? infoR.value : null;
  const info = typeof infoRaw === "object" && infoRaw !== null ? infoRaw : null;
  return {
    symbol,
    source: "MEXC",
    volumeUnit: "contracts",
    baseCoin:
      typeof info?.baseCoin === "string" && /^[A-Z0-9]{1,20}$/.test(info.baseCoin) ? info.baseCoin : symbol.replace(/_USDT$/, ""),
    contractSize: info && Number.isFinite(info.contractSize) && info.contractSize > 0 ? info.contractSize : null,
    priceScale: info && Number.isInteger(info.priceScale) && info.priceScale >= 0 && info.priceScale <= 12 ? info.priceScale : null,
    ticker,
    klines,
    trades: dealsR.status === "fulfilled" ? normalizeDeals(dealsR.value) : [],
    generatedAt: Date.now(),
  };
}

/** Every active *_USDT perpetual, most liquid first (for the global lookup). */
export async function fetchUniverse(): Promise<UniverseItem[]> {
  const tickers = validTickers(await getJson<unknown>(`${BASE}/ticker`));
  return tickers
    .sort((a, b) => b.amount24 - a.amount24)
    .map((t) => ({
      symbol: t.symbol,
      lastPrice: num(t.lastPrice),
      amount24: num(t.amount24),
      riseFallRate: num(t.riseFallRate),
    }));
}
