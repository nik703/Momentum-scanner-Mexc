import { MAX_NOTIONAL_USD, MAX_QTY, normalizeTimestampMs, positiveNum, priceNum, safeJsonParse, saneTs, trueNow } from "./sanitize.ts";
import { stripMultiplier } from "./symbol.ts";

/** Short venue code shown in the tape. */
export type Exchange = "BN" | "OKX" | "BYB" | "BG" | "GATE" | "KRK" | "HTX" | "DYDX";
export const EXCHANGES: readonly Exchange[] = ["BN", "OKX", "BYB", "BG", "GATE", "KRK", "HTX", "DYDX"] as const;

/** LONG = a long position was force-closed (bearish forced sell). SHORT = a short was force-closed (bullish forced buy). */
export type LiqSide = "LONG" | "SHORT";

export interface LiqEvent {
  id: string;
  exchange: Exchange;
  side: LiqSide;
  /** Exchange-native instrument, e.g. BTCUSDT / BTC-USDT-SWAP. */
  instrument: string;
  /** Notional in USD. */
  usd: number;
  /** Fill / bankruptcy price: the feed converts it to the open MEXC contract's units (1000PEPE vs PEPE). */
  price: number;
  /** Event time from the exchange, epoch ms. */
  ts: number;
  /**
   * Local clock when this browser received the event. The "live after drawer opened" guard
   * uses this, not `ts`: exchange timestamps come from the exchange's clock and
   * a fill that happened 200ms before the drawer opened can still arrive after it.
   */
  receivedAt: number;
}

export const WINDOW_15M_MS = 15 * 60 * 1000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
const posNum = (v: unknown): number | null => positiveNum(v);
const qtyNum = (v: unknown): number | null => positiveNum(v, MAX_QTY);

/**
 * Accepts a raw JSON string or an already-parsed value. Returns undefined for non-JSON frames such
 * as "pong", oversized frames, and strips __proto__/constructor/prototype keys.
 */
function parse(raw: unknown): unknown {
  return typeof raw === "string" ? safeJsonParse(raw) : raw;
}

/** Exchange event time, or the local receive time when the exchange's value is missing or absurd. */
function eventTs(candidates: readonly unknown[], receivedAt: number): number {
  const now = receivedAt + trueNow() - Date.now(); // the device's clock can be off
  for (const c of candidates) {
    const n = posNum(c);
    const ms = n === null ? null : normalizeTimestampMs(n);
    if (ms !== null && saneTs(ms, now)) return ms;
  }
  return now;
}

/** A notional is kept only when it is finite and physically plausible. */
const saneUsd = (usd: number): boolean => Number.isFinite(usd) && usd > 0 && usd <= MAX_NOTIONAL_USD;

/** Normalized base of an exchange instrument code, e.g. "1000PEPEUSDT" -> "PEPE", "BTCUSD_PERP" -> "BTC". */
export function instrumentBase(code: string): string {
  if (code.length > 40) return "";
  const c = code.toUpperCase();
  const kraken = /^PF_([A-Z0-9]+?)USD$/.exec(c); // Kraken multi-collateral perp: PF_XBTUSD
  if (kraken) return stripMultiplier(kraken[1] === "XBT" ? "BTC" : kraken[1]);
  const m =
    /^([A-Z0-9]+?)(?:USDT|USDC|USD_PERP)$/.exec(c) ?? // Binance / Bybit / Bitget: BTCUSDT
    /^([A-Z0-9]+)-(?:USDT|USDC|USD)-SWAP$/.exec(c) ?? // OKX: BTC-USDT-SWAP
    /^([A-Z0-9]+)_USDT$/.exec(c) ?? // Gate: BTC_USDT
    /^([A-Z0-9]+)-(?:USDT|USD)$/.exec(c); // HTX: BTC-USDT, dYdX: BTC-USD
  return m ? stripMultiplier(m[1]) : "";
}

/* ------------------------------------------------------------------ */
/* Binance USDⓈ-M: per-symbol {symbol}@forceOrder combined streams     */
/* (binanceUrl in liqSources.ts), each event wrapped in {"stream","data"}. */
/* {"e":"forceOrder","E":..,"o":{"s":"BTCUSDT","S":"SELL","q":"0.014","p":"9910","ap":"9910","T":..}} */
/* o.S is the liquidation ORDER side: SELL closes a long -> LONG LIQ.   */
/* ------------------------------------------------------------------ */
export function parseBinanceForceOrder(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  // Combined per-symbol streams wrap the event: {"stream":"btcusdt@forceOrder","data":{...}}
  const unwrapped = isObj(msg) && typeof msg.stream === "string" && "data" in msg ? msg.data : msg;
  const frames = Array.isArray(unwrapped) ? unwrapped : [unwrapped];
  const out: LiqEvent[] = [];
  for (const f of frames) {
    if (!isObj(f) || f.e !== "forceOrder" || !isObj(f.o)) continue;
    const o = f.o;
    const s = str(o.s);
    if (!s || instrumentBase(s) !== base) continue;
    const side = o.S === "SELL" ? "LONG" : o.S === "BUY" ? "SHORT" : null;
    // Average fill price is preferred. If ap is "0", fall back to the order price.
    const price = priceNum(o.ap) ?? priceNum(o.p);
    const qty = qtyNum(o.q);
    if (!side || !price || !qty || !saneUsd(price * qty)) continue;
    const receivedAt = Date.now();
    const ts = eventTs([o.T, f.E], receivedAt);
    out.push({
      id: `BN:${s}:${ts}:${o.S}:${qty}:${price}`,
      exchange: "BN",
      side,
      instrument: s,
      usd: price * qty,
      price,
      ts,
      receivedAt,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Bybit V5 linear: topic allLiquidation.{BASE}USDT                    */
/* {"topic":"allLiquidation.ROSEUSDT","data":[{"T":..,"s":"ROSEUSDT","S":"Sell","v":"20000","p":"0.04499"}]} */
/* Bybit docs: S is the POSITION side. "When you receive a Buy update, */
/* this means that a long position has been liquidated." So Buy -> LONG LIQ. */
/* ------------------------------------------------------------------ */
export function parseBybitLiquidation(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || typeof msg.topic !== "string" || !msg.topic.startsWith("allLiquidation.")) return [];
  const rows = Array.isArray(msg.data) ? msg.data : isObj(msg.data) ? [msg.data] : [];
  const out: LiqEvent[] = [];
  for (const d of rows) {
    if (!isObj(d)) continue;
    const s = str(d.s);
    if (!s || instrumentBase(s) !== base) continue;
    const side = d.S === "Buy" ? "LONG" : d.S === "Sell" ? "SHORT" : null;
    const price = priceNum(d.p);
    const qty = qtyNum(d.v);
    if (!side || !price || !qty || !saneUsd(price * qty)) continue;
    const receivedAt = Date.now();
    const ts = eventTs([d.T, msg.ts], receivedAt);
    out.push({
      id: `BYB:${s}:${ts}:${d.S}:${qty}:${price}`,
      exchange: "BYB",
      side,
      instrument: s,
      usd: price * qty,
      price,
      ts,
      receivedAt,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* OKX: channel liquidation-orders (instType SWAP)                     */
/* {"arg":{..},"data":[{"instId":"BTC-USDT-SWAP","details":[{"side":"sell","sz":"3","bkPx":"60000","ts":"..."}]}]} */
/* side is the liquidation ORDER side: sell closes a long -> LONG LIQ. */
/* ------------------------------------------------------------------ */

export interface OkxContractSpec {
  ctVal: number;
  /** Inverse (coin-margined) swaps quote ctVal in USD, linear swaps quote it in base coin. */
  inverse: boolean;
}
export type OkxCtValMap = ReadonlyMap<string, OkxContractSpec>;

/** Builds the instId -> ctVal map from GET /api/v5/public/instruments?instType=SWAP. */
export function parseOkxInstruments(raw: unknown): Map<string, OkxContractSpec> {
  const msg = parse(raw);
  const map = new Map<string, OkxContractSpec>();
  if (!isObj(msg) || !Array.isArray(msg.data)) return map;
  for (const d of msg.data) {
    if (!isObj(d)) continue;
    const id = str(d.instId);
    const ctVal = positiveNum(d.ctVal, 1e9);
    if (!id || !ctVal) continue;
    map.set(id, { ctVal, inverse: d.ctType === "inverse" || d.ctValCcy === "USD" });
  }
  return map;
}

/**
 * USD notional of an OKX liquidation.
 *  - linear  (ctVal in base coin):  sz × bkPx × ctVal
 *  - inverse (ctVal in USD):        sz × ctVal. Multiplying by bkPx here would overstate it by the price, e.g. ~60,000× for BTC.
 */
export function okxNotionalUsd(sz: number, bkPx: number, spec: OkxContractSpec): number {
  return spec.inverse ? sz * spec.ctVal : sz * bkPx * spec.ctVal;
}

export function parseOkxLiquidation(raw: unknown, base: string, ctVals: OkxCtValMap): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || !isObj(msg.arg) || msg.arg.channel !== "liquidation-orders" || !Array.isArray(msg.data)) return [];
  const out: LiqEvent[] = [];
  for (const d of msg.data) {
    if (!isObj(d)) continue;
    const instId = str(d.instId);
    if (!instId || !/-(?:USDT|USD)-SWAP$/.test(instId) || instrumentBase(instId) !== base) continue;
    const spec = ctVals.get(instId);
    if (!spec || !Array.isArray(d.details)) continue; // can't convert to USD without ctVal
    for (const x of d.details) {
      if (!isObj(x)) continue;
      const side = x.side === "sell" ? "LONG" : x.side === "buy" ? "SHORT" : null;
      const sz = qtyNum(x.sz);
      const px = priceNum(x.bkPx);
      if (!side || !sz || !px) continue;
      const usd = okxNotionalUsd(sz, px, spec);
      if (!saneUsd(usd)) continue;
      const receivedAt = Date.now();
      const ts = eventTs([x.ts], receivedAt);
      out.push({
        id: `OKX:${instId}:${ts}:${x.side}:${sz}:${px}`,
        exchange: "OKX",
        side,
        instrument: instId,
        usd,
        price: px,
        ts,
        receivedAt,
      });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Shared builder for the venues below                                 */
/* ------------------------------------------------------------------ */
function event(
  exchange: Exchange,
  side: LiqSide,
  instrument: string,
  usd: number,
  price: number,
  tsCandidates: readonly unknown[],
  idPart: string,
): LiqEvent | null {
  if (!saneUsd(usd) || !(price > 0)) return null;
  const receivedAt = Date.now();
  const ts = eventTs(tsCandidates, receivedAt);
  return { id: `${exchange}:${instrument}:${idPart}`, exchange, side, instrument, usd, price, ts, receivedAt };
}

/* ------------------------------------------------------------------ */
/* Bitget (UTA v3): wss://ws.bitget.com/v3/ws/public, topic liquidation */
/* {"arg":{"instType":"usdt-futures","topic":"liquidation"},"action":"update",                     */
/*  "data":[{"symbol":"BTCUSDT","side":"buy","price":"89000","amount":"37.72","ts":"1736371332162"}]} */
/* Docs: side is the POSITION side (buy = long position liquidated -> LONG LIQ), amount is in the  */
/* quote coin (USDT notional). Bitget pushes at most the largest long + short per symbol per second. */
/* ------------------------------------------------------------------ */
export function parseBitgetLiquidation(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || !isObj(msg.arg) || msg.arg.topic !== "liquidation" || !Array.isArray(msg.data)) return [];
  const out: LiqEvent[] = [];
  for (const d of msg.data) {
    if (!isObj(d)) continue;
    const s = str(d.symbol);
    if (!s || instrumentBase(s) !== base) continue;
    const side = d.side === "buy" ? "LONG" : d.side === "sell" ? "SHORT" : null;
    const price = priceNum(d.price);
    const usd = positiveNum(d.amount, MAX_NOTIONAL_USD);
    if (!side || !price || !usd) continue;
    const e = event("BG", side, s, usd, price, [d.ts, msg.ts], `${str(d.ts)}:${d.side}:${usd}:${price}`);
    if (e) out.push(e);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Gate.io USDT futures: wss://fx-ws.gateio.ws/v4/ws/usdt, futures.public_liquidates               */
/* {"channel":"futures.public_liquidates","event":"update",                                         */
/*  "result":[{"contract":"BTC_USDT","price":"60478.4","time":1795983925000,"size":-747}]}          */
/* size is the liquidation ORDER size in contracts, signed: > 0 buy (closes a short -> SHORT LIQ),  */
/* < 0 sell (closes a long -> LONG LIQ). Cross-checked against GET /futures/usdt/liq_orders, whose  */
/* rows carry both the position size and the opposite-signed order_size. USD = |size| x quanto_multiplier x price. */
/* ------------------------------------------------------------------ */
export function parseGateLiquidation(raw: unknown, base: string, quantoMultiplier: number): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || msg.channel !== "futures.public_liquidates" || msg.event !== "update" || !Array.isArray(msg.result)) return [];
  if (!(quantoMultiplier > 0) || !Number.isFinite(quantoMultiplier)) return [];
  const out: LiqEvent[] = [];
  for (const d of msg.result) {
    if (!isObj(d)) continue;
    const c = str(d.contract);
    if (!c || instrumentBase(c) !== base) continue;
    const size = Number(d.size);
    const price = priceNum(d.price);
    if (!Number.isFinite(size) || size === 0 || Math.abs(size) > MAX_QTY || !price) continue;
    const e = event(
      "GATE",
      size < 0 ? "LONG" : "SHORT",
      c,
      Math.abs(size) * quantoMultiplier * price,
      price,
      [d.time, d.time_ms, typeof msg.time_ms === "number" ? msg.time_ms : undefined],
      `${str(d.time)}:${size}:${price}`,
    );
    if (e) out.push(e);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Kraken Futures: wss://futures.kraken.com/ws/v1, feed "trade" (product PF_XBTUSD)                */
/* {"feed":"trade","product_id":"PF_XBTUSD","uid":"..","side":"sell","type":"liquidation",          */
/*  "seq":1,"time":1795983938030,"qty":0.37,"price":60272.0}                                        */
/* Only type "liquidation" is kept. side is the TAKER side, and the liquidated account is the taker,  */
/* so sell -> LONG LIQ. PF_ qty is in the base coin. */
/* trade_snapshot (recent trades, sent on every subscribe, so on reconnects too) is not replayed:    */
/* those liquidations happened before the coin was opened or while disconnected.                     */
/* ------------------------------------------------------------------ */
export function krakenProduct(base: string): string {
  return `PF_${base === "BTC" ? "XBT" : base}USD`;
}

export function parseKrakenLiquidation(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || msg.feed !== "trade" || msg.type !== "liquidation") return [];
  const p = str(msg.product_id);
  if (!p || instrumentBase(p) !== base) return [];
  const side = msg.side === "sell" ? "LONG" : msg.side === "buy" ? "SHORT" : null;
  const price = priceNum(msg.price);
  const qty = qtyNum(msg.qty);
  if (!side || !price || !qty) return [];
  const e = event("KRK", side, p, qty * price, price, [msg.time], str(msg.uid) ?? `${str(msg.time)}:${qty}`);
  return e ? [e] : [];
}

/* ------------------------------------------------------------------ */
/* HTX USDT-M swaps: wss://api.hbdm.com/linear-swap-notification (gzip binary frames)              */
/* sub: {"op":"sub","cid":"..","topic":"public.BTC-USDT.liquidation_orders"}                        */
/* {"op":"notify","topic":"public.BTC-USDT.liquidation_orders","ts":..,"data":[{"contract_code":    */
/*  "BTC-USDT","direction":"sell","offset":"close","volume":432,"price":0.7858,"created_at":..,      */
/*  "amount":432,"trade_turnover":339.4656}]}                                                       */
/* direction is the liquidation ORDER side: sell closes a long -> LONG LIQ. trade_turnover is the     */
/* USDT notional (falls back to amount x price). price is the bankruptcy price.                     */
/* ------------------------------------------------------------------ */
export function parseHtxLiquidation(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || msg.op !== "notify" || typeof msg.topic !== "string" || !msg.topic.endsWith(".liquidation_orders")) return [];
  if (!Array.isArray(msg.data)) return [];
  const out: LiqEvent[] = [];
  for (const d of msg.data) {
    if (!isObj(d)) continue;
    const c = str(d.contract_code);
    if (!c || instrumentBase(c) !== base) continue;
    const side = d.direction === "sell" ? "LONG" : d.direction === "buy" ? "SHORT" : null;
    const price = priceNum(d.price);
    if (!side || !price) continue;
    const usd = positiveNum(d.trade_turnover, MAX_NOTIONAL_USD) ?? (qtyNum(d.amount) ?? 0) * price;
    const e = event("HTX", side, c, usd, price, [d.created_at, msg.ts], `${str(d.created_at)}:${d.direction}:${str(d.volume)}:${price}`);
    if (e) out.push(e);
  }
  return out;
}

/** HTX application heartbeat: {"op":"ping","ts":N} must be answered with {"op":"pong","ts":N}. */
export function htxPong(raw: string): string | null {
  if (raw.length > 200 || !raw.includes('"ping"')) return null;
  const m = parse(raw);
  return isObj(m) && m.op === "ping" && (typeof m.ts === "number" || typeof m.ts === "string")
    ? JSON.stringify({ op: "pong", ts: m.ts })
    : null;
}

/* ------------------------------------------------------------------ */
/* dYdX v4: wss://indexer.dydx.trade/v4/ws, channel v4_trades, id BTC-USD                          */
/* {"type":"channel_data","channel":"v4_trades","id":"BTC-USD","contents":{"trades":[{"id":"..",   */
/*  "side":"SELL","size":"0.0107","price":"58202","type":"LIQUIDATED","createdAt":"2026-..Z"}]}}     */
/* Only LIQUIDATED / DELEVERAGED trades. side is the liquidation order: SELL -> LONG LIQ.            */
/* size is in the base coin. The initial "subscribed" history snapshot is not replayed.            */
/* ------------------------------------------------------------------ */
export function parseDydxLiquidation(raw: unknown, base: string): LiqEvent[] {
  const msg = parse(raw);
  if (!isObj(msg) || msg.type !== "channel_data" || msg.channel !== "v4_trades") return [];
  const market = str(msg.id);
  if (!market || instrumentBase(market) !== base || !isObj(msg.contents) || !Array.isArray(msg.contents.trades)) return [];
  const out: LiqEvent[] = [];
  for (const t of msg.contents.trades) {
    if (!isObj(t) || (t.type !== "LIQUIDATED" && t.type !== "DELEVERAGED")) continue;
    const side = t.side === "SELL" ? "LONG" : t.side === "BUY" ? "SHORT" : null;
    const price = priceNum(t.price);
    const size = qtyNum(t.size);
    if (!side || !price || !size) continue;
    const created = typeof t.createdAt === "string" && t.createdAt.length <= 40 ? Date.parse(t.createdAt) : Number.NaN;
    const e = event("DYDX", side, market, size * price, price, [created], str(t.id) ?? `${t.createdAt}:${size}`);
    if (e) out.push(e);
  }
  return out;
}

/** quanto_multiplier from GET /api/v4/futures/usdt/contracts/{contract}; null when not listed. */
export function parseGateContract(raw: unknown): number | null {
  const msg = parse(raw);
  return isObj(msg) ? positiveNum(msg.quanto_multiplier, 1e12) : null;
}

/* ------------------------------------------------------------------ */
/* Rolling window                                                      */
/* ------------------------------------------------------------------ */

export interface LiqTotals {
  longUsd: number;
  shortUsd: number;
  count: number;
}

/** USD-weighted average fill price of events at/after `since`; 0 when there are none. */
export function liquidationVwap(events: readonly LiqEvent[], since: number): number {
  let pv = 0;
  let v = 0;
  for (const e of events) {
    if (e.ts < since || !(e.usd > 0) || !(e.price > 0)) continue;
    pv += e.price * e.usd;
    v += e.usd;
  }
  return v > 0 ? pv / v : 0;
}

export function totalsSince(events: readonly LiqEvent[], since: number): LiqTotals {
  let longUsd = 0;
  let shortUsd = 0;
  let count = 0;
  for (const e of events) {
    if (e.ts < since) continue;
    count++;
    if (e.side === "LONG") longUsd += e.usd;
    else shortUsd += e.usd;
  }
  return { longUsd, shortUsd, count };
}

/** One side's liquidations of a second or a minute, summed: what the chart and the flow bias need. */
export type LiqPoint = Pick<LiqEvent, "id" | "ts" | "side" | "usd" | "price">;

interface LiqSum {
  longUsd: number;
  shortUsd: number;
  count: number;
  /** Σ price × USD. */
  pv: number;
}

/**
 * One source's liquidations in bounded memory, however many arrive: sums per second for the last 15
 * minutes, and per minute before that, so the bars of closed candles stay complete all session.
 */
export class LiqRollup {
  static readonly MAX_BUCKETS = 1_200;
  static readonly MAX_MINUTES = 2_880; // two days
  private buckets = new Map<number, LiqSum>();
  private minutes = new Map<number, LiqSum>();

  add(e: Pick<LiqEvent, "ts" | "side" | "usd" | "price">): void {
    if (!(e.usd > 0) || !Number.isFinite(e.usd) || !(e.price > 0)) return;
    const long = e.side === "LONG";
    LiqRollup.sum(this.buckets, Math.floor(e.ts / 1000), { longUsd: long ? e.usd : 0, shortUsd: long ? 0 : e.usd, count: 1, pv: e.price * e.usd });
    while (this.buckets.size > LiqRollup.MAX_BUCKETS) this.toMinutes(Math.min(...this.buckets.keys()));
  }

  /** Moves seconds that end before `cutoff` to the minutes. Returns whether there were any. */
  prune(cutoff: number): boolean {
    const minKey = Math.floor(cutoff / 1000);
    let moved = false;
    for (const k of [...this.buckets.keys()]) {
      if (k >= minKey) continue;
      this.toMinutes(k);
      moved = true;
    }
    while (this.minutes.size > LiqRollup.MAX_MINUTES) this.minutes.delete(Math.min(...this.minutes.keys()));
    return moved;
  }

  get size(): number {
    return this.buckets.size + this.minutes.size;
  }

  totals(since: number): LiqTotals & { vwap: number } {
    const minKey = Math.floor(since / 1000);
    const t: LiqSum = { longUsd: 0, shortUsd: 0, count: 0, pv: 0 };
    for (const [k, b] of this.buckets) if (k >= minKey) LiqRollup.addTo(t, b);
    const usd = t.longUsd + t.shortUsd;
    return { longUsd: t.longUsd, shortUsd: t.shortUsd, count: t.count, vwap: usd > 0 ? t.pv / usd : 0 };
  }

  /** Everything this session. `key` makes the ids unique across sources. */
  points(key: string): LiqPoint[] {
    const out: LiqPoint[] = [];
    for (const [map, ms] of [
      [this.minutes, 60_000],
      [this.buckets, 1_000],
    ] as const) {
      for (const [k, b] of map) {
        const price = b.pv / (b.longUsd + b.shortUsd);
        const ts = k * ms;
        if (b.longUsd > 0) out.push({ id: `${key}:${ms}:${k}:L`, ts, side: "LONG", usd: b.longUsd, price });
        if (b.shortUsd > 0) out.push({ id: `${key}:${ms}:${k}:S`, ts, side: "SHORT", usd: b.shortUsd, price });
      }
    }
    return out;
  }

  private toMinutes(second: number) {
    const b = this.buckets.get(second);
    if (!b) return;
    this.buckets.delete(second);
    LiqRollup.sum(this.minutes, Math.floor(second / 60), b);
  }

  private static sum(map: Map<number, LiqSum>, key: number, b: LiqSum) {
    const have = map.get(key);
    if (have) LiqRollup.addTo(have, b);
    else map.set(key, { ...b });
  }

  private static addTo(t: LiqSum, b: LiqSum) {
    t.longUsd += b.longUsd;
    t.shortUsd += b.shortUsd;
    t.count += b.count;
    t.pv += b.pv;
  }
}

/**
 * Sides to sonify for a batch of freshly received events. Only events received at or after
 * `openedAt` (drawer open, or contract switch, which remounts the drawer) count, and nothing
 * plays when sound is off. Returns sides in arrival order.
 */
export function selectLivePings(events: readonly LiqEvent[], openedAt: number, soundEnabled: boolean): LiqSide[] {
  if (!soundEnabled || openedAt <= 0) return [];
  const out: LiqSide[] = [];
  for (const e of events) {
    if (e.receivedAt >= openedAt) out.push(e.side);
    if (out.length >= MAX_PINGS_PER_BATCH) break; // the audio backlog would drop the rest anyway
  }
  return out;
}

/** A flood frame can carry thousands of events; only this many are ever handed to the audio scheduler. */
export const MAX_PINGS_PER_BATCH = 32;
