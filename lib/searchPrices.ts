import { parseDealPush } from "./candles.ts";
import { finiteNum, normalizeTimestampMs, priceNum } from "./sanitize.ts";

export interface LivePrice {
  price: number;
  /** 24h change as a fraction, moved along with the newest trade. */
  riseFallRate: number | null;
  amount24: number | null;
}

/**
 * MEXC sends every ticker once, then about every 2.5s those that changed. Without any for this long,
 * the prices are no longer called live.
 */
export const LIVE_MS = 15_000;
/** The search list redraws at most this often. */
const PUBLISH_MS = 250;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const NONE: ReadonlyMap<string, LivePrice> = new Map();

/**
 * Newest MEXC price of any coin for the search list: the market-wide tickers, and between those the
 * trades of the coins being shown. Only listens; `mexcSocket.setSearch` asks for the data.
 */
export class SearchPrices {
  private tickers = new Map<string, Obj>();
  private tickersAt = 0;
  private trades = new Map<string, { p: number; t: number }>();
  private version = 0;
  private dirty = false;
  private publishedAt = 0;
  private memo = { key: "", version: -1, prices: NONE };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;

  onMessage(m: Obj, now = Date.now()): void {
    if (m.channel === "push.tickers" && Array.isArray(m.data)) {
      if (m.venue !== true) {
        if (now - this.tickersAt > LIVE_MS) this.tickers.clear(); // the stream was off: it starts with a full list
        this.tickersAt = now;
      }
      for (const t of m.data) if (isObj(t) && typeof t.symbol === "string") this.tickers.set(t.symbol, t);
      this.dirty = true;
    } else if (m.channel === "push.deal" && typeof m.symbol === "string" && this.listeners.size) {
      const last = parseDealPush(m.data).at(-1);
      if (!last || last.t < (this.trades.get(m.symbol)?.t ?? 0)) return;
      this.trades.set(m.symbol, { p: last.p, t: last.t });
      this.dirty = true;
    }
  }

  /** Live prices of `key` (comma-separated symbols). Coins without one are left out. */
  get(key: string, now = Date.now()): ReadonlyMap<string, LivePrice> {
    if (!key || now - this.tickersAt > LIVE_MS) return NONE;
    const out = new Map<string, LivePrice>();
    for (const symbol of key.split(",")) {
      const t = this.tickers.get(symbol);
      const last = priceNum(t?.lastPrice);
      if (!t || last === null) continue;
      const ts = finiteNum(t.timestamp);
      const trade = this.trades.get(symbol);
      const price = trade && ts !== null && trade.t > normalizeTimestampMs(ts) ? trade.p : last;
      const rate = finiteNum(t.riseFallRate);
      out.set(symbol, {
        price,
        riseFallRate: rate === null || rate <= -1 ? null : (price / last) * (1 + rate) - 1,
        amount24: finiteNum(t.amount24),
      });
    }
    return out;
  }

  /** Same as `get`, unchanged between publishes (for useSyncExternalStore). */
  snapshot(key: string): ReadonlyMap<string, LivePrice> {
    if (!key) return NONE;
    if (this.memo.key !== key || this.memo.version !== this.version) this.memo = { key, version: this.version, prices: this.get(key) };
    return this.memo.prices;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    this.timer ??= setInterval(() => this.publish(), PUBLISH_MS);
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size) return;
      clearInterval(this.timer);
      this.timer = undefined;
      this.trades.clear();
    };
  };

  private publish() {
    const now = Date.now();
    // Without news, still now and then: prices stop being live.
    if (!this.dirty && now - this.publishedAt < LIVE_MS / 3) return;
    this.dirty = false;
    this.publishedAt = now;
    this.version++;
    for (const fn of this.listeners) fn();
  }
}
