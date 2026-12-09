import { mapLimit } from "../mexc.ts";
import { normalizeTimestampMs, priceNum, saneTs } from "../sanitize.ts";
import type { BootstrapPayload, BootstrapSource, BootstrapSymbol, UniverseItem } from "../types.ts";
import { fetchJsonStatus } from "./upstream.ts";

/**
 * Baseline Min5 candles for the scanner when MEXC REST is blocked: the most liquid USDT perpetuals
 * from another venue, mapped onto MEXC names ("BTCUSDT" -> "BTC_USDT"). Venue turnover is not MEXC
 * turnover, so the payload is tagged with its `source`; the client re-anchors each symbol on its
 * first MEXC WebSocket tick, rescales the candle turnover to MEXC's, and hides symbols MEXC never
 * ticks (listed on the venue but not on MEXC).
 *
 * Order: Binance -> Bybit (as specified), then OKX -> Gate.io (extra resilience: Binance and Bybit
 * both refuse some cloud regions).
 */

const TOP_N = 150;
const KLINE_LIMIT = 24;
const TIMEOUT_MS = 4_000;
const BUDGET_MS = 20_000;

interface Row {
  venueSymbol: string;
  symbol: string; // MEXC form
  last: number;
  turnover24: number;
  baseVol24: number;
  /** 24h change as a fraction, when the venue reports it. */
  change24?: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const n = (v: unknown): number => {
  const x = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(x) ? x : Number.NaN;
};

interface Venue {
  source: Exclude<BootstrapSource, "MEXC">;
  concurrency: number;
  list: string;
  parseList: (body: unknown) => Row[];
  klines: (venueSymbol: string) => string;
  /** Rows -> chronological [t(ms), o, c, turnover(USDT)]. */
  parseKlines: (body: unknown) => Array<[number, number, number, number]>;
}

const toMexc = (base: string) => (/^[A-Z0-9]{1,20}$/.test(base) ? `${base}_USDT` : null);
const quad = (t: unknown, o: unknown, c: unknown, a: unknown): [number, number, number, number] | null => {
  const ts = normalizeTimestampMs(n(t));
  const O = priceNum(o);
  const C = priceNum(c);
  const A = n(a);
  return saneTs(ts) && O && C && A >= 0 ? [ts, O, C, A] : null;
};
const okxData = (b: unknown): unknown[] => (isObj(b) && b.code === "0" && Array.isArray(b.data) ? b.data : []);
const bybitList = (b: unknown): unknown[] => (isObj(b) && b.retCode === 0 && isObj(b.result) && Array.isArray(b.result.list) ? b.result.list : []);

const VENUES: Venue[] = [
  {
    source: "BINANCE",
    concurrency: 15,
    list: "https://fapi.binance.com/fapi/v1/ticker/24hr",
    parseList: (b) =>
      (Array.isArray(b) ? b : []).flatMap((t) => {
        if (!isObj(t) || typeof t.symbol !== "string") return [];
        const m = /^([A-Z0-9]+)USDT$/.exec(t.symbol);
        const symbol = m && toMexc(m[1]);
        return symbol ? [{ venueSymbol: t.symbol, symbol, last: n(t.lastPrice), turnover24: n(t.quoteVolume), baseVol24: n(t.volume), change24: n(t.priceChangePercent) / 100 }] : [];
      }),
    klines: (s) => `https://fapi.binance.com/fapi/v1/klines?symbol=${s}&interval=5m&limit=${KLINE_LIMIT}`,
    parseKlines: (b) => (Array.isArray(b) ? b : []).flatMap((r) => (Array.isArray(r) ? [quad(r[0], r[1], r[4], r[7])] : [])).filter((x) => x !== null),
  },
  {
    source: "BYBIT",
    concurrency: 15,
    list: "https://api.bybit.com/v5/market/tickers?category=linear",
    parseList: (b) =>
      bybitList(b).flatMap((t) => {
        if (!isObj(t) || typeof t.symbol !== "string") return [];
        const m = /^([A-Z0-9]+)USDT$/.exec(t.symbol);
        const symbol = m && toMexc(m[1]);
        return symbol ? [{ venueSymbol: t.symbol, symbol, last: n(t.lastPrice), turnover24: n(t.turnover24h), baseVol24: n(t.volume24h), change24: n(t.price24hPcnt) }] : [];
      }),
    klines: (s) => `https://api.bybit.com/v5/market/kline?category=linear&symbol=${s}&interval=5&limit=${KLINE_LIMIT}`,
    // newest first: [start, open, high, low, close, volume, turnover]
    parseKlines: (b) => bybitList(b).flatMap((r) => (Array.isArray(r) ? [quad(r[0], r[1], r[4], r[6])] : [])).filter((x) => x !== null),
  },
  {
    source: "OKX",
    concurrency: 6, // OKX candles: 40 requests / 2s per IP
    list: "https://www.okx.com/api/v5/market/tickers?instType=SWAP",
    parseList: (b) =>
      okxData(b).flatMap((t) => {
        if (!isObj(t) || typeof t.instId !== "string") return [];
        const m = /^([A-Z0-9]+)-USDT-SWAP$/.exec(t.instId);
        const symbol = m && toMexc(m[1]);
        const last = n(t.last);
        const baseVol = n(t.volCcy24h);
        return symbol ? [{ venueSymbol: t.instId, symbol, last, turnover24: baseVol * last, baseVol24: baseVol, change24: last / n(t.open24h) - 1 }] : [];
      }),
    klines: (s) => `https://www.okx.com/api/v5/market/candles?instId=${s}&bar=5m&limit=${KLINE_LIMIT}`,
    // newest first: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
    parseKlines: (b) => okxData(b).flatMap((r) => (Array.isArray(r) ? [quad(r[0], r[1], r[4], r[7])] : [])).filter((x) => x !== null),
  },
  {
    source: "GATE",
    concurrency: 6, // Gate public futures endpoints: 200 requests / 10s
    list: "https://api.gateio.ws/api/v4/futures/usdt/tickers",
    parseList: (b) =>
      (Array.isArray(b) ? b : []).flatMap((t) => {
        if (!isObj(t) || typeof t.contract !== "string") return [];
        const m = /^([A-Z0-9]+)_USDT$/.exec(t.contract);
        const symbol = m && toMexc(m[1]);
        return symbol ? [{ venueSymbol: t.contract, symbol, last: n(t.last), turnover24: n(t.volume_24h_quote), baseVol24: n(t.volume_24h_base), change24: n(t.change_percentage) / 100 }] : [];
      }),
    klines: (s) => `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${s}&interval=5m&limit=${KLINE_LIMIT}`,
    parseKlines: (b) => (Array.isArray(b) ? b : []).flatMap((r) => (isObj(r) ? [quad(r.t, r.o, r.c, r.sum)] : [])).filter((x) => x !== null),
  },
];

export interface ScannerFallbackResult {
  payload: BootstrapPayload | null;
  attempts: string[];
}

async function fromVenue(v: Venue, deadline: AbortSignal): Promise<BootstrapPayload> {
  const get = (url: string) => fetchJsonStatus(url, { timeoutMs: TIMEOUT_MS, signal: deadline, label: v.source, maxBytes: 8 * 1024 * 1024 });
  const list = await get(v.list);
  if (list.status !== 200) throw new Error(`${v.source} HTTP ${list.status}`);
  const seen = new Set<string>();
  const top = v
    .parseList(list.body)
    .filter((r) => r.last > 0 && r.turnover24 > 0 && !seen.has(r.symbol) && seen.add(r.symbol))
    .sort((a, b) => b.turnover24 - a.turnover24)
    .slice(0, TOP_N);
  if (!top.length) throw new Error(`${v.source}: empty ticker list`);
  const results = await mapLimit(top, v.concurrency, async (r) => {
    const k = await get(v.klines(r.venueSymbol));
    if (k.status !== 200) throw new Error(`HTTP ${k.status}`);
    return v.parseKlines(k.body).sort((a, b) => a[0] - b[0]).slice(-KLINE_LIMIT);
  });
  const symbols: BootstrapSymbol[] = [];
  let failed = 0;
  results.forEach((res, i) => {
    const rows = res.status === "fulfilled" ? res.value : [];
    if (!rows.length) {
      failed++;
      return;
    }
    const r = top[i];
    symbols.push({
      symbol: r.symbol,
      lastPrice: r.last,
      amount24: r.turnover24,
      volume24: Number.isFinite(r.baseVol24) ? r.baseVol24 : 0,
      k: { t: rows.map((x) => x[0]), o: rows.map((x) => x[1]), c: rows.map((x) => x[2]), a: rows.map((x) => x[3]) },
    });
  });
  // A venue that answered the list but failed most klines (rate limit, block) isn't good enough.
  if (symbols.length < Math.min(20, top.length / 2)) throw new Error(`${v.source}: only ${symbols.length}/${top.length} kline series`);
  return { generatedAt: Date.now(), interval: "Min5", source: v.source, symbols, failed };
}

/** Never throws: returns the first venue that produced a usable baseline, or null with the reasons. */
export async function buildBootstrapFallback(): Promise<ScannerFallbackResult> {
  const deadline = AbortSignal.timeout(BUDGET_MS);
  const attempts: string[] = [];
  for (const v of VENUES) {
    if (deadline.aborted) {
      attempts.push(`${v.source}:skipped(budget)`);
      continue;
    }
    try {
      const payload = await fromVenue(v, deadline);
      attempts.push(`${v.source}:ok(${payload.symbols.length})`);
      return { payload, attempts };
    } catch (e) {
      attempts.push(`${v.source}:error(${e instanceof Error ? e.message.slice(0, 60) : "failed"})`);
    }
  }
  return { payload: null, attempts };
}

/**
 * Lookup-list fallback when MEXC's ticker list is blocked: the first venue's USDT perpetuals mapped
 * onto MEXC names (most liquid first). Display only. It is never used as the contract route's
 * allowlist, which stays MEXC-only, so a coin missing from another venue can't be refused.
 */
export async function fetchFallbackUniverse(): Promise<{ items: UniverseItem[]; source: string } | null> {
  const deadline = AbortSignal.timeout(10_000);
  for (const v of VENUES) {
    try {
      const r = await fetchJsonStatus(v.list, { timeoutMs: TIMEOUT_MS, signal: deadline, label: v.source, maxBytes: 8 * 1024 * 1024 });
      if (r.status !== 200) continue;
      const seen = new Set<string>();
      const items = v
        .parseList(r.body)
        .filter((x) => x.last > 0 && x.turnover24 > 0 && !seen.has(x.symbol) && seen.add(x.symbol))
        .sort((a, b) => b.turnover24 - a.turnover24)
        .map((x) => ({
          symbol: x.symbol,
          lastPrice: x.last,
          amount24: x.turnover24,
          riseFallRate: Number.isFinite(x.change24) ? (x.change24 as number) : 0,
        }));
      if (items.length) return { items, source: v.source };
    } catch {
      /* next venue */
    }
  }
  return null;
}
