import { mapLimit } from "../mexc.ts";
import { normalizeTimestampMs, priceNum, saneTs } from "../sanitize.ts";
import type { BootstrapPayload, BootstrapSource, BootstrapSymbol, ContractKline, UniverseItem } from "../types.ts";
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

type Bar = [number, number, number, number, number, number];

interface Venue {
  source: Exclude<BootstrapSource, "MEXC">;
  concurrency: number;
  list: string;
  parseList: (body: unknown) => Row[];
  klines: (venueSymbol: string, minutes: 5 | 15, limit: number) => string;
  /** Rows -> [t(ms), o, c, turnover(USDT), h, l], in the venue's order. */
  parseKlines: (body: unknown) => Bar[];
}

const toMexc = (base: string) => (/^[A-Z0-9]{1,20}$/.test(base) ? `${base}_USDT` : null);
const bar = (t: unknown, o: unknown, c: unknown, a: unknown, h: unknown, l: unknown): Bar | null => {
  const ts = normalizeTimestampMs(n(t));
  const O = priceNum(o);
  const C = priceNum(c);
  const H = priceNum(h);
  const L = priceNum(l);
  const A = n(a);
  return saneTs(ts) && O && C && H && L && A >= 0 ? [ts, O, C, A, H, L] : null;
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
    klines: (s, m, limit) => `https://fapi.binance.com/fapi/v1/klines?symbol=${s}&interval=${m}m&limit=${limit}`,
    parseKlines: (b) => (Array.isArray(b) ? b : []).flatMap((r) => (Array.isArray(r) ? [bar(r[0], r[1], r[4], r[7], r[2], r[3])] : [])).filter((x) => x !== null),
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
    klines: (s, m, limit) => `https://api.bybit.com/v5/market/kline?category=linear&symbol=${s}&interval=${m}&limit=${limit}`,
    // newest first: [start, open, high, low, close, volume, turnover]
    parseKlines: (b) => bybitList(b).flatMap((r) => (Array.isArray(r) ? [bar(r[0], r[1], r[4], r[6], r[2], r[3])] : [])).filter((x) => x !== null),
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
    klines: (s, m, limit) => `https://www.okx.com/api/v5/market/candles?instId=${s}&bar=${m}m&limit=${limit}`,
    // newest first: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
    parseKlines: (b) => okxData(b).flatMap((r) => (Array.isArray(r) ? [bar(r[0], r[1], r[4], r[7], r[2], r[3])] : [])).filter((x) => x !== null),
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
    klines: (s, m, limit) => `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${s}&interval=${m}m&limit=${limit}`,
    parseKlines: (b) => (Array.isArray(b) ? b : []).flatMap((r) => (isObj(r) ? [bar(r.t, r.o, r.c, r.sum, r.h, r.l)] : [])).filter((x) => x !== null),
  },
];

export interface ScannerFallbackResult {
  payload: BootstrapPayload | null;
  attempts: string[];
}

/** The venue's most liquid contracts, each with its candles (oldest first; [] when that request failed). */
async function venueCandles(v: Venue, minutes: 5 | 15, limit: number, deadline: AbortSignal): Promise<Array<{ row: Row; bars: Bar[] }>> {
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
    const k = await get(v.klines(r.venueSymbol, minutes, limit));
    if (k.status !== 200) throw new Error(`HTTP ${k.status}`);
    return v.parseKlines(k.body).sort((a, b) => a[0] - b[0]).slice(-limit);
  });
  const out = results.map((res, i) => ({ row: top[i], bars: res.status === "fulfilled" ? res.value : [] }));
  // A venue that answered the list but failed most klines (rate limit, block) isn't good enough.
  const ok = out.filter((x) => x.bars.length).length;
  if (ok < Math.min(20, top.length / 2)) throw new Error(`${v.source}: only ${ok}/${top.length} kline series`);
  return out;
}

async function fromVenue(v: Venue, deadline: AbortSignal): Promise<BootstrapPayload> {
  const symbols: BootstrapSymbol[] = [];
  let failed = 0;
  for (const { row: r, bars: rows } of await venueCandles(v, 5, KLINE_LIMIT, deadline)) {
    if (!rows.length) {
      failed++;
      continue;
    }
    symbols.push({
      symbol: r.symbol,
      lastPrice: r.last,
      amount24: r.turnover24,
      volume24: Number.isFinite(r.baseVol24) ? r.baseVol24 : 0,
      k: { t: rows.map((x) => x[0]), o: rows.map((x) => x[1]), c: rows.map((x) => x[2]), a: rows.map((x) => x[3]) },
    });
  }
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

/** A stand-in must be the same coin: some tickers mean different coins on different exchanges. */
const MAX_PRICE_GAP = 0.03;

/**
 * Candles for the contracts in `want()` from the other exchanges, each trying what the previous one
 * didn't have. Prices are scaled to MEXC's last price. `want` is re-read before every request, so
 * nothing is fetched that arrived from MEXC meanwhile. Never rejects.
 */
export async function fillFromVenues(
  want: () => readonly string[],
  mexcPrice: (symbol: string) => number | null,
  minutes: 5 | 15,
  limit: number,
  signal: AbortSignal,
  onBars: (row: Row, bars: Bar[], source: Venue["source"]) => void,
): Promise<void> {
  for (const v of VENUES) {
    if (signal.aborted || !want().length) return;
    const get = (url: string) => fetchJsonStatus(url, { timeoutMs: TIMEOUT_MS, signal, label: v.source, maxBytes: 8 * 1024 * 1024 });
    try {
      const list = await get(v.list);
      if (list.status !== 200) continue;
      const wanted = new Set(want());
      const rows = v.parseList(list.body).filter((r) => {
        const px = mexcPrice(r.symbol);
        return wanted.delete(r.symbol) && px !== null && r.turnover24 > 0 && Math.abs(px / r.last - 1) <= MAX_PRICE_GAP;
      });
      let refused = 0;
      await mapLimit(rows, v.concurrency, async (r) => {
        if (signal.aborted || refused >= 5 || !want().includes(r.symbol)) return;
        const res = await get(v.klines(r.venueSymbol, minutes, limit));
        if (res.status !== 200) return void refused++;
        const f = mexcPrice(r.symbol)! / r.last;
        const bars = v
          .parseKlines(res.body)
          .sort((a, b) => a[0] - b[0])
          .slice(-limit)
          .map(([t, o, c, a, h, l]): Bar => [t, o * f, c * f, a, h * f, l * f]);
        if (bars.length) onBars(r, bars, v.source);
      });
    } catch {
      /* next exchange */
    }
  }
}

/** Min15 candles of the first venue that answers, for the formation scan. null when none does. */
export async function fetchFallbackMin15(
  limit: number,
  deadline: AbortSignal,
): Promise<{ source: Venue["source"]; symbols: Array<{ symbol: string; klines: ContractKline[] }> } | null> {
  for (const v of VENUES) {
    if (deadline.aborted) break;
    try {
      const all = await venueCandles(v, 15, limit, deadline);
      return {
        source: v.source,
        symbols: all
          .filter((x) => x.bars.length)
          .map(({ row, bars }) => ({
            symbol: row.symbol,
            klines: bars.map(([timestamp, open, close, amount, high, low]) => ({ timestamp, open, high, low, close, vol: 0, amount })),
          })),
      };
    } catch {
      /* next venue */
    }
  }
  return null;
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
