import { coinId, MARKET_LABEL, MARKETS, parseCoinId, venueSymbol, type Market, type Venue } from "../coinId.ts";
import { scanFormations, type FormationsPayload } from "../formationScan.ts";
import { mapLimit } from "../mexc.ts";
import { normalizeTimestampMs, priceNum, saneTs } from "../sanitize.ts";
import { stripMultiplier } from "../symbol.ts";
import { foldCandles, TF_CANDLES, TF_MS, type BiasTimeframe } from "../timeframes.ts";
import type { BootstrapSymbol, ContractDetail, ContractKline, ListingsPayload, UniverseItem } from "../types.ts";
import { recentTickers, topTickers } from "./scannerPool.ts";
import { fetchJsonStatus } from "./upstream.ts";

/**
 * Coins listed from the exchanges other than MEXC: their coin lists, candles and contract sizes.
 * Binance and Bybit refuse some server regions; an exchange that doesn't answer is left out and named.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const n = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : Number.NaN);

export interface VenueCoin {
  base: string;
  last: number;
  /** 24h turnover in USDT, and the 24h change as a fraction. */
  amount24: number;
  /** In coins; 0 where the exchange gives turnover. Live turnover is counted in whichever it gives. */
  volume24: number;
  change24: number;
  high24: number;
  low24: number;
  funding: number;
}
interface VenueApi {
  list: string;
  /** Request body: the exchange only takes POST. */
  listBody?: string;
  rows: (b: unknown) => unknown[];
  coin: (r: Obj) => { sym: unknown; last: unknown; amount24: number; volume24?: number; open?: number; change?: number; high?: unknown; low?: unknown; funding?: unknown };
  /** Exchange name -> base, or null when it isn't a USDT perpetual we list. */
  base: (sym: string) => string | null;
  intervals: Partial<Record<BiasTimeframe, string>>;
  /** Most candles per request. */
  max: number;
  klines: (sym: string, interval: string, limit: number, ms: number) => { url: string; body?: string };
  /** Rows as [t, o, h, l, c, base volume, USDT]; the last two may be missing. */
  bars: (b: unknown) => unknown[][];
  /** Requests at a time. */
  parallel: number;
}
const before = (re: RegExp) => (s: string) => re.exec(s)?.[1] ?? null;
const plain = before(/^([A-Z0-9]{1,20})USDT$/);
const same = (...tfs: BiasTimeframe[]) => Object.fromEntries(tfs.map((t) => [t, t])) as Partial<Record<BiasTimeframe, string>>;
const data = (b: unknown): unknown => (isObj(b) ? b.data : null);
const rowsOf = (x: unknown) => arr(x).filter((r): r is unknown[] => Array.isArray(r));

const API: Record<Venue, VenueApi> = {
  BINANCE: {
    list: "https://fapi.binance.com/fapi/v1/ticker/24hr",
    rows: arr,
    coin: (r) => ({ sym: r.symbol, last: r.lastPrice, amount24: n(r.quoteVolume), change: n(r.priceChangePercent) / 100, high: r.highPrice, low: r.lowPrice }),
    base: plain,
    intervals: same("1m", "3m", "5m", "15m", "30m", "1h", "4h", "12h", "1d", "1w"),
    max: 1000,
    klines: (s, i, l) => ({ url: `https://fapi.binance.com/fapi/v1/klines?symbol=${s}&interval=${i}&limit=${l}` }),
    bars: (b) => rowsOf(b).map((r) => [r[0], r[1], r[2], r[3], r[4], r[5], r[7]]),
    parallel: 12,
  },
  OKX: {
    list: "https://www.okx.com/api/v5/market/tickers?instType=SWAP",
    rows: (b) => arr(data(b)),
    coin: (r) => ({ sym: r.instId, last: r.last, amount24: n(r.volCcy24h) * n(r.last), volume24: n(r.volCcy24h), open: n(r.open24h), high: r.high24h, low: r.low24h }),
    base: before(/^([A-Z0-9]{1,20})-USDT-SWAP$/),
    intervals: { ...same("1m", "3m", "5m", "15m", "30m"), "1h": "1H", "4h": "4H", "12h": "12Hutc", "1d": "1Dutc", "1w": "1Wutc" },
    max: 300,
    klines: (s, i, l) => ({ url: `https://www.okx.com/api/v5/market/candles?instId=${s}&bar=${i}&limit=${l}` }),
    bars: (b) => rowsOf(data(b)).map((r) => [r[0], r[1], r[2], r[3], r[4], r[6], r[7]]),
    parallel: 6, // 40 requests per 2s
  },
  BYBIT: {
    list: "https://api.bybit.com/v5/market/tickers?category=linear",
    rows: (b) => arr(isObj(b) && isObj(b.result) ? b.result.list : null),
    coin: (r) => ({ sym: r.symbol, last: r.lastPrice, amount24: n(r.turnover24h), change: n(r.price24hPcnt), high: r.highPrice24h, low: r.lowPrice24h, funding: r.fundingRate }),
    base: plain,
    intervals: { "1m": "1", "3m": "3", "5m": "5", "15m": "15", "30m": "30", "1h": "60", "4h": "240", "12h": "720", "1d": "D", "1w": "W" },
    max: 1000,
    klines: (s, i, l) => ({ url: `https://api.bybit.com/v5/market/kline?category=linear&symbol=${s}&interval=${i}&limit=${l}` }),
    bars: (b) => rowsOf(isObj(b) && isObj(b.result) ? b.result.list : null),
    parallel: 12,
  },
  BITGET: {
    list: "https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES",
    rows: (b) => arr(data(b)),
    coin: (r) => ({ sym: r.symbol, last: r.lastPr, amount24: n(r.usdtVolume), change: n(r.change24h), high: r.high24h, low: r.low24h, funding: r.fundingRate }),
    base: plain,
    intervals: { ...same("1m", "3m", "5m", "15m", "30m"), "1h": "1H", "4h": "4H", "12h": "12Hutc", "1d": "1Dutc", "1w": "1Wutc" },
    max: 1000,
    klines: (s, i, l) => ({ url: `https://api.bitget.com/api/v2/mix/market/candles?symbol=${s}&productType=USDT-FUTURES&granularity=${i}&limit=${l}` }),
    bars: (b) => rowsOf(data(b)),
    parallel: 8, // 20 requests per second
  },
  GATE: {
    list: "https://api.gateio.ws/api/v4/futures/usdt/tickers",
    rows: arr,
    coin: (r) => ({ sym: r.contract, last: r.last, amount24: n(r.volume_24h_quote), change: n(r.change_percentage) / 100, high: r.high_24h, low: r.low_24h, funding: r.funding_rate }),
    base: before(/^([A-Z0-9]{1,20})_USDT$/),
    intervals: same("1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"),
    max: 1999,
    klines: (s, i, l) => ({ url: `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${s}&interval=${i}&limit=${l}` }),
    bars: (b) => arr(b).flatMap((r) => (isObj(r) ? [[r.t, r.o, r.h, r.l, r.c, null, r.sum]] : [])),
    parallel: 6,
  },
  HYPER: {
    list: "https://api.hyperliquid.xyz/info",
    listBody: '{"type":"metaAndAssetCtxs"}',
    rows: (b) => {
      const [meta, ctxs] = arr(b);
      const names = isObj(meta) ? arr(meta.universe) : [];
      return arr(ctxs).map((c, i) => ({ ...(isObj(c) ? c : {}), name: isObj(names[i]) && names[i].isDelisted !== true ? names[i].name : null }));
    },
    coin: (r) => ({ sym: r.name, last: r.midPx ?? r.markPx, amount24: n(r.dayNtlVlm), open: n(r.prevDayPx), funding: r.funding }),
    base: (s) => before(/^([A-Z0-9]{1,20})$/)(s.replace(/^k(?=[A-Z])/, "1000")),
    intervals: same("1m", "3m", "5m", "15m", "30m", "1h", "4h", "12h", "1d", "1w"),
    max: 1000,
    klines: (coin, interval, l, ms) => {
      const endTime = Date.now();
      return { url: "https://api.hyperliquid.xyz/info", body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: endTime - l * ms, endTime } }) };
    },
    bars: (b) => arr(b).flatMap((r) => (isObj(r) ? [[r.t, r.o, r.h, r.l, r.c, r.v, null]] : [])),
    parallel: 4,
  },
  BINGX: {
    list: "https://open-api.bingx.com/openApi/swap/v2/quote/ticker",
    rows: (b) => arr(data(b)),
    coin: (r) => ({ sym: r.symbol, last: r.lastPrice, amount24: n(r.quoteVolume), change: n(r.priceChangePercent?.toString().replace("%", "")) / 100, high: r.highPrice, low: r.lowPrice }),
    // NCSKTSLA2USD and the like are its stock, index and commodity contracts under internal names.
    base: (s) => (/^NC[A-Z]{2}/.test(s) ? null : before(/^([A-Z0-9]{1,20})-USDT$/)(s)),
    intervals: same("1m", "3m", "5m", "15m", "30m", "1h", "4h", "12h", "1d", "1w"),
    max: 1000,
    klines: (s, i, l) => ({ url: `https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${s}&interval=${i}&limit=${l}` }),
    bars: (b) => arr(data(b)).flatMap((r) => (isObj(r) ? [[r.time, r.open, r.high, r.low, r.close, r.volume, null]] : [])),
    parallel: 5,
  },
  KUCOIN: {
    list: "https://api-futures.kucoin.com/api/v1/contracts/active",
    rows: (b) => arr(data(b)),
    coin: (r) => ({ sym: r.symbol, last: r.lastTradePrice, amount24: n(r.turnoverOf24h) / 2 /* counts both sides of a trade, unlike its stream */, change: n(r.priceChgPct), high: r.highPrice, low: r.lowPrice, funding: r.fundingFeeRate }),
    base: (s) => before(/^([A-Z0-9]{1,20})USDTM$/)(s)?.replace(/^XBT$/, "BTC") ?? null,
    intervals: { "1m": "1", "5m": "5", "15m": "15", "30m": "30", "1h": "60", "4h": "240", "12h": "720", "1d": "1440", "1w": "10080" },
    max: 200,
    klines: (s, i) => ({ url: `https://api-futures.kucoin.com/api/v1/kline/query?symbol=${s}&granularity=${i}` }),
    bars: (b) => rowsOf(data(b)).map((r) => [r[0], r[1], r[2], r[3], r[4], null, r[6]]),
    parallel: 5,
  },
  WEEX: {
    list: "https://api-contract.weex.com/capi/v3/market/ticker/24hr",
    rows: arr,
    coin: (r) => ({ sym: r.symbol, last: r.lastPrice, amount24: n(r.quoteVolume), change: n(r.priceChangePercent), high: r.highPrice, low: r.lowPrice }),
    base: plain,
    intervals: same("1m", "5m", "15m", "30m", "1h", "4h", "12h", "1d", "1w"),
    max: 1000,
    klines: (s, i, l) => ({ url: `https://api-contract.weex.com/capi/v3/market/klines?symbol=${s}&interval=${i}&limit=${l}` }),
    bars: (b) => rowsOf(b).map((r) => [r[0], r[1], r[2], r[3], r[4], r[5], r[7]]),
    parallel: 6,
  },
};

const TIMEOUT_MS = 5_000;
async function getJson(venue: Venue, url: string, body?: string, signal?: AbortSignal): Promise<unknown> {
  const ask = () => fetchJsonStatus(url, { timeoutMs: TIMEOUT_MS, signal, label: MARKET_LABEL[venue], maxBytes: 8 * 1024 * 1024, body });
  let r = await ask();
  if (r.status === 429) {
    await new Promise((done) => setTimeout(done, 1_000));
    r = await ask();
  }
  if (r.status !== 200) throw new Error(`${MARKET_LABEL[venue]} HTTP ${r.status}`);
  return r.body;
}

/* ---- coin lists, shared for 10s; the last good one stands in for 3 minutes ---- */
const LIST_MS = 10_000;
const LIST_STALE_MS = 180_000;
const lists = new Map<Venue, { at: number; coins: ReadonlyMap<string, VenueCoin> }>();
const asking = new Map<Venue, { at: number; p: Promise<ReadonlyMap<string, VenueCoin>> }>();

export function parseCoins(venue: Venue, body: unknown): Map<string, VenueCoin> {
  const out = new Map<string, VenueCoin>();
  for (const r of API[venue].rows(body)) {
    if (!isObj(r)) continue;
    const c = API[venue].coin(r);
    const base = typeof c.sym === "string" ? API[venue].base(c.sym) : null;
    const last = priceNum(n(c.last));
    if (!base || !last || !(c.amount24 > 0) || !Number.isFinite(c.amount24)) continue;
    const change = c.change ?? (c.open && c.open > 0 ? last / c.open - 1 : 0);
    const or = (x: number, d: number) => (Number.isFinite(x) ? x : d);
    out.set(base, { base, last, amount24: c.amount24, volume24: c.volume24 ?? 0, change24: or(change, 0), high24: priceNum(n(c.high)) ?? last, low24: priceNum(n(c.low)) ?? last, funding: or(n(c.funding), 0) });
  }
  return out;
}

export async function venueCoins(venue: Venue): Promise<ReadonlyMap<string, VenueCoin>> {
  const now = Date.now();
  const kept = lists.get(venue);
  if (kept && now - kept.at < LIST_MS) return kept.coins;
  let ask = asking.get(venue);
  if (!ask || now - ask.at > LIST_MS) {
    const p = getJson(venue, API[venue].list, API[venue].listBody).then((b) => {
      const coins = parseCoins(venue, b);
      if (!coins.size) throw new Error(`${MARKET_LABEL[venue]} sent no coins`);
      lists.set(venue, { at: Date.now(), coins });
      return coins;
    });
    asking.set(venue, (ask = { at: now, p })); // a failure too is kept for LIST_MS: no hammering
    p.catch(() => {});
  }
  try {
    return await ask.p;
  } catch (e) {
    if (kept && now - kept.at < LIST_STALE_MS) return kept.coins;
    throw e;
  }
}

/* ---- candles ---- */
export function parseBars(venue: Venue, body: unknown): ContractKline[] {
  const out: ContractKline[] = [];
  for (const r of API[venue].bars(body)) {
    const t = normalizeTimestampMs(n(r[0]));
    const [o, h, l, c] = [1, 2, 3, 4].map((i) => priceNum(n(r[i])));
    if (!saneTs(t) || !o || !h || !l || !c) continue;
    const vol = r[5] === null ? Number.NaN : n(r[5]);
    const usd = r[6] === null ? Number.NaN : n(r[6]);
    // Some exchanges give only the coin volume, others only the USDT one: the close converts it.
    const amount = usd >= 0 ? usd : vol >= 0 ? vol * c : 0;
    out.push({ timestamp: t, open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, vol: vol >= 0 ? vol : amount / c, amount });
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

/** Candles of one coin, oldest first. Timeframes an exchange lacks are folded from shorter ones. */
export async function venueKlines(venue: Venue, base: string, tf: BiasTimeframe, limit = TF_CANDLES, signal?: AbortSignal): Promise<ContractKline[]> {
  const api = API[venue];
  const from: BiasTimeframe = api.intervals[tf] ? tf : tf === "3m" ? "1m" : "4h";
  const fold = TF_MS[tf] / TF_MS[from];
  const q = api.klines(venueSymbol(base, venue), api.intervals[from]!, Math.min(api.max, limit * fold), TF_MS[from]);
  const bars = parseBars(venue, await getJson(venue, q.url, q.body, signal));
  return fold > 1 ? foldCandles(bars, TF_MS[tf], limit) : bars.slice(-limit);
}

/** Coins per contract, for the exchanges whose trades count contracts. */
async function contractSize(venue: Venue, base: string): Promise<number> {
  const s = venueSymbol(base, venue);
  const size = (v: number) => {
    if (!(v > 0)) throw new Error("no contract size");
    return v;
  };
  if (venue === "OKX") {
    const r = arr(data(await getJson(venue, `https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${s}`)))[0];
    return size(isObj(r) ? n(r.ctVal) * n(r.ctMult) : 0);
  }
  if (venue === "GATE") {
    const r = await getJson(venue, `https://api.gateio.ws/api/v4/futures/usdt/contracts/${s}`);
    return size(isObj(r) ? n(r.quanto_multiplier) : 0);
  }
  if (venue === "KUCOIN") {
    const r = data(await getJson(venue, `https://api-futures.kucoin.com/api/v1/contracts/${s}`));
    return size(isObj(r) ? n(r.multiplier) : 0);
  }
  return 1;
}

/** The coin page's first answer. Null when the exchange doesn't list the coin. */
export async function venueDetail(id: string): Promise<ContractDetail | null> {
  const c = parseCoinId(id);
  if (!c || c.market === "MEXC") return null;
  const coin = (await venueCoins(c.market)).get(c.base);
  if (!coin) return null;
  const [klines, cs] = await Promise.all([venueKlines(c.market, c.base, "1m"), contractSize(c.market, c.base)]);
  return {
    symbol: id,
    source: c.market,
    volumeUnit: "contracts",
    baseCoin: c.base,
    contractSize: cs,
    priceScale: null,
    ticker: {
      lastPrice: coin.last,
      fairPrice: coin.last,
      indexPrice: coin.last,
      fundingRate: coin.funding,
      amount24: coin.amount24,
      volume24: coin.amount24 / coin.last / cs,
      riseFallRate: coin.change24,
      high24Price: coin.high24,
      lower24Price: coin.low24,
      holdVol: 0,
      timestamp: Date.now(),
    },
    klines: klines.map((k) => ({ ...k, vol: k.vol / cs })),
    trades: [],
    generatedAt: Date.now(),
  };
}

/* ---- which coins the boards list ---- */
/** With MEXC on, this many coins join its own 150; without it, this many in all. */
const EXTRA_N = 100;
const ALONE_N = 150;
/** Less traded than this in 24h: not worth a place. */
const MIN_AMOUNT = 1_000_000;
/** An exchange higher up the list wins while it trades at least this share of the most active one. */
const ENOUGH = 1 / 3;
/** The same coin costs the same everywhere, give or take this. */
const SAME_PRICE = 0.03;
/** Names MEXC spells its own way. Its shares end in STOCK. */
const MEXC_NAME: Record<string, string> = {
  BZ: "UKOIL",
  CL: "USOIL",
  COIN: "COINBASE",
  FIL: "FILECOIN",
  MON: "MONAD",
  NVDA: "NVIDIA",
  PUMP: "PUMPFUN",
  TRUMP: "TRUMPOFFICIAL",
  TSLA: "TESLA",
  XAG: "SILVER",
  ZK: "ZKSYNC",
};

export interface Listed {
  id: string;
  venue: Venue;
  coin: VenueCoin;
}

/** One entry per coin. `mexc`: prices by name of the coins already covered by MEXC, which are left out. */
export function pickListings(byVenue: ReadonlyMap<Venue, ReadonlyMap<string, VenueCoin>>, mexc: ReadonlyMap<string, number> | null, most = mexc ? EXTRA_N : ALONE_N, minAmount = MIN_AMOUNT): Listed[] {
  const perUnit = (base: string, price: number) => price / (base.length > stripMultiplier(base).length ? Number(/^\d+/.exec(base)![0]) : 1);
  const mexcUnit = new Map([...(mexc ?? [])].map(([b, p]) => [stripMultiplier(b), perUnit(b, p)]));
  const near = (a: number, b: number | undefined) => b !== undefined && Math.abs(a / b - 1) <= SAME_PRICE;
  const groups = new Map<string, Listed[]>();
  for (const venue of MARKETS) {
    if (venue === "MEXC") continue;
    for (const coin of byVenue.get(venue)?.values() ?? []) {
      const name = stripMultiplier(coin.base);
      const unit = perUnit(coin.base, coin.last);
      if ([name, MEXC_NAME[name], `${name}STOCK`].some((x) => x && near(unit, mexcUnit.get(x)))) continue;
      const entry = { id: coinId(coin.base, venue), venue, coin };
      const g = groups.get(name);
      if (!g) groups.set(name, [entry]);
      else g.push(entry);
    }
  }
  const out: Listed[] = [];
  for (const g of groups.values()) {
    const top = Math.max(...g.map((x) => x.coin.amount24));
    const pick = g.find((x) => x.coin.amount24 >= top * ENOUGH)!;
    if (pick.coin.amount24 >= minAmount) out.push(pick);
  }
  return out.sort((a, b) => b.coin.amount24 - a.coin.amount24).slice(0, most);
}

async function listedCoins(markets: readonly Market[]): Promise<{ listed: Listed[]; down: Market[] }> {
  const down: Market[] = [];
  const byVenue = new Map<Venue, ReadonlyMap<string, VenueCoin>>();
  let mexc: Map<string, number> | null = null;
  await Promise.all(
    markets.map(async (m) => {
      try {
        if (m === "MEXC") mexc = new Map((await topTickers()).map((t) => [t.symbol.slice(0, -5), t.lastPrice]));
        else byVenue.set(m, await venueCoins(m));
      } catch (e) {
        console.warn(`[markets] ${m}: ${e instanceof Error ? e.message : String(e)}`);
        down.push(m);
      }
    }),
  );
  // Without MEXC's list its coins can't be told apart, and would all show twice.
  if (markets.includes("MEXC") && !mexc) return { listed: [], down };
  return { listed: pickListings(byVenue, mexc), down };
}

/** For the lookup: coins MEXC doesn't list at all. */
export async function venueUniverse(): Promise<UniverseItem[]> {
  const mexc = new Map((await recentTickers()).map((t) => [t.symbol.slice(0, -5), t.lastPrice]));
  const byVenue = new Map<Venue, ReadonlyMap<string, VenueCoin>>();
  await Promise.all(MARKETS.map(async (m) => m !== "MEXC" && venueCoins(m).then((c) => byVenue.set(m, c), () => {})));
  return pickListings(byVenue, mexc, 400, 50_000).map(({ id, coin }) => ({ symbol: id, lastPrice: coin.last, amount24: coin.amount24, riseFallRate: coin.change24 }));
}

const RETRY_MS = 60_000;
/** Candles per coin, refreshed when older than `freshMs` and usable for `keepMs`. */
class CandleCache {
  private entries = new Map<string, { at: number; amount24: number; volume24: number; bars: ContractKline[] }>();
  private busy = new Set<string>();
  /** Coins whose candles couldn't be had: not asked for again for a minute. */
  private failed = new Map<string, number>();
  private readonly tf: BiasTimeframe;
  private readonly limit: number;
  private readonly freshMs: number;
  private readonly keepMs: number;
  constructor(tf: BiasTimeframe, limit: number, freshMs: number, keepMs: number) {
    this.tf = tf;
    this.limit = limit;
    this.freshMs = freshMs;
    this.keepMs = keepMs;
  }

  get(id: string) {
    const e = this.entries.get(id);
    return e && Date.now() - e.at < this.keepMs ? e : null;
  }

  hasFailed = (id: string): boolean => Date.now() - (this.failed.get(id) ?? 0) < RETRY_MS;

  async refresh(listed: readonly Listed[], signal: AbortSignal): Promise<void> {
    const now = Date.now();
    for (const [id, e] of this.entries) if (now - e.at >= this.keepMs) this.entries.delete(id);
    const due = listed.filter((x) => !this.busy.has(x.id) && !this.hasFailed(x.id) && now - (this.entries.get(x.id)?.at ?? 0) >= this.freshMs);
    await Promise.all(
      [...new Set(due.map((x) => x.venue))].map(async (venue) => {
        const mine = due.filter((x) => x.venue === venue).sort((a, b) => (this.entries.get(a.id)?.at ?? 0) - (this.entries.get(b.id)?.at ?? 0));
        for (const x of mine) this.busy.add(x.id);
        let refused = 0;
        await mapLimit(mine, API[venue].parallel, async (x) => {
          try {
            if (signal.aborted || refused >= 5) return;
            const bars = await venueKlines(venue, x.coin.base, this.tf, this.limit, signal);
            const now24 = lists.get(venue)?.coins.get(x.coin.base) ?? x.coin;
            if (!bars.length) this.failed.set(x.id, Date.now());
            else this.entries.set(x.id, { at: Date.now(), amount24: now24.amount24, volume24: now24.volume24, bars });
          } catch {
            refused++;
            if (!signal.aborted) this.failed.set(x.id, Date.now());
          } finally {
            this.busy.delete(x.id);
          }
        });
      }),
    );
  }
}
const min5 = new CandleCache("5m", 24, 40_000, 240_000);
const min15 = new CandleCache("15m", 240, 110_000, 10 * 60_000);
const WAIT_MS = 8_000;
const BUDGET_MS = 25_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Build<T> {
  payload: T;
  partial: boolean;
  background: Promise<unknown>;
}

export async function buildListings(markets: readonly Market[]): Promise<Build<ListingsPayload>> {
  const { listed, down } = await listedCoins(markets);
  const background = min5.refresh(listed, AbortSignal.timeout(BUDGET_MS));
  await Promise.race([background, wait(WAIT_MS)]);
  const symbols: BootstrapSymbol[] = [];
  for (const { id, venue, coin } of listed) {
    const e = min5.get(id);
    if (!e) continue;
    const last = lists.get(venue)?.coins.get(coin.base)?.last ?? coin.last;
    const b = e.bars;
    symbols.push({ symbol: id, lastPrice: last, amount24: e.amount24, volume24: e.volume24, at: e.at, k: { t: b.map((x) => x.timestamp), o: b.map((x) => x.open), c: b.map((x) => x.close), a: b.map((x) => x.amount) } });
  }
  const pending = listed.filter((x) => !min5.get(x.id) && !min5.hasFailed(x.id)).length;
  return { payload: { generatedAt: Date.now(), symbols, pending, down }, partial: pending > 0, background };
}

/** The boards' formation scan for the same coins. */
export async function buildListingFormations(markets: readonly Market[]): Promise<Build<FormationsPayload>> {
  const { listed } = await listedCoins(markets);
  const background = min15.refresh(listed, AbortSignal.timeout(BUDGET_MS));
  await Promise.race([background, wait(WAIT_MS)]);
  const now = Date.now();
  const symbols: FormationsPayload["symbols"] = {};
  let scanned = 0;
  for (const { id } of listed) {
    const e = min15.get(id);
    if (!e) continue;
    scanned++;
    const f = scanFormations(e.bars, now);
    if (Object.keys(f).length) symbols[id] = f;
  }
  return { payload: { generatedAt: now, source: "MEXC", scanned, symbols }, partial: listed.some((x) => !min15.get(x.id) && !min15.hasFailed(x.id)), background };
}
