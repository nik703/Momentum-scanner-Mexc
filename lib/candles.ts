import { finiteNum, MAX_QTY, normalizeTimestampMs, priceNum, saneTs, trueNow } from "./sanitize.ts";
import type { Candle, ContractKline } from "./types.ts";

export const MIN1_MS = 60_000;
export const MIN1_KEEP = 200;
export const SEC1_KEEP = 180; // 3 minutes
/** Hard cap on 1S candles (alias of SEC1_KEEP, named for the security audit's buffer table). */
export const MAX_1S_CANDLES = SEC1_KEEP;

export function fromContractKline(k: ContractKline): Candle {
  return { t: k.timestamp, o: k.open, h: k.high, l: k.low, c: k.close, v: k.vol, a: k.amount };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/* ------------------------------------------------------------------ */
/* MEXC push frames                                                    */
/* ------------------------------------------------------------------ */

/**
 * push.kline data: {"symbol","interval":"Min1","t":<sec>,"o","c","h","l","a":<USDT>,"q":<contracts>}.
 * The spec names the volume field `v`. MEXC actually sends `q`, so both are accepted.
 */
export function parseKlinePush(data: unknown, now = trueNow()): Candle | null {
  if (!isObj(data)) return null;
  const rawT = n(data.t);
  const o = priceNum(data.o);
  const h = priceNum(data.h);
  const l = priceNum(data.l);
  const c = priceNum(data.c);
  if (rawT === null || o === null || h === null || l === null || c === null) return null;
  // An inverted range is a corrupt bar. A far-future minute would become the "latest" candle and
  // every real candle after it would be discarded as late, freezing the chart.
  if (h < Math.max(o, c, l) || l > Math.min(o, c)) return null;
  const t = normalizeTimestampMs(rawT); // push.kline `t` is in seconds
  if (!saneTs(t, now)) return null;
  return { t, o, h, l, c, v: nonNeg(data.q) ?? nonNeg(data.v) ?? 0, a: nonNeg(data.a) ?? 0 };
}

/** Finite and in [0, MAX_QTY·MAX_PRICE], else null. */
function nonNeg(v: unknown): number | null {
  const x = finiteNum(v);
  return x !== null && x >= 0 && x <= MAX_QTY * 1e6 ? x : null;
}

export interface Trade {
  p: number;
  /** Quantity in contracts. */
  v: number;
  /** 1 = taker buy, 2 = taker sell. */
  T: number;
  /** Open-interest intent: 1 = open, 2 = close, 3 = both/neutral (default when omitted). */
  O: number;
  /** Trade time, epoch ms. */
  t: number;
  /** MEXC trade id, when known (used for dedupe). */
  id?: string;
}

/**
 * push.deal data: {"p":60417.5,"v":1,"T":2,"O":1,"M":2,"t":1795296368642}. MEXC may also batch it
 * as an array. Returned oldest first, so a batch applied in order leaves its newest fill as the close.
 */
export function parseDealPush(data: unknown, now = trueNow()): Trade[] {
  const rows = dealRows(data);
  const out: Trade[] = [];
  for (const d of rows) {
    if (!isObj(d)) continue;
    const p = priceNum(d.p);
    const v = n(d.v);
    // Time: `t` (standard push.deal) or `cts`, else `ts`, else a timestamp in `T` (some batched
    // shapes put it there; in the standard shape T is the side, 1 or 2). Seconds become ms.
    const tRaw = n(d.t) ?? n(d.cts) ?? n(d.ts) ?? (typeof d.T === "number" && d.T > 1e9 ? d.T : null);
    const t = tRaw === null ? null : normalizeTimestampMs(tRaw);
    const side = d.T === 1 || d.T === 2 ? d.T : d.S === 1 || d.S === 2 ? d.S : d.side === "sell" || d.side === 2 ? 2 : 1;
    // A far-future trade would push the 10S/1S builders hours ahead and drop every real trade after it.
    if (p === null || v === null || t === null || v < 0 || v > MAX_QTY || !saneTs(t, now)) continue;
    const id =
      (typeof d.i === "string" && d.i.length <= 64) || typeof d.i === "number" ? String(d.i) : undefined;
    const o = n(d.O);
    out.push({ p, v, T: side === 2 ? 2 : 1, O: o === 1 || o === 2 || o === 3 ? o : 3, t, id });
  }
  return out.sort((a, b) => a.t - b.t); // stable: equal times keep their arrival order
}

/** Bounded rows of a push.deal payload: an array, one deal object, or a {deal} / {deals} / {data} wrapper. */
function dealRows(data: unknown): unknown[] {
  let rows: unknown[];
  if (Array.isArray(data)) rows = data;
  else if (isObj(data) && Array.isArray(data.deals)) rows = data.deals;
  else if (isObj(data) && Array.isArray(data.data)) rows = data.data;
  else if (isObj(data) && isObj(data.deal)) rows = [data.deal];
  else if (isObj(data) && Array.isArray(data.deal)) rows = data.deal;
  else rows = [data];
  return rows.length > 1_000 ? rows.slice(-1_000) : rows;
}

/* ------------------------------------------------------------------ */
/* Live price ticks: 1M and the bias timeframe (3m … 1w)               */
/* ------------------------------------------------------------------ */

/** One live price event (a fill, a ticker last price, or a kline close) for the candle buffers. */
export interface PriceTick {
  price: number;
  /** Traded quantity in contracts; 0 for a ticker / kline price. */
  vol: number;
  /** USDT turnover of the fill; 0 when unknown or not a fill. */
  turnover: number;
  /** Exchange time of the price, epoch ms (see normalizeTimestampMs). */
  ts: number;
  /**
   * True when no newer price is known (by deal `t`, ticker `timestamp` or kline frame `ts`). Only
   * the newest price moves a close; an older one still widens high/low and adds its volume.
   */
  newest: boolean;
}

/**
 * Start of the bucket holding `ts`: Math.floor(ts / intervalMs) * intervalMs, on a grid shifted by
 * `phase` for series that are not epoch-aligned (MEXC Week1 candles open Monday 00:00 UTC).
 */
export const bucketAt = (ts: number, intervalMs: number, phase = 0): number =>
  Math.floor((ts - phase) / intervalMs) * intervalMs + phase;

/** Offset of a series' bucket grid, read from one of its open times (0 for UTC-aligned intervals). */
export const gridPhase = (t: number, intervalMs: number): number => ((t % intervalMs) + intervalMs) % intervalMs;

/** Largest distance from MEXC's price at which another venue's history is still the same coin (as in contractHistory.ts). */
const MAX_PRICE_GAP = 0.25;

/** False when `price` is too far from the MEXC `reference` to be the same coin. True when either is unknown. */
export function plausiblePrice(price: number | null | undefined, reference: number | null | undefined): boolean {
  if (!price || !reference || !(price > 0) || !(reference > 0)) return true;
  return Math.abs(price / reference - 1) <= MAX_PRICE_GAP;
}

/**
 * onPriceTick for a candle series (1M, or the bias timeframe 3m … 1w), in place and O(1):
 *  - same bucket as the newest candle: high = max, low = min, close = price (newest prices only),
 *    volume and turnover added
 *  - a newer bucket: appends { t: bucket, o: last.c, h: max(last.c, price), l: min(last.c, price),
 *    c: price, v, a }, so the new candle opens exactly where the previous one closed. Quiet
 *    stretches are not padded: the chart is slot-indexed, so the new candle sits next to the last
 *  - an older bucket: ignored (closed candles belong to REST history and push.kline corrections)
 * The grid phase comes from the series itself, so weekly candles keep their Monday anchor. An
 * empty series starts at the tick. Keeps at most `keep` candles. Returns whether anything changed.
 */
export function applyPriceTick(series: Candle[], intervalMs: number, keep: number, tick: PriceTick): boolean {
  const { price, ts } = tick;
  if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(ts) || !(intervalMs > 0)) return false;
  const vol = tick.vol > 0 && Number.isFinite(tick.vol) ? tick.vol : 0;
  const turnover = tick.turnover > 0 && Number.isFinite(tick.turnover) ? tick.turnover : 0;
  const last = series[series.length - 1];
  if (!last) {
    series.push({ t: bucketAt(ts, intervalMs), o: price, h: price, l: price, c: price, v: vol, a: turnover });
    return true;
  }
  const b = bucketAt(ts, intervalMs, gridPhase(last.t, intervalMs));
  if (b === last.t) {
    const h = Math.max(last.h, price);
    const l = Math.min(last.l, price);
    const c = tick.newest ? price : last.c;
    if (h === last.h && l === last.l && c === last.c && vol === 0 && turnover === 0) return false;
    last.h = h;
    last.l = l;
    last.c = c;
    last.v += vol;
    last.a += turnover;
    return true;
  }
  if (b < last.t) return false;
  const o = last.c;
  series.push({ t: b, o, h: Math.max(o, price), l: Math.min(o, price), c: price, v: vol, a: turnover });
  if (series.length > keep) series.splice(0, series.length - keep);
  return true;
}

/**
 * push.kline for the 1M series, in place. The forming minute is reconciled, never replaced: high
 * and low widened, volume and turnover never decrease, the open stays, and the close moves only
 * when the kline is fresher than the last deal / ticker price (`fresh`), so a kline built a moment
 * earlier can't pull the live close back. A newer minute is appended opening at the previous close.
 * A closed minute (late correction) takes the exchange's final high/low/close/volume around its
 * own open. Returns whether anything changed.
 */
export function reconcileKline(series: Candle[], k: Candle, fresh: boolean, keep = MIN1_KEEP): boolean {
  const last = series[series.length - 1];
  if (!last || k.t > last.t) {
    const o = last ? last.c : k.o;
    series.push({ t: k.t, o, h: Math.max(k.h, o), l: Math.min(k.l, o), c: k.c, v: k.v, a: k.a });
    if (series.length > keep) series.splice(0, series.length - keep);
    return true;
  }
  if (k.t === last.t) {
    const c = fresh ? k.c : last.c;
    const h = Math.max(last.h, k.h, c);
    const l = Math.min(last.l, k.l, c);
    const v = Math.max(last.v, k.v);
    const a = Math.max(last.a, k.a);
    if (c === last.c && h === last.h && l === last.l && v === last.v && a === last.a) return false;
    last.c = c;
    last.h = h;
    last.l = l;
    last.v = v;
    last.a = a;
    return true;
  }
  for (let i = series.length - 2; i >= 0 && series[i].t >= k.t; i--) {
    const c = series[i];
    if (c.t !== k.t) continue;
    c.h = Math.max(k.h, c.o);
    c.l = Math.min(k.l, c.o);
    c.c = k.c;
    c.v = k.v;
    c.a = k.a;
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Min1 series                                                         */
/* ------------------------------------------------------------------ */

/** A candle moved to a new open `o`. Its old open doesn't count as a high or low it traded at. */
export function reanchor(c: Candle, o: number): Candle {
  return { ...c, o, h: Math.max(o, c.c, c.h > c.o ? c.h : 0), l: Math.min(o, c.c, c.l < c.o ? c.l : Infinity) };
}

/** Merges a Min1 candle into the series in place: replaces the same minute or appends a newer one (REST re-hydration). */
export function mergeMin1(series: Candle[], c: Candle): void {
  const last = series[series.length - 1];
  if (!last || c.t > last.t) {
    series.push(c);
    if (series.length > MIN1_KEEP) series.splice(0, series.length - MIN1_KEEP);
  } else if (c.t === last.t) {
    series[series.length - 1] = c;
  } else {
    const i = series.findIndex((x) => x.t === c.t);
    if (i >= 0) series[i] = c; // late correction of a closed minute
  }
}

/* ------------------------------------------------------------------ */
/* Sub-minute candles built from trades (10S and 1S)                   */
/* ------------------------------------------------------------------ */

export const SEC10_MS = 10_000;
export const SEC10_KEEP = 90; // 15 minutes
export const SEC1_MS = 1_000;

/** Bucket start for a trade time: Math.floor(ts / bucketMs) * bucketMs. */
export const bucketStart = (ts: number, bucketMs: number): number => Math.floor(ts / bucketMs) * bucketMs;

/**
 * Buckets raw trades into fixed-width OHLCV candles (10S: 10_000ms × 90 bars, 1S: 1_000ms × 180
 * bars). Quiet buckets become flat candles (o=h=l=c=previous close, v=0), so the time axis stays
 * linear and the chart keeps moving when no one trades. Every candle opens at the previous close.
 */
export class TradeCandleBuilder {
  private candles: Candle[] = [];
  private lastClose: number | null = null;
  /** Exchange time of the newest price applied (fill or ticker): only a newer one moves a close. */
  private lastTs = Number.NEGATIVE_INFINITY;

  readonly bucketMs: number;
  readonly keep: number;
  /** Base units per contract, so v × p × contractSize is USDT turnover. Null means turnover is unknown. */
  private contractSize: number | null;

  // No parameter properties: the tests run with Node's type stripping, which rejects them.
  constructor(bucketMs: number, keep: number, contractSize: number | null) {
    this.bucketMs = bucketMs;
    this.keep = keep;
    this.contractSize = contractSize;
  }

  /** Seeds the last price (e.g. from the latest Min1 close) so flat buckets can start before the first trade. */
  seed(price: number): void {
    if (this.lastClose === null && price > 0) this.lastClose = price;
  }

  get series(): readonly Candle[] {
    return this.candles;
  }

  /** One fill. Returns whether the series changed. */
  addTrade(tr: Trade): boolean {
    if (!(tr.v >= 0) || !Number.isFinite(tr.v)) return false;
    const raw = this.contractSize ? tr.p * tr.v * this.contractSize : 0;
    return this.tick(tr.p, tr.v, Number.isFinite(raw) ? raw : 0, tr.t);
  }

  /** A ticker / kline price with no fill attached (volume unchanged). `ts` is its exchange time. */
  touchPrice(price: number, ts: number): boolean {
    return this.tick(price, 0, 0, ts);
  }

  /**
   * onPriceTick. Same bucket: high/low extended, close = price (newest only), volume/turnover added.
   * A newer bucket pads any quiet buckets flat at the previous close, then opens at that close.
   * A late tick (its bucket already padded past: a fill delayed in flight, or the padding clock
   * running ahead of the exchange) still lands in its own bucket, and when it is the newest price the
   * quiet buckets after it are re-anchored to it, so the rightmost candle always closes at the
   * latest price.
   */
  private tick(price: number, vol: number, turnover: number, ts: number): boolean {
    if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(ts)) return false;
    const newest = ts >= this.lastTs;
    if (this.lastClose === null) this.lastClose = price;
    const b = bucketStart(ts, this.bucketMs);
    const candles = this.candles;
    const last = candles[candles.length - 1];
    let changed = false;
    if (last && b < last.t) {
      let i = candles.length - 1;
      while (i >= 0 && candles[i].t > b) i--;
      const c = i >= 0 && candles[i].t === b ? candles[i] : null;
      if (c) {
        c.h = Math.max(c.h, price);
        c.l = Math.min(c.l, price);
        if (newest) c.c = price;
        c.v += vol;
        c.a += turnover;
        changed = true;
      }
      // Nothing traded after the newest price: the quiet buckets that follow are flat at it.
      for (let j = i + 1; newest && j < candles.length && candles[j].v === 0; j++) {
        const q = candles[j];
        if (q.o === price && q.h === price && q.l === price && q.c === price) continue;
        q.o = q.h = q.l = q.c = price;
        changed = true;
      }
    } else {
      changed = this.advance(b);
      const cur = candles[candles.length - 1];
      if (cur && cur.t === b) {
        const h = Math.max(cur.h, price);
        const l = Math.min(cur.l, price);
        const cl = newest ? price : cur.c;
        if (h !== cur.h || l !== cur.l || cl !== cur.c || vol > 0 || turnover > 0) {
          cur.h = h;
          cur.l = l;
          cur.c = cl;
          cur.v += vol;
          cur.a += turnover;
          changed = true;
        }
      } else {
        candles.push({ t: b, o: price, h: price, l: price, c: price, v: vol, a: turnover });
        changed = true;
      }
    }
    if (newest) {
      this.lastTs = ts;
      this.lastClose = price;
    }
    if (changed) this.trim();
    return changed;
  }

  /** Pads flat candles up to and including the bucket containing `now`. Returns whether anything changed. */
  advance(now: number): boolean {
    if (this.lastClose === null || !Number.isFinite(now)) return false;
    const target = bucketStart(now, this.bucketMs);
    const last = this.candles[this.candles.length - 1];
    let t = last ? last.t + this.bucketMs : target;
    if (last && target - last.t > this.keep * this.bucketMs) t = target - (this.keep - 1) * this.bucketMs; // long gap: skip ahead
    let changed = false;
    for (; t <= target; t += this.bucketMs) {
      const p = this.lastClose;
      this.candles.push({ t, o: p, h: p, l: p, c: p, v: 0, a: 0 });
      changed = true;
    }
    if (changed) this.trim();
    return changed;
  }

  /** Puts back candles older than the rebuilt ones (a rebuild only reaches as far as the trade log does). */
  prepend(older: readonly Candle[]): void {
    const first = this.candles[0];
    // The first rebuilt bucket can be cut short by the log's limit: the fuller version of it stays.
    const keep = older.filter((c) => !first || c.t < first.t || (c.t === first.t && c.v > first.v));
    if (first && keep[keep.length - 1]?.t === first.t) this.candles.shift();
    this.candles.unshift(...keep);
    this.trim();
  }

  private trim() {
    if (this.candles.length > this.keep) this.candles.splice(0, this.candles.length - this.keep);
  }
}

/* ------------------------------------------------------------------ */
/* Display pipeline: raw vs Smooth (gap-free + Heikin-Ashi)            */
/* ------------------------------------------------------------------ */

/**
 * Candles to DRAW (pricing, the live price line and the crosshair always use the raw candles).
 *
 *  smooth = false: the raw trade OHLC, unchanged.
 *  smooth = true:
 *    1. Gap-free anchoring: for i > 0, anchoredOpen = raw[i-1].close and the high/low are widened
 *       to include it, so consecutive candles connect instead of jumping in mid-air.
 *    2. Heikin-Ashi: haClose = (aO + aH + aL + close) / 4, haOpen = (prevHaOpen + prevHaClose) / 2
 *       (seeded with (aO + close) / 2), haHigh = max(aH, haOpen, haClose), haLow = min(aL, haOpen, haClose).
 *    3. The rightmost (live) candle closes at its raw close, the live price, so its tip meets the
 *       price line and the header price exactly in both modes.
 *  Time, volume and turnover always pass through untouched. Non-finite input is never propagated.
 */
export function buildDisplayCandles(raw: readonly Candle[], smooth: boolean): Candle[] {
  if (!smooth) return raw.slice();
  const out: Candle[] = new Array(raw.length);
  let prevHaOpen = 0;
  let prevHaClose = 0;
  const live = raw.length - 1;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const prevClose = i > 0 ? raw[i - 1].c : r.o;
    const aO = Number.isFinite(prevClose) && prevClose > 0 ? prevClose : r.o;
    const aH = Math.max(r.h, aO);
    const aL = Math.min(r.l, aO);
    const haClose = i === live ? r.c : (aO + aH + aL + r.c) / 4;
    const haOpen = i === 0 ? (aO + r.c) / 2 : (prevHaOpen + prevHaClose) / 2;
    const c: Candle = {
      t: r.t,
      o: haOpen,
      h: Math.max(aH, haOpen, haClose),
      l: Math.min(aL, haOpen, haClose),
      c: haClose,
      v: r.v,
      a: r.a,
    };
    if (![c.o, c.h, c.l, c.c].every(Number.isFinite)) {
      // Defensive: fall back to the raw bar instead of propagating NaN into every later candle.
      out[i] = { ...r };
      prevHaOpen = r.o;
      prevHaClose = r.c;
      continue;
    }
    out[i] = c;
    prevHaOpen = haOpen;
    prevHaClose = haClose;
  }
  return out;
}
