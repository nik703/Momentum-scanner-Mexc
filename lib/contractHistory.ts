/**
 * Venue fallbacks for the Contract Inspection Drawer's REST history (200 × Min1 candles, recent
 * trades, ticker) when MEXC REST is unavailable (e.g. HTTP 403 from a datacenter IP).
 *
 * Isomorphic: the server cascade (lib/server/contractFallback.ts) and the browser fallback
 * (lib/clientContractFallback.ts) run the same code with a different `fetchJson`.
 *
 * Output units are normalized across venues: candle/trade/24h volume in the BASE coin of the MEXC
 * symbol (`volumeUnit: "base"`), turnover in USDT, prices in MEXC's quote convention. The client
 * converts base quantities into MEXC contracts once it knows MEXC's contract size.
 */
import { finiteNum, normalizeTimestampMs, priceNum, saneTs } from "./sanitize.ts";
import { stripMultiplier } from "./symbol.ts";
import {
  BINANCE_INTERVALS,
  BYBIT_INTERVALS,
  GATE_INTERVALS,
  OKX_INTERVALS,
  sourceLimit, TF_CANDLES,
  toTimeframe,
  type BiasTimeframe,
  type VenueInterval,
} from "./timeframes.ts";
import type { ContractKline, ContractTicker, ContractTrade, HistorySource } from "./types.ts";

export type VenueId = "BYBIT" | "BINANCE" | "OKX" | "GATE";
export const VENUE_ORDER: readonly VenueId[] = ["BYBIT", "BINANCE", "OKX", "GATE"];

/** GET + JSON. Resolves with the HTTP status (no throw on 4xx/5xx); rejects on network / timeout / CORS. */
export type FetchJson = (url: string) => Promise<{ status: number; body: unknown }>;

export interface VenueHistory {
  source: VenueId;
  /** Venue instrument actually used, e.g. "BTCUSDT", "PEPE-USDT-SWAP". */
  venueSymbol: string;
  /** Oldest first, ≤ 200. vol = base coin, amount = USDT. */
  candles: ContractKline[];
  /** Oldest first, ≤ 100. vol = base coin. */
  deals: ContractTrade[];
  /** volume24 = base coin. */
  ticker: ContractTicker;
}

export type VenueOutcome =
  | { kind: "ok"; history: VenueHistory }
  | { kind: "unlisted" }
  | { kind: "error"; message: string };

export interface Attempt {
  source: HistorySource;
  outcome: "ok" | "unlisted" | "error" | "skipped";
  detail?: string;
}

export interface VenueOptions {
  fetchJson: FetchJson;
  venues?: readonly VenueId[];
  /** Known MEXC price (scanner row, seed). A venue whose price is > 25% away is rejected (wrong asset / multiplier). */
  priceHint?: number | null;
  /** Gate quanto_multiplier resolver. Default: GET /futures/usdt/contracts/{contract} (server-safe). */
  gateMultiplier?: (contract: string) => Promise<number | null>;
  /** Venues to skip without a request (e.g. recently unreachable from the browser). */
  skip?: ReadonlySet<VenueId>;
}

const KLINES = TF_CANDLES;
const TRADES = 100;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => finiteNum(v);
const pos = (v: unknown): number | null => {
  const n = finiteNum(v);
  return n !== null && n > 0 ? n : null;
};
const nonNeg = (v: unknown): number => {
  const n = finiteNum(v);
  return n !== null && n >= 0 ? n : 0;
};

/**
 * Venue instruments to try for one MEXC symbol, with the price multiplier m that maps the venue's
 * price onto MEXC's (MEXC price = venue price × m; MEXC base qty = venue base qty ÷ m):
 *   SOL_USDT      -> SOL (m 1), 1000SOL (m 1/1000)
 *   1000PEPE_USDT -> 1000PEPE (m 1), PEPE (m 1000)
 */
export function venueCandidates(mexcSymbol: string): Array<{ base: string; m: number }> {
  const raw = mexcSymbol.toUpperCase().replace(/_USDT$/, "");
  if (!/^[A-Z0-9]{1,20}$/.test(raw)) return [];
  const stripped = stripMultiplier(raw);
  if (stripped !== raw) return [{ base: raw, m: 1 }, { base: stripped, m: Number(raw.slice(0, raw.length - stripped.length)) }];
  return [{ base: raw, m: 1 }, { base: `1000${raw}`, m: 1 / 1000 }];
}

/* ------------------------------------------------------------------ */
/* Builders (validate + rescale)                                       */
/* ------------------------------------------------------------------ */

function kline(t: unknown, o: unknown, h: unknown, l: unknown, c: unknown, baseVol: unknown, usd: unknown, m: number): ContractKline | null {
  const ts = num(t);
  const [O, H, L, C] = [priceNum(o), priceNum(h), priceNum(l), priceNum(c)];
  if (ts === null || O === null || H === null || L === null || C === null) return null;
  const tms = normalizeTimestampMs(ts);
  if (!saneTs(tms) || H < Math.max(O, C, L) || L > Math.min(O, C)) return null;
  return { timestamp: tms, open: O * m, high: H * m, low: L * m, close: C * m, vol: nonNeg(baseVol) / m, amount: nonNeg(usd) };
}

function trade(id: string, p: unknown, baseQty: unknown, side: 1 | 2, t: unknown, m: number): ContractTrade | null {
  const price = priceNum(p);
  const q = pos(baseQty);
  const ts0 = num(t);
  if (price === null || q === null || ts0 === null) return null;
  const ts = normalizeTimestampMs(ts0);
  if (!saneTs(ts)) return null;
  return { id, price: price * m, vol: q / m, side, openFlag: 3, timestampMs: ts };
}

const chrono = <T extends { timestamp?: number; timestampMs?: number }>(xs: T[], cap: number) =>
  xs.sort((a, b) => (a.timestamp ?? a.timestampMs ?? 0) - (b.timestamp ?? b.timestampMs ?? 0)).slice(-cap);

function finishTicker(
  partial: Partial<Omit<ContractTicker, "lastPrice">> & { lastPrice?: number | null },
  candles: ContractKline[],
  m: number,
): ContractTicker {
  const lastClose = candles[candles.length - 1]?.close ?? 0;
  const last = partial.lastPrice && partial.lastPrice > 0 ? partial.lastPrice * m : lastClose;
  const p = (v: number | null | undefined, fallback: number) => (v && v > 0 ? v * m : fallback);
  return {
    lastPrice: last,
    fairPrice: p(partial.fairPrice, last),
    indexPrice: p(partial.indexPrice, last),
    fundingRate: Number.isFinite(partial.fundingRate) ? (partial.fundingRate as number) : 0,
    amount24: partial.amount24 && partial.amount24 > 0 ? partial.amount24 : 0,
    volume24: partial.volume24 && partial.volume24 > 0 ? partial.volume24 / m : 0,
    riseFallRate: Number.isFinite(partial.riseFallRate) ? (partial.riseFallRate as number) : 0,
    high24Price: p(partial.high24Price, last),
    lower24Price: p(partial.lower24Price, last),
    holdVol: 0,
    timestamp: Date.now(),
  };
}

/** Settles a request that may fail without failing the venue (trades, ticker extras). */
async function soft<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

/* ------------------------------------------------------------------ */
/* Bybit V5 linear                                                     */
/* ------------------------------------------------------------------ */
async function bybit(base: string, m: number, f: FetchJson): Promise<VenueOutcome> {
  const sym = `${base}USDT`;
  const B = "https://api.bybit.com/v5/market";
  const k = await f(`${B}/kline?category=linear&symbol=${sym}&interval=1&limit=${KLINES}`);
  if (k.status !== 200 || !isObj(k.body)) return { kind: "error", message: `Bybit HTTP ${k.status}` };
  if (k.body.retCode !== 0) return k.body.retCode === 10001 ? { kind: "unlisted" } : { kind: "error", message: `Bybit retCode ${String(k.body.retCode)}` };
  const list = isObj(k.body.result) && Array.isArray(k.body.result.list) ? k.body.result.list : [];
  // result.list is newest first: [startTimeMs, open, high, low, close, volume(base), turnover(USDT)]
  const candles = chrono(
    list.flatMap((r) => (Array.isArray(r) ? [kline(r[0], r[1], r[2], r[3], r[4], r[5], r[6], m)] : [])).filter((x): x is ContractKline => !!x),
    KLINES,
  );
  if (!candles.length) return { kind: "unlisted" };
  const [tr, tk] = await Promise.all([
    soft(f(`${B}/recent-trade?category=linear&symbol=${sym}&limit=${TRADES}`), null),
    soft(f(`${B}/tickers?category=linear&symbol=${sym}`), null),
  ]);
  const tList = tr && isObj(tr.body) && isObj(tr.body.result) && Array.isArray(tr.body.result.list) ? tr.body.result.list : [];
  const deals = chrono(
    tList.flatMap((d, i) =>
      isObj(d) ? [trade(`BYBIT:${String(d.execId ?? i)}`, d.price, d.size, d.side === "Sell" ? 2 : 1, d.time, m)] : [],
    ).filter((x): x is ContractTrade => !!x),
    TRADES,
  );
  const t0 = tk && isObj(tk.body) && isObj(tk.body.result) && Array.isArray(tk.body.result.list) ? tk.body.result.list[0] : null;
  const t = isObj(t0) ? t0 : {};
  const ticker = finishTicker(
    {
      lastPrice: pos(t.lastPrice),
      fairPrice: pos(t.markPrice) ?? undefined,
      indexPrice: pos(t.indexPrice) ?? undefined,
      fundingRate: num(t.fundingRate) ?? undefined,
      amount24: pos(t.turnover24h) ?? undefined,
      volume24: pos(t.volume24h) ?? undefined,
      riseFallRate: num(t.price24hPcnt) ?? undefined,
      high24Price: pos(t.highPrice24h) ?? undefined,
      lower24Price: pos(t.lowPrice24h) ?? undefined,
    },
    candles,
    m,
  );
  return { kind: "ok", history: { source: "BYBIT", venueSymbol: sym, candles, deals, ticker } };
}

/* ------------------------------------------------------------------ */
/* Binance USD-M futures                                               */
/* ------------------------------------------------------------------ */
async function binance(base: string, m: number, f: FetchJson): Promise<VenueOutcome> {
  const sym = `${base}USDT`;
  const B = "https://fapi.binance.com/fapi/v1";
  const k = await f(`${B}/klines?symbol=${sym}&interval=1m&limit=${KLINES}`);
  if (k.status === 400 && isObj(k.body) && k.body.code === -1121) return { kind: "unlisted" };
  if (k.status !== 200 || !Array.isArray(k.body)) return { kind: "error", message: `Binance HTTP ${k.status}` };
  // [openTime, open, high, low, close, volume(base), closeTime, quoteAssetVolume, ...]
  const candles = chrono(
    k.body.flatMap((r) => (Array.isArray(r) ? [kline(r[0], r[1], r[2], r[3], r[4], r[5], r[7], m)] : [])).filter((x): x is ContractKline => !!x),
    KLINES,
  );
  if (!candles.length) return { kind: "unlisted" };
  const [tr, prem, day] = await Promise.all([
    soft(f(`${B}/aggTrades?symbol=${sym}&limit=${TRADES}`), null),
    soft(f(`${B}/premiumIndex?symbol=${sym}`), null),
    soft(f(`${B}/ticker/24hr?symbol=${sym}`), null),
  ]);
  const deals = chrono(
    (tr && Array.isArray(tr.body) ? tr.body : [])
      // m = buyer is the maker -> the aggressor sold
      .flatMap((d) => (isObj(d) ? [trade(`BINANCE:${String(d.a)}`, d.p, d.q, d.m === true ? 2 : 1, d.T, m)] : []))
      .filter((x): x is ContractTrade => !!x),
    TRADES,
  );
  const p = prem && isObj(prem.body) ? prem.body : {};
  const d = day && isObj(day.body) ? day.body : {};
  const pct = num(d.priceChangePercent);
  const ticker = finishTicker(
    {
      lastPrice: pos(d.lastPrice),
      fairPrice: pos(p.markPrice) ?? undefined,
      indexPrice: pos(p.indexPrice) ?? undefined,
      fundingRate: num(p.lastFundingRate) ?? undefined,
      amount24: pos(d.quoteVolume) ?? undefined,
      volume24: pos(d.volume) ?? undefined,
      riseFallRate: pct === null ? undefined : pct / 100,
      high24Price: pos(d.highPrice) ?? undefined,
      lower24Price: pos(d.lowPrice) ?? undefined,
    },
    candles,
    m,
  );
  return { kind: "ok", history: { source: "BINANCE", venueSymbol: sym, candles, deals, ticker } };
}

/* ------------------------------------------------------------------ */
/* OKX perpetual swaps                                                 */
/* ------------------------------------------------------------------ */
const okxData = (r: { body: unknown } | null): unknown[] =>
  r && isObj(r.body) && r.body.code === "0" && Array.isArray(r.body.data) ? r.body.data : [];

async function okx(base: string, m: number, f: FetchJson): Promise<VenueOutcome> {
  const inst = `${base}-USDT-SWAP`;
  const B = "https://www.okx.com/api/v5";
  const k = await f(`${B}/market/candles?instId=${inst}&bar=1m&limit=${KLINES}`);
  if (!isObj(k.body)) return { kind: "error", message: `OKX HTTP ${k.status}` };
  if (k.body.code === "51001") return { kind: "unlisted" };
  if (k.status !== 200 || k.body.code !== "0" || !Array.isArray(k.body.data)) return { kind: "error", message: `OKX code ${String(k.body.code)}` };
  // newest first: [ts, o, h, l, c, vol(contracts), volCcy(base), volCcyQuote(USDT), confirm]
  const candles = chrono(
    k.body.data.flatMap((r) => (Array.isArray(r) ? [kline(r[0], r[1], r[2], r[3], r[4], r[6], r[7], m)] : [])).filter((x): x is ContractKline => !!x),
    KLINES,
  );
  if (!candles.length) return { kind: "unlisted" };
  const [tr, tk, mark, fund, ins] = await Promise.all([
    soft(f(`${B}/market/trades?instId=${inst}&limit=${TRADES}`), null),
    soft(f(`${B}/market/ticker?instId=${inst}`), null),
    soft(f(`${B}/public/mark-price?instType=SWAP&instId=${inst}`), null),
    soft(f(`${B}/public/funding-rate?instId=${inst}`), null),
    soft(f(`${B}/public/instruments?instType=SWAP&instId=${inst}`), null),
  ]);
  // Trade `sz` is in contracts: base = sz × ctVal (linear swaps quote ctVal in the base coin).
  const insRow = okxData(ins)[0];
  const ctVal = isObj(insRow) ? pos(insRow.ctVal) : null;
  const deals = ctVal
    ? chrono(
        okxData(tr)
          .flatMap((d) => {
            if (!isObj(d)) return [];
            const sz = pos(d.sz);
            return [trade(`OKX:${String(d.tradeId)}`, d.px, sz === null ? null : sz * ctVal, d.side === "buy" ? 1 : 2, d.ts, m)];
          })
          .filter((x): x is ContractTrade => !!x),
        TRADES,
      )
    : [];
  const t = (okxData(tk)[0] ?? {}) as Obj;
  const mk = (okxData(mark)[0] ?? {}) as Obj;
  const fr = (okxData(fund)[0] ?? {}) as Obj;
  const last = pos(t.last);
  const open24 = pos(t.open24h);
  const baseVol24 = pos(t.volCcy24h);
  const ticker = finishTicker(
    {
      lastPrice: last,
      fairPrice: pos(mk.markPx) ?? undefined,
      fundingRate: num(fr.fundingRate) ?? undefined,
      amount24: baseVol24 && last ? baseVol24 * last : undefined,
      volume24: baseVol24 ?? undefined,
      riseFallRate: last && open24 ? last / open24 - 1 : undefined,
      high24Price: pos(t.high24h) ?? undefined,
      lower24Price: pos(t.low24h) ?? undefined,
    },
    candles,
    m,
  );
  return { kind: "ok", history: { source: "OKX", venueSymbol: inst, candles, deals, ticker } };
}

/* ------------------------------------------------------------------ */
/* Gate.io USDT futures                                                */
/* ------------------------------------------------------------------ */
const GATE = "https://api.gateio.ws/api/v4/futures/usdt";

/** Server-safe default: per-contract lookup (null when Gate doesn't list it). */
export function gateMultiplierVia(f: FetchJson) {
  return async (contract: string): Promise<number | null> => {
    const r = await f(`${GATE}/contracts/${contract}`);
    if (r.status === 400 || r.status === 404) return null;
    if (r.status !== 200 || !isObj(r.body)) throw new Error(`Gate HTTP ${r.status}`);
    return pos(r.body.quanto_multiplier);
  };
}

async function gate(base: string, m: number, f: FetchJson, mult: (c: string) => Promise<number | null>): Promise<VenueOutcome> {
  const c = `${base}_USDT`;
  const q = await mult(c);
  if (q === null) return { kind: "unlisted" };
  // `limit` alone (no from/to): the latest N candles. v = contracts, sum = USDT turnover.
  const k = await f(`${GATE}/candlesticks?contract=${c}&interval=1m&limit=${KLINES}`);
  if (k.status === 400) return { kind: "unlisted" };
  if (k.status !== 200 || !Array.isArray(k.body)) return { kind: "error", message: `Gate HTTP ${k.status}` };
  const candles = chrono(
    k.body
      .flatMap((r) => {
        if (!isObj(r)) return [];
        const v = num(r.v);
        return [kline(r.t, r.o, r.h, r.l, r.c, v === null ? 0 : Math.abs(v) * q, r.sum, m)];
      })
      .filter((x): x is ContractKline => !!x),
    KLINES,
  );
  if (!candles.length) return { kind: "unlisted" };
  const [tr, tk] = await Promise.all([soft(f(`${GATE}/trades?contract=${c}&limit=${TRADES}`), null), soft(f(`${GATE}/tickers?contract=${c}`), null)]);
  const deals = chrono(
    (tr && Array.isArray(tr.body) ? tr.body : [])
      .flatMap((d) => {
        if (!isObj(d)) return [];
        const size = num(d.size);
        if (size === null || size === 0) return [];
        // create_time_ms is in seconds with a fractional part on this endpoint; trade() scales < 1e12 to ms.
        return [trade(`GATE:${String(d.id)}`, d.price, Math.abs(size) * q, size > 0 ? 1 : 2, d.create_time_ms ?? d.create_time, m)];
      })
      .filter((x): x is ContractTrade => !!x),
    TRADES,
  );
  const t0 = tk && Array.isArray(tk.body) ? tk.body[0] : null;
  const t = isObj(t0) ? t0 : {};
  const pct = num(t.change_percentage);
  const ticker = finishTicker(
    {
      lastPrice: pos(t.last),
      fairPrice: pos(t.mark_price) ?? undefined,
      indexPrice: pos(t.index_price) ?? undefined,
      fundingRate: num(t.funding_rate) ?? undefined,
      amount24: pos(t.volume_24h_quote) ?? undefined,
      volume24: pos(t.volume_24h_base) ?? undefined,
      riseFallRate: pct === null ? undefined : pct / 100,
      high24Price: pos(t.high_24h) ?? undefined,
      lower24Price: pos(t.low_24h) ?? undefined,
    },
    candles,
    m,
  );
  return { kind: "ok", history: { source: "GATE", venueSymbol: c, candles, deals, ticker } };
}

/* ------------------------------------------------------------------ */
/* Waterfall                                                           */
/* ------------------------------------------------------------------ */

/**
 * Tries each venue in order (Bybit -> Binance -> OKX -> Gate) and each instrument candidate, until
 * one returns at least one valid Min1 candle whose price matches `priceHint` (when given).
 * Never throws: failures are reported in `attempts`.
 */
export async function fetchVenueHistory(
  mexcSymbol: string,
  opts: VenueOptions,
): Promise<{ history: VenueHistory | null; attempts: Attempt[] }> {
  const attempts: Attempt[] = [];
  const cands = venueCandidates(mexcSymbol);
  const gateMult = opts.gateMultiplier ?? gateMultiplierVia(opts.fetchJson);
  for (const venue of opts.venues ?? VENUE_ORDER) {
    if (opts.skip?.has(venue)) {
      attempts.push({ source: venue, outcome: "skipped" });
      continue;
    }
    let outcome: Attempt["outcome"] = "unlisted";
    let detail: string | undefined;
    for (const { base, m } of cands) {
      let r: VenueOutcome;
      try {
        r =
          venue === "BYBIT"
            ? await bybit(base, m, opts.fetchJson)
            : venue === "BINANCE"
              ? await binance(base, m, opts.fetchJson)
              : venue === "OKX"
                ? await okx(base, m, opts.fetchJson)
                : await gate(base, m, opts.fetchJson, gateMult);
      } catch (e) {
        r = { kind: "error", message: e instanceof Error ? e.message : "request failed" };
      }
      if (r.kind === "ok") {
        const hint = opts.priceHint;
        const last = r.history.ticker.lastPrice;
        if (hint && hint > 0 && last > 0 && Math.abs(last / hint - 1) > 0.25) {
          detail = `${r.history.venueSymbol} price ${last} ≠ MEXC ${hint}`;
          continue; // a different asset or multiplier under the same ticker
        }
        attempts.push({ source: venue, outcome: "ok", detail: r.history.venueSymbol });
        return { history: r.history, attempts };
      }
      if (r.kind === "error") {
        outcome = "error";
        detail = r.message;
        break; // the venue itself is failing (blocked, down): don't retry other candidates there
      }
    }
    attempts.push({ source: venue, outcome, detail });
  }
  return { history: null, attempts };
}

/* ------------------------------------------------------------------ */
/* Klines for one bias timeframe (drawer TF dropdown)                  */
/* ------------------------------------------------------------------ */

export interface VenueKlines {
  source: VenueId;
  venueSymbol: string;
  /** Oldest first, ≤ 200, already folded to the timeframe. vol = base coin, amount = USDT. */
  candles: ContractKline[];
}

type KlineFetch = (base: string, m: number, f: FetchJson, gateMult: (c: string) => Promise<number | null>) => Promise<
  { kind: "ok"; venueSymbol: string; raw: ContractKline[] } | { kind: "unlisted" } | { kind: "error"; message: string }
>;

const asKlines = (rows: unknown[], pick: (r: unknown) => ContractKline | null) =>
  rows.map(pick).filter((x): x is ContractKline => !!x);

function klineFetchers(tf: BiasTimeframe): Record<VenueId, KlineFetch> {
  return {
    BYBIT: async (base, m, f) => {
      const v = BYBIT_INTERVALS[tf];
      const sym = `${base}USDT`;
      const k = await f(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${v.interval}&limit=${sourceLimit(v)}`);
      if (k.status !== 200 || !isObj(k.body)) return { kind: "error", message: `Bybit HTTP ${k.status}` };
      if (k.body.retCode !== 0) return k.body.retCode === 10001 ? { kind: "unlisted" } : { kind: "error", message: `Bybit retCode ${String(k.body.retCode)}` };
      const list = isObj(k.body.result) && Array.isArray(k.body.result.list) ? k.body.result.list : [];
      return { kind: "ok", venueSymbol: sym, raw: asKlines(list, (r) => (Array.isArray(r) ? kline(r[0], r[1], r[2], r[3], r[4], r[5], r[6], m) : null)) };
    },
    BINANCE: async (base, m, f) => {
      const v = BINANCE_INTERVALS[tf];
      const sym = `${base}USDT`;
      const k = await f(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${v.interval}&limit=${sourceLimit(v)}`);
      if (k.status === 400 && isObj(k.body) && k.body.code === -1121) return { kind: "unlisted" };
      if (k.status !== 200 || !Array.isArray(k.body)) return { kind: "error", message: `Binance HTTP ${k.status}` };
      return { kind: "ok", venueSymbol: sym, raw: asKlines(k.body, (r) => (Array.isArray(r) ? kline(r[0], r[1], r[2], r[3], r[4], r[5], r[7], m) : null)) };
    },
    OKX: async (base, m, f) => {
      const v = OKX_INTERVALS[tf];
      const inst = `${base}-USDT-SWAP`;
      const k = await f(`https://www.okx.com/api/v5/market/candles?instId=${inst}&bar=${v.interval}&limit=${sourceLimit(v)}`);
      if (!isObj(k.body)) return { kind: "error", message: `OKX HTTP ${k.status}` };
      if (k.body.code === "51001") return { kind: "unlisted" };
      if (k.status !== 200 || k.body.code !== "0" || !Array.isArray(k.body.data)) return { kind: "error", message: `OKX code ${String(k.body.code)}` };
      return { kind: "ok", venueSymbol: inst, raw: asKlines(k.body.data, (r) => (Array.isArray(r) ? kline(r[0], r[1], r[2], r[3], r[4], r[6], r[7], m) : null)) };
    },
    GATE: async (base, m, f, gateMult) => {
      const v = GATE_INTERVALS[tf];
      const c = `${base}_USDT`;
      const q = await gateMult(c);
      if (q === null) return { kind: "unlisted" };
      const k = await f(`${GATE}/candlesticks?contract=${c}&interval=${v.interval}&limit=${sourceLimit(v)}`);
      if (k.status === 400) return { kind: "unlisted" };
      if (k.status !== 200 || !Array.isArray(k.body)) return { kind: "error", message: `Gate HTTP ${k.status}` };
      return {
        kind: "ok",
        venueSymbol: c,
        raw: asKlines(k.body, (r) => {
          if (!isObj(r)) return null;
          const vv = num(r.v);
          return kline(r.t, r.o, r.h, r.l, r.c, vv === null ? 0 : Math.abs(vv) * q, r.sum, m);
        }),
      };
    },
  };
}

const VENUE_INTERVALS: Record<VenueId, Record<BiasTimeframe, VenueInterval>> = {
  BYBIT: BYBIT_INTERVALS,
  BINANCE: BINANCE_INTERVALS,
  OKX: OKX_INTERVALS,
  GATE: GATE_INTERVALS,
};

/**
 * Candles for one bias timeframe from Bybit -> Binance -> OKX -> Gate.io (same candidates,
 * multipliers, price guard and unlisted detection as fetchVenueHistory). Never throws.
 */
export async function fetchVenueKlines(
  mexcSymbol: string,
  tf: BiasTimeframe,
  opts: VenueOptions,
): Promise<{ klines: VenueKlines | null; attempts: Attempt[] }> {
  const attempts: Attempt[] = [];
  const cands = venueCandidates(mexcSymbol);
  const gateMult = opts.gateMultiplier ?? gateMultiplierVia(opts.fetchJson);
  const fetchers = klineFetchers(tf);
  for (const venue of opts.venues ?? VENUE_ORDER) {
    if (opts.skip?.has(venue)) {
      attempts.push({ source: venue, outcome: "skipped" });
      continue;
    }
    let outcome: Attempt["outcome"] = "unlisted";
    let detail: string | undefined;
    for (const { base, m } of cands) {
      let r: Awaited<ReturnType<KlineFetch>>;
      try {
        r = await fetchers[venue](base, m, opts.fetchJson, gateMult);
      } catch (e) {
        r = { kind: "error", message: e instanceof Error ? e.message : "request failed" };
      }
      if (r.kind === "ok") {
        const candles = toTimeframe(r.raw, tf, VENUE_INTERVALS[venue][tf]);
        if (!candles.length) continue;
        const hint = opts.priceHint;
        const last = candles[candles.length - 1].close;
        if (hint && hint > 0 && last > 0 && Math.abs(last / hint - 1) > 0.25) {
          detail = `${r.venueSymbol} price ${last} ≠ MEXC ${hint}`;
          continue;
        }
        attempts.push({ source: venue, outcome: "ok", detail: r.venueSymbol });
        return { klines: { source: venue, venueSymbol: r.venueSymbol, candles }, attempts };
      }
      if (r.kind === "error") {
        outcome = "error";
        detail = r.message;
        break;
      }
    }
    attempts.push({ source: venue, outcome, detail });
  }
  return { klines: null, attempts };
}
