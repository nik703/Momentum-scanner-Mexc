import {
  applyPriceTick,
  fromContractKline,
  mergeMin1,
  reanchor,
  MIN1_KEEP,
  MIN1_MS,
  parseDealPush,
  parseKlinePush,
  plausiblePrice,
  reconcileKline,
  SEC1_KEEP,
  SEC1_MS,
  SEC10_KEEP,
  SEC10_MS,
  TradeCandleBuilder,
  type PriceTick,
  type Trade,
} from "./candles.ts";
import { coinVenue, type Market } from "./coinId.ts";
import { mexcSocket, type MexcMessage } from "./mexcSocket.ts";
import type { SocketStatus } from "./reconnectingSocket.ts";
import { MAX_PRICE, normalizeTimestampMs, saneTs, trueNow } from "./sanitize.ts";
import { fetchContractInBrowser } from "./clientContractFallback.ts";
import { VENUE_ORDER, type VenueId } from "./contractHistory.ts";
import { baseAsset } from "./symbol.ts";
import type { ApiError, Candle, ContractDetail, ContractTicker, HistorySource } from "./types.ts";

const FLUSH_MS = 250;
const FETCH_TIMEOUT_MS = 15_000;
/** Candles kept on an attached bias-timeframe series (REST gives 300; live ticks may append more). */
export const TF_SERIES_KEEP = 360;
/** Clock samples (frame `ts` minus local receive time) kept for the exchange-clock estimate. */
const CLOCK_SAMPLES = 32;
const VENUES: ReadonlySet<string> = new Set(VENUE_ORDER);

/** What the main page already knows about a contract (scanner row / lookup list). Seeds the drawer. */
export interface ContractSeed {
  lastPrice: number;
  amount24?: number;
  /** MEXC 24h volume in contracts (live ticker), when known. */
  volume24?: number;
  /** 24h change as a fraction. */
  riseFallRate?: number;
}

/**
 * MEXC contract size (base units per contract) from turnover / (contracts × price). MEXC sizes are
 * powers of ten (0.0001 BTC, 0.01 ETH, 10 PEPE…), so a value within ±25% of one snaps to it;
 * anything else is kept as measured. Null when the inputs can't support an estimate.
 */
export function estimateContractSize(usd: unknown, contracts: unknown, price: unknown): number | null {
  const a = Number(usd);
  const q = Number(contracts);
  const p = Number(price);
  if (!(a > 0) || !(q > 0) || !(p > 0) || !Number.isFinite(a * q * p)) return null;
  const raw = a / (q * p);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const k = Math.round(Math.log10(raw));
  const pow = k < 0 ? 1 / 10 ** -k : 10 ** k; // 1 / 10^4 is exactly 0.0001; 10 ** -4 is not
  return Math.abs(raw / pow - 1) <= 0.25 ? pow : raw;
}
/**
 * Hard cap on raw trades kept in memory. Trades pushed out of the raw log are not lost to the bias
 * engine: they are folded into 10-second aggregates (see DealCompactor), so 15-minute CVD stays
 * exact while memory stays flat during a trade flood.
 */
export const MAX_DEALS = 2_000;
const COMPACT_BUCKET_MS = 10_000;
/** 16 minutes of 10s buckets × 2 sides × 3 intents, plus slack. */
const COMPACT_MAX = 600;
const COMPACT_KEEP_MS = 16 * 60_000;

/**
 * Lossless-for-CVD aggregation of evicted trades: one pseudo-trade per (10s bucket, side, intent)
 * whose p·v equals the bucket's summed p·v, so price × vol × contractSize sums exactly.
 */
export class DealCompactor {
  private buckets = new Map<string, { t: number; pv: number; v: number; T: number; O: number }>();

  add(tr: Trade): void {
    if (!(tr.v > 0) || !(tr.p > 0)) return;
    const b = Math.floor(tr.t / COMPACT_BUCKET_MS);
    const key = `${b}:${tr.T}:${tr.O}`;
    let agg = this.buckets.get(key);
    if (!agg) {
      if (this.buckets.size >= COMPACT_MAX) this.buckets.delete(this.buckets.keys().next().value!);
      this.buckets.set(key, (agg = { t: tr.t, pv: 0, v: 0, T: tr.T, O: tr.O }));
    }
    agg.pv += tr.p * tr.v;
    agg.v += tr.v;
    if (tr.t < agg.t) agg.t = tr.t;
  }

  prune(now: number): void {
    for (const [k, a] of this.buckets) if (a.t < now - COMPACT_KEEP_MS) this.buckets.delete(k);
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Aggregates as trades, oldest first (they all predate the raw log). */
  trades(): Trade[] {
    const out: Trade[] = [];
    for (const a of this.buckets.values()) if (a.v > 0) out.push({ p: a.pv / a.v, v: a.v, T: a.T, O: a.O, t: a.t });
    return out.sort((x, y) => x.t - y.t);
  }
}

export interface FeedError {
  status: number;
  message: string;
}

export interface ContractSnapshot {
  symbol: string;
  status: "loading" | "ready" | "error";
  error: FeedError | null;
  detail: ContractDetail | null;
  /** REST ticker, then overwritten field by field by push.ticker frames. */
  ticker: ContractTicker | null;
  min1: readonly Candle[];
  /** 10-second candles from REST trade history + live trades (up to 90 = 15 min). */
  sec10: readonly Candle[];
  /** 1-second candles from REST trade history + live trades (up to 180 = 3 min). */
  sec1: readonly Candle[];
  ws: SocketStatus;
  lastTradeAt: number | null;
  /** REST history + live trades (id-deduplicated, time-ordered, bounded). The drawer windows it to 15m. */
  deals: readonly Trade[];
  /**
   * Venue of the REST history: "MEXC", a fallback venue (MEXC REST blocked), or "LIVE" when no
   * history could be loaded and the drawer runs off the MEXC WebSocket alone. Null while loading.
   */
  source: HistorySource | null;
}

/**
 * The feed's live, mutable state for frame-rate consumers (chart canvas, header price). The arrays
 * are the feed's own buffers, mutated in place on every tick: read them inside a
 * requestAnimationFrame callback, never keep them across hydration (it swaps them).
 */
export interface LiveView {
  min1: readonly Candle[];
  sec10: readonly Candle[];
  sec1: readonly Candle[];
  /**
   * The live price: the newest of the last deal, ticker and kline close by exchange time. Every
   * buffer's newest candle closes at it, so header, price line and candle tips always agree.
   */
  price: number | null;
  /** Exchange time of `price` (0 while only a seeded price is known). */
  priceAt: number;
  /** Bumped on every applied tick. */
  seq: number;
}

/** What a dropped connection left unknown, until a refetch fills it. */
interface Gap {
  /** Open time of the newest minute when the connection dropped: only partly seen, like every one after it until the reopen. */
  minute: number;
  /** Newest exchange time received before the drop, and the time of the reopen. */
  from: number;
  to: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Live data for one contract in the Inspection Drawer:
 *  - REST hydrate from /api/contract/[symbol] (300 × Min1, ticker, contract size, last 100 trades)
 *  - MEXC WS (the app's single shared socket, lib/mexcSocket.ts): push.kline Min1, push.deal (raw,
 *    unaggregated trades -> 10S and 1S candles) and push.ticker for this symbol. The feed only
 *    LISTENS. The focus owner (useScanner -> mexcSocket.setFocus) sends the sub/unsub frames, so
 *    opening, switching and closing never create a second connection.
 * Trades from REST and WS go into one log deduplicated by trade id, so the 10S/1S charts open
 * already populated and the overlap between history and live stream never double-counts.
 * Framework-agnostic external store; snapshots are rebuilt at most every 250ms.
 * After a dropped connection the history is fetched again and merged, to fill what the stream missed.
 * start() and stop() can be called repeatedly (React Strict Mode mounts effects twice).
 */
export class ContractFeed {
  private snap: ContractSnapshot;
  private listeners = new Set<() => void>();
  private offMessage: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private abort: AbortController | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private secTimer: ReturnType<typeof setTimeout> | null = null;
  private again: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private min1: Candle[] = [];
  private sec10 = new TradeCandleBuilder(SEC10_MS, SEC10_KEEP, null);
  private sec1 = new TradeCandleBuilder(SEC1_MS, SEC1_KEEP, null);
  /** Every trade seen (REST + live), ascending by arrival; ids dedupe the REST/WS overlap. */
  private tradeLog: Trade[] = [];
  private tradeIds = new Set<string>();
  private compacted = new DealCompactor();
  private ticker: ContractTicker | null = null;
  private lastTradeAt: number | null = null;
  private dirty = false;
  private running = false;
  /** MEXC contract size: from /api/contract (MEXC source), else estimated from the live stream. */
  private cs: number | null = null;
  /** Fallback-venue history in base-coin units, kept so it can be re-applied once `cs` is known. */
  private baseDetail: ContractDetail | null = null;
  /** True while fallback history is shown with a provisional contract size of 1 (cs not yet learned). */
  private provisional = false;
  /** Minutes that came from push.kline (only these may override REST candles on (re)hydration). */
  private liveMinutes = new Set<number>();
  private mode: HistorySource | null = null;
  /** The shared socket has been open since start(), so losing it leaves a gap. */
  private wasOpen = false;
  private gap: Gap | null = null;
  private tickListeners = new Set<() => void>();
  private tickSeq = 0;
  /**
   * The single live price and its exchange time. The newest time wins (deal `t`, ticker
   * `timestamp`, kline frame `ts`), so a late or out-of-order frame can never roll it back.
   */
  private px: { price: number; ts: number } | null = null;
  /** Bias-timeframe series (3m … 1w) kept live in the same synchronous tick as the 1M/10S/1S buffers. */
  private sinks = new Set<{ series: Candle[]; intervalMs: number; keep: number }>();
  /** Exchange clock minus local clock (ms): 10S/1S padding runs on exchange time. */
  private clockOffset = trueNow() - Date.now();
  private clockSamples: number[] = [];

  readonly symbol: string;
  private readonly seed: ContractSeed | null;
  /** The exchange this coin belongs to. Its own history is never doubted or converted. */
  private readonly own: Market;

  // No parameter properties: the tests run with Node's type stripping, which rejects them.
  constructor(symbol: string, seed: ContractSeed | null = null) {
    this.symbol = symbol;
    this.own = coinVenue(symbol) ?? "MEXC";
    this.seed = seed;
    if (seed) this.cs = estimateContractSize(seed.amount24, seed.volume24, seed.lastPrice);
    this.snap = {
      symbol,
      status: "loading",
      error: null,
      detail: null,
      ticker: null,
      min1: [],
      sec10: [],
      sec1: [],
      ws: "connecting",
      lastTradeAt: null,
      deals: [],
      source: null,
    };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): ContractSnapshot => this.snap;

  /**
   * Fast path: called synchronously for every applied push.deal / push.ticker / push.kline, before
   * the 250ms React snapshot. Listeners should only schedule a requestAnimationFrame and read
   * live() there, so a burst of ticks costs one paint.
   */
  onTick = (fn: () => void) => {
    this.tickListeners.add(fn);
    return () => {
      this.tickListeners.delete(fn);
    };
  };

  live = (): LiveView => ({
    min1: this.min1,
    sec10: this.sec10.series,
    sec1: this.sec1.series,
    price: this.px?.price ?? this.ticker?.lastPrice ?? this.min1[this.min1.length - 1]?.c ?? null,
    priceAt: this.px?.ts ?? 0,
    seq: this.tickSeq,
  });

  /**
   * Keeps a bias-timeframe series (3m … 1w, oldest first) live: every deal / ticker / kline price
   * mutates its newest candle in the same synchronous tick as the 1M/10S/1S buffers (same bucket:
   * close/high/low/volume; next bucket: a new candle opening at the previous close). The REST answer
   * can lag the stream, so it is brought to the live price on attach. Returns a detach function.
   */
  attachSeries = (series: Candle[], intervalMs: number, keep = TF_SERIES_KEEP): (() => void) => {
    const sink = { series, intervalMs, keep };
    this.sinks.add(sink);
    if (this.px && applyPriceTick(series, intervalMs, keep, this.pxTick(this.px))) this.tick();
    return () => {
      this.sinks.delete(sink);
    };
  };

  /** Exchange-clock estimate (local clock + the offset learned from frame timestamps). */
  serverNow(): number {
    return Date.now() + this.clockOffset;
  }

  private tick() {
    this.tickSeq++;
    for (const l of this.tickListeners) l();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.wasOpen = false;
    this.gap = null;
    void this.hydrate();
    this.offMessage = mexcSocket.addListener((m) => this.onMessage(m));
    this.offStatus = mexcSocket.onStatus((s) => {
      this.trackConnection(s);
      if (this.snap.ws === s) return;
      this.snap = { ...this.snap, ws: s };
      this.emit();
    }, this.symbol);
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
    this.scheduleSecond();
  }

  /** Notes where the stream stopped, and refetches the history once when it is back. */
  private trackConnection(s: SocketStatus) {
    if (s !== "open") {
      if (!this.wasOpen) return; // never opened yet, or this drop is already noted
      this.wasOpen = false;
      const now = this.serverNow();
      this.gap ??= {
        minute: this.min1[this.min1.length - 1]?.t ?? Math.floor(now / MIN1_MS) * MIN1_MS,
        from: this.px?.ts ?? now,
        to: now,
      };
      // Their klines stopped part-way: from here on REST knows these minutes better.
      this.liveMinutes.clear();
      return;
    }
    if (this.wasOpen) return;
    this.wasOpen = true;
    if (!this.gap || this.snap.status === "error") return; // first open, or no such contract
    this.gap.to = this.serverNow();
    // Supersedes a hydrate still in flight: it may have been answered before the drop.
    void this.hydrate(this.snap.status === "ready");
  }

  /**
   * Pads the 10S/1S buffers right after each exchange-clock second boundary, so a quiet tape still
   * opens its next candle on time, and repaints at once (onTick) instead of at the next flush.
   */
  private scheduleSecond() {
    const now = this.serverNow();
    const delay = SEC1_MS - (((now % SEC1_MS) + SEC1_MS) % SEC1_MS) + 2;
    this.secTimer = setTimeout(() => {
      this.secTimer = null;
      if (!this.running) return;
      const t = this.serverNow();
      const a = this.sec1.advance(t);
      const b = this.sec10.advance(t);
      if (a || b) {
        this.dirty = true;
        this.tick();
      }
      this.scheduleSecond();
    }, delay);
  }

  /** Detaches from the shared socket, aborts in-flight fetches and clears timers. Unsub frames come from the focus owner. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.offMessage?.();
    this.offStatus?.();
    this.offMessage = this.offStatus = null;
    this.abort?.abort();
    this.abort = null;
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.secTimer) clearTimeout(this.secTimer);
    if (this.again) clearTimeout(this.again);
    this.flushTimer = this.secTimer = this.again = null;
  }

  private emit() {
    for (const l of this.listeners) l();
  }

  /**
   * Tier 1: /api/contract (MEXC, or the server's venue cascade). 400/404 are definitive. Anything
   * else (502/503/429/network) goes to tier 2, the same venue cascade run from this browser, and
   * then tier 3, live-WebSocket-only mode. The drawer never ends in a blocking error for a contract
   * that may exist.
   *
   * `refill`: the drawer is already showing this coin, and only the gap of a dropped connection is
   * wanted, or the history that couldn't be had at first. A failure then changes nothing on screen.
   */
  private async hydrate(refill = false): Promise<void> {
    this.abort?.abort();
    if (this.again) clearTimeout(this.again);
    this.again = null;
    const ctrl = new AbortController();
    this.abort = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res: Response | null = null;
    let body: unknown = null;
    try {
      // ?tf=1m is the same answer under its own CDN key: the plain URL can still be cached from before the drop.
      res = await fetch(`/api/contract/${encodeURIComponent(this.symbol)}${this.gap ? "?tf=1m" : ""}`, { signal: ctrl.signal });
      body = await res.json().catch(() => null);
    } catch {
      res = null; // network error / timeout -> fallback below
    } finally {
      clearTimeout(timeout);
    }
    if (!this.running || this.abort !== ctrl) return; // stopped, or superseded by a newer hydrate

    if (res && (res.status === 400 || res.status === 404)) {
      if (refill) return;
      const msg = isObj(body) && typeof body.error === "string" ? (body as unknown as ApiError) : null;
      this.fail({ status: res.status, message: msg ? `${msg.error}${msg.detail ? `: ${msg.detail}` : ""}` : `HTTP ${res.status}` });
      return;
    }
    if (res?.ok && isObj(body) && Array.isArray(body.klines) && isObj(body.ticker)) {
      const detail = body as unknown as ContractDetail;
      if (this.sameCoin(detail)) {
        this.accept(detail);
        return;
      }
    }
    // Tier 2: browser-side venue cascade, skipping venues the server already found don't list it.
    const serverUnlisted =
      isObj(body) && Array.isArray(body.attempts)
        ? body.attempts.flatMap((a) =>
            isObj(a) && a.outcome === "unlisted" && typeof a.source === "string" && VENUES.has(a.source) ? [a.source as VenueId] : [],
          )
        : [];
    if (this.own === "MEXC" && serverUnlisted.length === VENUES.size) {
      if (!refill) this.goLive(); // every venue answered "not listed": nothing the browser can add
      return;
    }
    // (Only MEXC coins have stand-ins elsewhere.)
    const fb = this.own === "MEXC" ? await fetchContractInBrowser(this.symbol, this.mexcPrice(), serverUnlisted).catch(() => null) : null;
    if (!this.running || this.abort !== ctrl) return;
    if (fb?.detail) {
      this.accept(fb.detail);
      return;
    }
    // Tier 3: live MEXC WebSocket only, while the history is asked for again now and then.
    if (!refill) this.goLive();
    this.again = setTimeout(() => void this.hydrate(true), Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** this.failures++));
  }

  /** MEXC's own price for this contract: the live one, else the main page's. Null when neither is known. */
  private mexcPrice(): number | null {
    return this.px?.price ?? this.seed?.lastPrice ?? null;
  }

  /** Another venue can list a different coin under this ticker. MEXC's own history is never doubted. */
  private sameCoin(d: ContractDetail): boolean {
    if ((d.source ?? "MEXC") === this.own) return true;
    return plausiblePrice(d.klines[d.klines.length - 1]?.close ?? d.ticker.lastPrice, this.mexcPrice());
  }

  private seedTicker(): ContractTicker | null {
    const s = this.seed;
    if (!s || !(s.lastPrice > 0)) return null;
    return {
      lastPrice: s.lastPrice,
      fairPrice: s.lastPrice, // until the first push.ticker
      indexPrice: s.lastPrice,
      fundingRate: 0,
      amount24: s.amount24 ?? 0,
      volume24: s.volume24 ?? 0,
      riseFallRate: s.riseFallRate ?? 0,
      high24Price: s.lastPrice,
      lower24Price: s.lastPrice,
      holdVol: 0,
      timestamp: 0, // any live push.ticker supersedes it
    };
  }

  private accept(detail: ContractDetail) {
    const source = detail.source ?? "MEXC";
    const gap = this.gap;
    this.failures = 0;
    if (this.wasOpen) this.gap = null; // still disconnected: the reopen fetches again
    // Another venue's history only fills the gap: what MEXC streamed around it stays, and so does the
    // source on display when that is MEXC.
    if (gap && this.cs && source !== this.own && this.snap.status === "ready") {
      if (this.mode !== this.own) this.mode = source;
      this.applyDetail({ ...(detail.volumeUnit === "base" ? inContracts(detail, this.cs) : detail), source }, gap);
      return;
    }
    this.mode = source;
    if ((detail.volumeUnit ?? "contracts") === "contracts") {
      if (detail.contractSize) this.cs = detail.contractSize;
      this.applyDetail({ ...detail, source }, gap);
      return;
    }
    // Base-coin history from another venue: show the header now, merge candles/trades once MEXC's
    // contract size is known (normally the first live push.kline / push.ticker, within ~1s).
    const seed = this.seed;
    const ticker: ContractTicker = {
      ...detail.ticker,
      // MEXC's own numbers from the main page beat another venue's.
      ...(seed && seed.lastPrice > 0 ? { lastPrice: seed.lastPrice } : {}),
      ...(seed?.amount24 ? { amount24: seed.amount24 } : {}),
      ...(seed?.riseFallRate !== undefined ? { riseFallRate: seed.riseFallRate } : {}),
    };
    this.baseDetail = { ...detail, source, ticker };
    this.applyBase();
  }

  /**
   * Applies the base-unit fallback history in MEXC contracts. Until MEXC's contract size is learned
   * from the live stream (~1s) it is applied provisionally with a size of 1, so the chart and the
   * 10S/1S candles are populated immediately. It is re-applied once the real size is known.
   */
  private applyBase() {
    const d = this.baseDetail;
    if (!d || !this.running) return;
    const cs = this.cs ?? 1;
    this.provisional = this.cs === null;
    this.applyDetail(inContracts(d, cs));
  }

  /** Tier 3: no REST history anywhere. Start ready, with an empty chart that the live stream fills. */
  private goLive() {
    this.mode = "LIVE";
    const t = this.ticker ?? this.seedTicker();
    if (!this.ticker && t) this.ticker = t;
    const detail: ContractDetail = {
      symbol: this.symbol,
      source: "LIVE",
      volumeUnit: "contracts",
      baseCoin: baseAsset(this.symbol),
      contractSize: this.cs,
      priceScale: null,
      ticker: t ?? EMPTY_TICKER,
      klines: [],
      trades: [],
      generatedAt: trueNow(),
    };
    this.rebucket(this.cs);
    this.snap = {
      ...this.snap,
      status: "ready",
      error: null,
      source: "LIVE",
      detail,
      ticker: this.ticker,
      min1: this.min1.slice(),
      sec10: this.sec10.series.slice(),
      sec1: this.sec1.series.slice(),
      deals: this.dealsView(),
    };
    this.emit();
    this.tick();
  }

  /** Learns MEXC's contract size from the live stream (fallback / live-only modes). */
  private observeCs(usd: unknown, contracts: unknown, price: unknown) {
    if (this.cs || this.mode === this.own) return;
    const cs = estimateContractSize(usd, contracts, price);
    if (!cs) return;
    this.cs = cs;
    if (this.baseDetail && this.provisional) this.applyBase();
    else if (this.mode === "LIVE") {
      this.rebucket(cs);
      if (this.snap.detail) this.snap = { ...this.snap, detail: { ...this.snap.detail, contractSize: cs } };
      this.dirty = true;
      this.tick();
    }
  }

  /** Rebuilds the 10S/1S builders from the trade log with a (newly known) contract size. */
  private rebucket(cs: number | null) {
    this.sec10 = new TradeCandleBuilder(SEC10_MS, SEC10_KEEP, cs);
    this.sec1 = new TradeCandleBuilder(SEC1_MS, SEC1_KEEP, cs);
    const seedPrice = this.tradeLog[0]?.p ?? this.min1[this.min1.length - 1]?.c ?? this.ticker?.lastPrice ?? 0;
    if (seedPrice > 0) {
      this.sec10.seed(seedPrice);
      this.sec1.seed(seedPrice);
    }
    for (const t of this.tradeLog) {
      this.sec10.addTrade(t);
      this.sec1.addTrade(t);
    }
    this.syncTips();
    const now = this.serverNow();
    this.sec10.advance(now);
    this.sec1.advance(now);
  }

  private fail(err: FeedError) {
    if (err.status === 400 || err.status === 404) {
      // Definitive: the contract doesn't exist. Drop its channels from the shared socket instead of
      // keeping dead subscriptions open (the drawer stays in focus mode).
      mexcSocket.dropFocusChannels(this.symbol);
    }
    this.snap = { ...this.snap, status: "error", error: err };
    this.emit();
  }

  /**
   * REST minutes merged with the buffered ones after a dropped connection. REST has the missing
   * minutes and the complete version of those the drop cut short. Kept from the buffer: minutes REST
   * lacks, what the stream added to the newest one, and, against another venue's history (`venue`),
   * every minute MEXC streamed in full.
   */
  private fillMinutes(rest: Candle[], gap: Gap, venue: boolean): Candle[] {
    const byT = new Map(rest.map((c) => [c.t, c]));
    const lastRest = rest[rest.length - 1]?.t ?? 0;
    const reopened = this.min1.find((c) => c.t > gap.minute);
    const closeBefore = (t: number) => [...byT.values()].reduce<Candle | null>((b, x) => (x.t < t && x.t > (b?.t ?? 0) ? x : b), null)?.c;
    for (const c of this.min1) {
      const r = byT.get(c.t);
      const streamed = this.liveMinutes.has(c.t);
      // The first minute after the gap opened at the close from before it: re-anchored to its real neighbour.
      const own = c === reopened ? reanchor(c, r?.o ?? closeBefore(c.t) ?? c.o) : c;
      if (!r || (venue && (c.t < gap.minute || streamed))) byT.set(c.t, own);
      else if (c.t === lastRest) {
        const close = streamed ? own.c : r.c;
        byT.set(c.t, { t: c.t, o: r.o, h: Math.max(r.h, own.h), l: Math.min(r.l, own.l), c: close, v: Math.max(r.v, own.v), a: Math.max(r.a, own.a) });
      }
    }
    return [...byT.values()].sort((a, b) => a.t - b.t).slice(-MIN1_KEEP);
  }

  /** REST trades to merge after a dropped connection: only ones the stream can't have delivered already. */
  private missedTrades(history: Trade[], gap: Gap, venue: boolean): Trade[] {
    // Another venue's trades stand in for MEXC's only while there were none.
    if (venue) return history.filter((t) => t.t > gap.from && t.t < gap.to);
    // Trades older than a full log are already in the aggregates. Pushes without an id are matched by content.
    const oldest = this.compacted.size ? (this.tradeLog[0]?.t ?? 0) : 0;
    const key = (t: Trade) => `${t.t}:${t.p}:${t.v}:${t.T}`;
    const anonymous = new Set(this.tradeLog.filter((t) => !t.id).map(key));
    return history.filter((t) => t.t >= oldest && !anonymous.has(key(t)));
  }

  private applyDetail(detail: ContractDetail, gap: Gap | null = null) {
    // No frame has told the exchange's time yet: the server's is closer than a device clock that may be off.
    const off = detail.generatedAt - Date.now();
    if (!this.clockSamples.length && Math.abs(off - this.clockOffset) > 30_000) this.clockOffset = off;
    const venue = (detail.source ?? "MEXC") !== this.own;
    // REST is the base. Live Min1 candles newer than it are merged back on top: any for a later
    // minute (push.kline or built from live trades), and a push.kline for the same last minute.
    const live = this.min1;
    let base = detail.klines.map(fromContractKline);
    const lastBase = base[base.length - 1]?.t ?? 0;
    if (gap) base = this.fillMinutes(base, gap, venue);
    else {
      const forming = base[base.length - 1];
      for (const c of live) {
        if (c.t > lastBase) mergeMin1(base, c);
        // Opened mid-minute, at the first trade seen: MEXC's own open stands.
        else if (c.t === lastBase && this.liveMinutes.has(c.t)) mergeMin1(base, venue ? c : { ...reanchor(c, forming.o), h: Math.max(c.h, forming.h), l: Math.min(c.l, forming.l) });
      }
    }
    this.min1 = base;

    // REST trade history + any live trades received before hydration -> one deduplicated log,
    // re-bucketed in time order into fresh 10S and 1S builders that now know the contract size.
    const history: Trade[] = (detail.trades ?? []).map((t) => ({
      p: t.price,
      v: t.vol,
      T: t.side,
      O: t.openFlag,
      t: t.timestampMs,
      id: t.id,
    }));
    const merged: Trade[] = [];
    const ids = new Set<string>();
    for (const t of [...(gap ? this.missedTrades(history, gap, venue) : history), ...this.tradeLog]) {
      if (t.id) {
        if (ids.has(t.id)) continue;
        ids.add(t.id);
      }
      merged.push(t);
    }
    merged.sort((a, b) => a.t - b.t);
    for (const t of merged.slice(0, Math.max(0, merged.length - MAX_DEALS))) this.compacted.add(t);
    this.tradeLog = merged.slice(-MAX_DEALS);
    this.tradeIds = new Set(this.tradeLog.flatMap((t) => (t.id ? [t.id] : [])));
    const [old10, old1] = [this.sec10.series, this.sec1.series];
    this.sec10 = new TradeCandleBuilder(SEC10_MS, SEC10_KEEP, detail.contractSize);
    this.sec1 = new TradeCandleBuilder(SEC1_MS, SEC1_KEEP, detail.contractSize);
    const seed = merged[0]?.p ?? base[base.length - 1]?.c ?? detail.ticker.lastPrice;
    this.sec10.seed(seed);
    this.sec1.seed(seed);
    for (const t of merged) {
      this.sec10.addTrade(t);
      this.sec1.addTrade(t);
    }
    // MEXC's own REST answer can be newer than the stream's last tick (another venue's prices and
    // clock are not MEXC's, so fallback history never moves the live price).
    if (!venue) {
      const rt = detail.ticker;
      const rts = normalizeTimestampMs(rt.timestamp);
      if (rt.lastPrice > 0 && saneTs(rts)) this.offerPrice(rt.lastPrice, rts);
      const lt = merged[merged.length - 1];
      if (lt) this.offerPrice(lt.p, lt.t);
    }
    this.syncTips();
    const now = this.serverNow();
    this.sec10.advance(now);
    this.sec1.advance(now);
    if (gap) {
      this.sec10.prepend(old10);
      this.sec1.prepend(old1);
    }

    this.ticker = { ...detail.ticker, ...(this.ticker ?? {}) };
    // 0 = the live ticker that came first didn't say: some exchanges' streams leave these out.
    for (const k of ["amount24", "volume24", "fundingRate"] as const) this.ticker[k] ||= detail.ticker[k];
    this.syncTickerPrice();
    const shown = gap && venue && this.mode === this.own && this.snap.detail ? this.snap.detail : detail;
    this.snap = {
      ...this.snap,
      status: "ready",
      error: null,
      source: shown.source ?? "MEXC",
      detail: shown,
      ticker: this.ticker,
      min1: this.min1.slice(),
      sec10: this.sec10.series.slice(),
      sec1: this.sec1.series.slice(),
      deals: this.dealsView(),
    };
    this.emit();
    this.tick();
  }

  /** Compacted aggregates (older) + raw trades (newer): what the bias engine consumes. */
  private dealsView(): Trade[] {
    return this.compacted.size ? [...this.compacted.trades(), ...this.tradeLog] : this.tradeLog.slice();
  }

  /** Sizes of every rolling buffer (diagnostics and the flood test). */
  bufferSizes() {
    return {
      deals: this.tradeLog.length,
      dealIds: this.tradeIds.size,
      compacted: this.compacted.size,
      min1: this.min1.length,
      sec10: this.sec10.series.length,
      sec1: this.sec1.series.length,
    };
  }

  private onMessage(msg: MexcMessage) {
    // Ignore late frames from a previous symbol on a shared or reconnecting socket.
    if (typeof msg.symbol === "string" && msg.symbol !== this.symbol) return;
    const ft = typeof msg.ts === "number" ? normalizeTimestampMs(msg.ts) : Number.NaN;
    const frameTs = saneTs(ft) ? ft : null;
    if (frameTs !== null) this.observeClock(frameTs);

    switch (msg.channel) {
      case "push.kline":
        this.onKline(msg.data, frameTs);
        break;
      case "push.deal":
        this.onDeals(msg.data);
        break;
      case "push.ticker":
        this.onTicker(msg.data, frameTs);
        break;
      default:
        break;
    }
  }

  /**
   * Frame `ts` is the exchange's send time, so (ts - receive time) is the clock offset minus the
   * latency. The median of recent samples is used: one odd frame can't shift the padding clock, and
   * running a latency behind only means a quiet bucket opens a few ms late.
   */
  private observeClock(frameTs: number) {
    this.clockSamples.push(frameTs - Date.now());
    if (this.clockSamples.length > CLOCK_SAMPLES) this.clockSamples.shift();
    const sorted = [...this.clockSamples].sort((a, b) => a - b);
    this.clockOffset = sorted[sorted.length >> 1];
  }

  private pxTick(px: { price: number; ts: number }): PriceTick {
    return { price: px.price, vol: 0, turnover: 0, ts: px.ts, newest: true };
  }

  /** A price candidate from REST: becomes the live price only if it is newer. */
  private offerPrice(price: number, ts: number) {
    if (price > 0 && (this.px === null || ts > this.px.ts)) this.px = { price, ts };
  }

  /** Re-applies the live price to (re)built buffers, so every newest candle closes at it. */
  private syncTips(): boolean {
    const px = this.px;
    if (!px) return false;
    return this.fanOut(this.pxTick(px), null, true);
  }

  /** ticker.lastPrice / timestamp follow the live price (the snapshot's ticker agrees with the header). */
  private syncTickerPrice() {
    const px = this.px;
    const t = this.ticker;
    if (px && t && (t.lastPrice !== px.price || t.timestamp !== px.ts)) this.ticker = { ...t, lastPrice: px.price, timestamp: px.ts };
  }

  /**
   * onPriceTick fan-out: one price event mutates the newest candle of every buffer (1M, 10S, 1S
   * and attached bias-timeframe series) in place. A fill carries its volume; a ticker or kline price
   * only moves close/high/low (and opens the next bucket when it falls in one). The newest price
   * becomes the live price.
   */
  private fanOut(t: PriceTick, trade: Trade | null, min1: boolean): boolean {
    let changed = false;
    if (min1 && applyPriceTick(this.min1, MIN1_MS, MIN1_KEEP, t)) changed = true;
    if (trade) {
      if (this.sec10.addTrade(trade)) changed = true;
      if (this.sec1.addTrade(trade)) changed = true;
    } else {
      if (this.sec10.touchPrice(t.price, t.ts)) changed = true;
      if (this.sec1.touchPrice(t.price, t.ts)) changed = true;
    }
    for (const s of this.sinks) if (applyPriceTick(s.series, s.intervalMs, s.keep, t)) changed = true;
    if (t.newest) this.px = { price: t.price, ts: t.ts };
    return changed;
  }

  private onKline(data: unknown, frameTs: number | null) {
    const k = parseKlinePush(data);
    if (!k) return;
    // A kline moves the close only when it is fresher than the last deal / ticker price; otherwise it
    // just reconciles high, low and volume (it may have been built a moment before that price).
    const px = this.px;
    const fresh = px === null || (frameTs !== null && frameTs > px.ts);
    reconcileKline(this.min1, k, fresh);
    this.liveMinutes.add(k.t);
    if (this.liveMinutes.size > 240) this.liveMinutes = new Set([...this.liveMinutes].slice(-120));
    // A fresh close of the forming minute is the live price: 10S, 1S and the bias timeframe follow it.
    if (fresh && this.min1[this.min1.length - 1]?.t === k.t) {
      this.fanOut({ price: k.c, vol: 0, turnover: 0, ts: frameTs ?? this.serverNow(), newest: true }, null, false);
      this.syncTickerPrice();
    }
    this.dirty = true;
    // After the merge, so history re-applied by this frame already includes it.
    this.observeCs(k.a, k.v, k.c);
    this.tick();
  }

  private onDeals(data: unknown) {
    const trades = parseDealPush(data); // oldest first
    let added = 0;
    for (const t of trades) {
      if (t.id) {
        if (this.tradeIds.has(t.id)) continue; // already in the REST history
        this.tradeIds.add(t.id);
      }
      this.tradeLog.push(t);
      // Every fill moves all timeframes at once: the forming 1M candle, the 10S/1S builders and any
      // attached bias-timeframe series. Only the newest fill sets the close (and the live price).
      const raw = this.cs ? t.p * t.v * this.cs : 0;
      const newest = this.px === null || t.t >= this.px.ts;
      this.fanOut({ price: t.p, vol: t.v, turnover: Number.isFinite(raw) ? raw : 0, ts: t.t, newest }, t, true);
      if (this.lastTradeAt === null || t.t > this.lastTradeAt) this.lastTradeAt = t.t;
      added++;
    }
    if (this.tradeLog.length > MAX_DEALS) {
      const drop = this.tradeLog.splice(0, this.tradeLog.length - MAX_DEALS);
      for (const t of drop) {
        if (t.id) this.tradeIds.delete(t.id);
        this.compacted.add(t);
      }
    }
    if (added) {
      // Trades arrive far more often than push.ticker (~1/s): the headline never lags the tape.
      this.syncTickerPrice();
      this.dirty = true;
      this.tick();
    }
  }

  private onTicker(data: unknown, frameTs: number | null) {
    if (!isObj(data)) return;
    const d = data;
    this.observeCs(d.amount24, d.volume24, d.lastPrice);
    const prev = this.ticker;
    const POSITIVE = new Set<keyof ContractTicker>(["lastPrice", "fairPrice", "indexPrice", "high24Price", "lower24Price"]);
    const pick = (k: keyof ContractTicker): number | undefined => {
      const v = d[k];
      if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
      // Prices must be positive and plausible; a far-future timestamp would lock lastPrice forever.
      if (POSITIVE.has(k) && !(v > 0 && v <= MAX_PRICE)) return undefined;
      if (k === "timestamp") {
        const ms = normalizeTimestampMs(v);
        return saneTs(ms) ? ms : undefined;
      }
      if ((k === "amount24" || k === "volume24" || k === "holdVol") && v < 0) return undefined;
      return v;
    };
    const next: Partial<ContractTicker> = {};
    for (const k of [
      "lastPrice", "fairPrice", "indexPrice", "fundingRate", "amount24", "volume24",
      "riseFallRate", "high24Price", "lower24Price", "holdVol", "timestamp",
    ] as const) {
      const v = pick(k);
      if (v !== undefined) next[k] = v;
    }
    const last = next.lastPrice;
    const ts = next.timestamp ?? frameTs ?? this.serverNow();
    // lastPrice and timestamp belong to the live price (newest exchange time wins).
    delete next.lastPrice;
    delete next.timestamp;
    if (prev) this.ticker = { ...prev, ...next };
    else if (last !== undefined) {
      this.ticker = {
        lastPrice: last,
        fairPrice: next.fairPrice ?? last,
        indexPrice: next.indexPrice ?? last,
        fundingRate: next.fundingRate ?? 0,
        amount24: next.amount24 ?? 0,
        volume24: next.volume24 ?? 0,
        riseFallRate: next.riseFallRate ?? 0,
        high24Price: next.high24Price ?? last,
        lower24Price: next.lower24Price ?? last,
        holdVol: next.holdVol ?? 0,
        timestamp: ts,
      };
    }
    this.dirty = true;
    // A newer last price moves the forming candle of every timeframe right away (an older ticker
    // frame must not roll the price back behind a newer trade).
    if (last !== undefined && (this.px === null || ts >= this.px.ts)) {
      const before = this.px?.price;
      const changed = this.fanOut({ price: last, vol: 0, turnover: 0, ts, newest: true }, null, true);
      if (changed || before !== last) this.tick();
    }
    this.syncTickerPrice();
  }

  private flush() {
    if (!this.dirty) return;
    this.compacted.prune(this.serverNow());
    this.dirty = false;
    this.snap = {
      ...this.snap,
      ticker: this.ticker,
      lastTradeAt: this.lastTradeAt,
      min1: this.min1.slice(),
      sec10: this.sec10.series.slice(),
      sec1: this.sec1.series.slice(),
      deals: this.dealsView(),
    };
    this.emit();
  }
}

/** Base-coin quantities as MEXC contracts of size `cs`. */
function inContracts(d: ContractDetail, cs: number): ContractDetail {
  return {
    ...d,
    volumeUnit: "contracts",
    contractSize: cs,
    klines: d.klines.map((k) => ({ ...k, vol: k.vol / cs })),
    trades: d.trades.map((t) => ({ ...t, vol: t.vol / cs })),
    ticker: { ...d.ticker, volume24: d.ticker.volume24 / cs },
  };
}

/** History that couldn't be loaded is asked for again after this long, then twice as long, up to the maximum. */
const RETRY_MS = 10_000;
const RETRY_MAX_MS = 120_000;

const EMPTY_TICKER: ContractTicker = {
  lastPrice: 0,
  fairPrice: 0,
  indexPrice: 0,
  fundingRate: 0,
  amount24: 0,
  volume24: 0,
  riseFallRate: 0,
  high24Price: 0,
  lower24Price: 0,
  holdVol: 0,
  timestamp: 0,
};
