import {
  applyTradeToMin1,
  fromContractKline,
  mergeMin1,
  parseDealPush,
  parseKlinePush,
  SEC1_KEEP,
  SEC1_MS,
  SEC10_KEEP,
  SEC10_MS,
  touchMin1Price,
  TradeCandleBuilder,
  type Trade,
} from "./candles.ts";
import { mexcSocket, type MexcMessage } from "./mexcSocket.ts";
import type { SocketStatus } from "./reconnectingSocket.ts";
import { MAX_PRICE, saneTs } from "./sanitize.ts";
import { fetchContractInBrowser } from "./clientContractFallback.ts";
import { VENUE_ORDER, type VenueId } from "./contractHistory.ts";
import { baseAsset } from "./symbol.ts";
import type { ApiError, Candle, ContractDetail, ContractTicker, HistorySource } from "./types.ts";

const FLUSH_MS = 250;
const FETCH_TIMEOUT_MS = 15_000;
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
  /** Latest trade / ticker price, or null before the first one. */
  price: number | null;
  /** Bumped on every applied tick. */
  seq: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Live data for one contract in the Inspection Drawer:
 *  - REST hydrate from /api/contract/[symbol] (60 × Min1, ticker, contract size, last 100 trades)
 *  - MEXC WS (the app's single shared socket, lib/mexcSocket.ts): push.kline Min1, push.deal (raw,
 *    unaggregated trades -> 10S and 1S candles) and push.ticker for this symbol. The feed only
 *    LISTENS. The focus owner (useScanner -> mexcSocket.setFocus) sends the sub/unsub frames, so
 *    opening, switching and closing never create a second connection.
 * Trades from REST and WS go into one log deduplicated by trade id, so the 10S/1S charts open
 * already populated and the overlap between history and live stream never double-counts.
 * Framework-agnostic external store; snapshots are rebuilt at most every 250ms.
 * start() and stop() can be called repeatedly (React Strict Mode mounts effects twice).
 */
export class ContractFeed {
  private snap: ContractSnapshot;
  private listeners = new Set<() => void>();
  private offMessage: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private abort: AbortController | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private secTimer: ReturnType<typeof setInterval> | null = null;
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
  private tickListeners = new Set<() => void>();
  private tickSeq = 0;

  constructor(
    readonly symbol: string,
    private readonly seed: ContractSeed | null = null,
  ) {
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
    price: this.ticker?.lastPrice ?? this.min1[this.min1.length - 1]?.c ?? null,
    seq: this.tickSeq,
  });

  private tick() {
    this.tickSeq++;
    for (const l of this.tickListeners) l();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.hydrate();
    this.offMessage = mexcSocket.addListener((m) => this.onMessage(m));
    this.offStatus = mexcSocket.onStatus((s) => {
      if (this.snap.ws === s) return;
      this.snap = { ...this.snap, ws: s };
      this.emit();
    });
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
    this.secTimer = setInterval(() => {
      const now = Date.now();
      const a = this.sec1.advance(now);
      const b = this.sec10.advance(now);
      if (a || b) this.dirty = true;
    }, 1000);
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
    if (this.secTimer) clearInterval(this.secTimer);
    this.flushTimer = this.secTimer = null;
  }

  private emit() {
    for (const l of this.listeners) l();
  }

  /**
   * Tier 1: /api/contract (MEXC, or the server's venue cascade). 400/404 are definitive. Anything
   * else (502/503/429/network) goes to tier 2, the same venue cascade run from this browser, and
   * then tier 3, live-WebSocket-only mode. The drawer never ends in a blocking error for a contract
   * that may exist.
   */
  private async hydrate(): Promise<void> {
    this.abort?.abort();
    const ctrl = new AbortController();
    this.abort = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res: Response | null = null;
    let body: unknown = null;
    try {
      res = await fetch(`/api/contract/${encodeURIComponent(this.symbol)}`, { signal: ctrl.signal });
      body = await res.json().catch(() => null);
    } catch {
      res = null; // network error / timeout -> fallback below
    } finally {
      clearTimeout(timeout);
    }
    if (!this.running || (ctrl.signal.aborted && res !== null)) return;

    if (res && (res.status === 400 || res.status === 404)) {
      const msg = isObj(body) && typeof body.error === "string" ? (body as unknown as ApiError) : null;
      this.fail({ status: res.status, message: msg ? `${msg.error}${msg.detail ? `: ${msg.detail}` : ""}` : `HTTP ${res.status}` });
      return;
    }
    if (res?.ok && isObj(body) && Array.isArray(body.klines) && isObj(body.ticker)) {
      this.accept(body as unknown as ContractDetail);
      return;
    }
    // Tier 2: browser-side venue cascade, skipping venues the server already found don't list it.
    const serverUnlisted =
      isObj(body) && Array.isArray(body.attempts)
        ? body.attempts.flatMap((a) =>
            isObj(a) && a.outcome === "unlisted" && typeof a.source === "string" && VENUES.has(a.source) ? [a.source as VenueId] : [],
          )
        : [];
    if (serverUnlisted.length === VENUES.size) {
      this.goLive(); // every venue answered "not listed": nothing the browser can add
      return;
    }
    const fb = await fetchContractInBrowser(this.symbol, this.seed?.lastPrice ?? null, serverUnlisted).catch(() => null);
    if (!this.running) return;
    if (fb?.detail) {
      this.accept(fb.detail);
      return;
    }
    // Tier 3: live MEXC WebSocket only.
    this.goLive();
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
    this.mode = source;
    if ((detail.volumeUnit ?? "contracts") === "contracts") {
      if (detail.contractSize) this.cs = detail.contractSize;
      this.applyDetail({ ...detail, source });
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
    this.applyDetail({
      ...d,
      volumeUnit: "contracts",
      contractSize: cs,
      klines: d.klines.map((k) => ({ ...k, vol: k.vol / cs })),
      trades: d.trades.map((t) => ({ ...t, vol: t.vol / cs })),
      ticker: { ...d.ticker, volume24: d.ticker.volume24 / cs },
    });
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
      generatedAt: Date.now(),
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
    if (this.cs || this.mode === "MEXC") return;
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
    const now = Date.now();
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

  private applyDetail(detail: ContractDetail) {
    // REST is the base. Live Min1 candles newer than it are merged back on top: any for a later
    // minute (push.kline or built from live trades), and a push.kline for the same last minute.
    const live = this.min1;
    const base = detail.klines.map(fromContractKline);
    const lastBase = base[base.length - 1]?.t ?? 0;
    for (const c of live) if (c.t > lastBase || (c.t === lastBase && this.liveMinutes.has(c.t))) mergeMin1(base, c);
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
    for (const t of [...history, ...this.tradeLog]) {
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
    this.sec10 = new TradeCandleBuilder(SEC10_MS, SEC10_KEEP, detail.contractSize);
    this.sec1 = new TradeCandleBuilder(SEC1_MS, SEC1_KEEP, detail.contractSize);
    const seed = merged[0]?.p ?? base[base.length - 1]?.c ?? detail.ticker.lastPrice;
    this.sec10.seed(seed);
    this.sec1.seed(seed);
    for (const t of merged) {
      this.sec10.addTrade(t);
      this.sec1.addTrade(t);
    }
    const now = Date.now();
    this.sec10.advance(now);
    this.sec1.advance(now);

    this.snap = {
      ...this.snap,
      status: "ready",
      error: null,
      source: detail.source ?? "MEXC",
      detail,
      ticker: (this.ticker = { ...detail.ticker, ...(this.ticker ?? {}) }),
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

    switch (msg.channel) {
      case "push.kline": {
        const c = parseKlinePush(msg.data);
        if (c) {
          mergeMin1(this.min1, c);
          this.liveMinutes.add(c.t);
          if (this.liveMinutes.size > 240) this.liveMinutes = new Set([...this.liveMinutes].slice(-120));
          this.dirty = true;
          // After the merge, so history re-applied by this frame already includes it.
          this.observeCs(c.a, c.v, c.c);
          this.tick();
        }
        break;
      }
      case "push.deal": {
        const trades = parseDealPush(msg.data);
        let added = 0;
        for (const t of trades) {
          if (t.id) {
            if (this.tradeIds.has(t.id)) continue; // already in the REST history
            this.tradeIds.add(t.id);
          }
          this.tradeLog.push(t);
          // Every fill moves all three timeframes at once: 10S and 1S from the builders, and the
          // forming 1M candle in place (push.kline later replaces it with MEXC's own OHLCV).
          this.sec10.addTrade(t);
          this.sec1.addTrade(t);
          applyTradeToMin1(this.min1, t, this.cs);
          this.lastTradeAt = t.t;
          added++;
        }
        // Trades arrive far more often than push.ticker (~1/s): advance lastPrice from the newest
        // fill so the headline, watermark and price line never lag the tape.
        const newest = trades[trades.length - 1];
        if (added && this.ticker && newest.t >= this.ticker.timestamp) {
          this.ticker = { ...this.ticker, lastPrice: newest.p, timestamp: newest.t };
        }
        if (this.tradeLog.length > MAX_DEALS) {
          const drop = this.tradeLog.splice(0, this.tradeLog.length - MAX_DEALS);
          for (const t of drop) {
            if (t.id) this.tradeIds.delete(t.id);
            this.compacted.add(t);
          }
        }
        if (added) {
          this.dirty = true;
          this.tick();
        }
        break;
      }
      case "push.ticker": {
        if (!isObj(msg.data)) break;
        const d = msg.data;
        this.observeCs(d.amount24, d.volume24, d.lastPrice);
        const prev = this.ticker;
        const POSITIVE = new Set<keyof ContractTicker>(["lastPrice", "fairPrice", "indexPrice", "high24Price", "lower24Price"]);
        const pick = (k: keyof ContractTicker): number | undefined => {
          const v = d[k];
          if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
          // Prices must be positive and plausible; a far-future timestamp would lock lastPrice forever.
          if (POSITIVE.has(k) && !(v > 0 && v <= MAX_PRICE)) return undefined;
          if (k === "timestamp" && !saneTs(v)) return undefined;
          if ((k === "amount24" || k === "volume24" || k === "holdVol") && v < 0) return undefined;
          return v;
        };
        const next: Partial<ContractTicker> = {};
        const prevPrice = prev?.lastPrice ?? null;
        for (const k of [
          "lastPrice", "fairPrice", "indexPrice", "fundingRate", "amount24", "volume24",
          "riseFallRate", "high24Price", "lower24Price", "holdVol", "timestamp",
        ] as const) {
          const v = pick(k);
          if (v !== undefined) next[k] = v;
        }
        if (prev) {
          // An older ticker frame must not roll lastPrice back behind a newer trade.
          if (next.timestamp !== undefined && next.timestamp < prev.timestamp) {
            delete next.lastPrice;
            delete next.timestamp;
          }
          this.ticker = { ...prev, ...next };
        }
        else if (next.lastPrice !== undefined) {
          this.ticker = {
            lastPrice: next.lastPrice,
            fairPrice: next.fairPrice ?? next.lastPrice,
            indexPrice: next.indexPrice ?? next.lastPrice,
            fundingRate: next.fundingRate ?? 0,
            amount24: next.amount24 ?? 0,
            volume24: next.volume24 ?? 0,
            riseFallRate: next.riseFallRate ?? 0,
            high24Price: next.high24Price ?? next.lastPrice,
            lower24Price: next.lower24Price ?? next.lastPrice,
            holdVol: next.holdVol ?? 0,
            timestamp: next.timestamp ?? Date.now(),
          };
        }
        this.dirty = true;
        // A new last price moves the forming candle of every timeframe right away.
        const px = this.ticker?.lastPrice;
        if (next.lastPrice !== undefined && px !== undefined && px !== prevPrice) {
          const now = Date.now();
          touchMin1Price(this.min1, px, this.ticker?.timestamp || now);
          this.sec10.touchPrice(px, now);
          this.sec1.touchPrice(px, now);
          this.tick();
        }
        break;
      }
      default:
        break;
    }
  }

  private flush() {
    if (!this.dirty) return;
    this.compacted.prune(Date.now());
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
