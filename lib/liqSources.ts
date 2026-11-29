import {
  htxPong,
  krakenProduct,
  parseBinanceForceOrder,
  parseBitgetLiquidation,
  parseBlofinInstruments,
  parseBlofinTrades,
  parseBybitLiquidation,
  parseDydxLiquidation,
  parseGateContract,
  parseGateLiquidation,
  parseHtxLiquidation,
  parseKrakenLiquidation,
  parseOkxInstruments,
  parseOkxLiquidation,
  type Exchange,
  type LiqEvent,
  type LiqKind,
  type OkxCtValMap,
} from "./liquidations.ts";

/**
 * The 9 public cross-exchange sources of the Contract Inspection Drawer: 8 forced-liquidation
 * feeds + BloFin public taker flow. All unauthenticated. AlphaX is omitted: it has no public
 * futures / liquidation WebSocket API.
 */
export const SOURCE_IDS = ["binance", "okx", "bybit", "bitget", "gate", "kraken", "htx", "dydx", "blofin"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export interface SourceMeta {
  id: SourceId;
  /** Tape badge. */
  code: Exchange;
  /** Settings label. */
  label: string;
  kind: LiqKind;
}

export const SOURCES: readonly SourceMeta[] = [
  { id: "binance", code: "BN", label: "Binance", kind: "LIQUIDATION" },
  { id: "okx", code: "OKX", label: "OKX", kind: "LIQUIDATION" },
  { id: "bybit", code: "BYB", label: "Bybit", kind: "LIQUIDATION" },
  { id: "bitget", code: "BG", label: "Bitget", kind: "LIQUIDATION" },
  { id: "gate", code: "GATE", label: "Gate.io", kind: "LIQUIDATION" },
  { id: "kraken", code: "KRK", label: "Kraken", kind: "LIQUIDATION" },
  { id: "htx", code: "HTX", label: "HTX", kind: "LIQUIDATION" },
  { id: "dydx", code: "DYDX", label: "dYdX v4", kind: "LIQUIDATION" },
  { id: "blofin", code: "BLO", label: "BloFin (Flow)", kind: "TAKER_FLOW" },
];

export const SOURCE_BY_ID: Readonly<Record<SourceId, SourceMeta>> = Object.fromEntries(SOURCES.map((s) => [s.id, s])) as Record<
  SourceId,
  SourceMeta
>;
export const SOURCE_BY_CODE: Readonly<Record<Exchange, SourceMeta>> = Object.fromEntries(SOURCES.map((s) => [s.code, s])) as Record<
  Exchange,
  SourceMeta
>;

export const isSourceId = (v: unknown): v is SourceId => typeof v === "string" && (SOURCE_IDS as readonly string[]).includes(v);

/* ------------------------------------------------------------------ */
/* Endpoints                                                           */
/* ------------------------------------------------------------------ */

const BINANCE_STREAM_BASE = "wss://fstream.binance.com/stream?streams=";
const BYBIT_WS = "wss://stream.bybit.com/v5/public/linear";
// OKX serves the same public API on :443 and :8443. :443 goes first because corporate and
// mobile firewalls often block :8443. Reconnects rotate to the documented :8443 endpoint.
const OKX_WS = ["wss://ws.okx.com/ws/v5/public", "wss://ws.okx.com:8443/ws/v5/public"] as const;
const OKX_INSTRUMENT = "https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=";
const BITGET_WS = "wss://ws.bitget.com/v3/ws/public";
const GATE_WS = "wss://fx-ws.gateio.ws/v4/ws/usdt";
const GATE_CONTRACTS = "https://api.gateio.ws/api/v4/futures/usdt/contracts";
/** Compact {contract: quanto_multiplier} map, cached locally (Gate's full list is ~1.3MB uncompressed). */
const GATE_CACHE_KEY = "mexc_gate_multipliers_v1";
const GATE_CACHE_TTL_MS = 24 * 60 * 60_000;
/** A coin missing from a cached copy older than this triggers one refresh (new listings). */
const GATE_MISS_REFRESH_MS = 60 * 60_000;
const KRAKEN_WS = "wss://futures.kraken.com/ws/v1";
const HTX_WS = "wss://api.hbdm.com/linear-swap-notification";
const DYDX_WS = "wss://indexer.dydx.trade/v4/ws";
const BLOFIN_WS = "wss://openapi.blofin.com/ws/public";
const BLOFIN_INSTRUMENTS = "https://openapi.blofin.com/api/v1/market/instruments?instType=SWAP";
const META_TIMEOUT_MS = 15_000;

/** Binance per-symbol forceOrder streams: {base}USDT, {base}USDC and the 1000/1000000-prefixed listings. */
export function binanceStreams(base: string): string[] {
  const b = base.toLowerCase();
  return [`${b}usdt`, `${b}usdc`, `1000${b}usdt`, `1000000${b}usdt`].map((s) => `${s}@forceOrder`);
}
export function binanceUrl(base: string): string {
  return BINANCE_STREAM_BASE + binanceStreams(base).join("/");
}
export const bybitTopic = (base: string) => `allLiquidation.${base}USDT`;
export const okxInstIds = (base: string) => [`${base}-USDT-SWAP`, `${base}-USD-SWAP`];

/* ------------------------------------------------------------------ */
/* Per-session metadata caches (contract sizes)                        */
/* ------------------------------------------------------------------ */

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(META_TIMEOUT_MS) });
  if (r.status === 400 || r.status === 404) return null; // not listed
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Caches a promise; a rejection is evicted so a later call retries. */
function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key);
  if (!p) {
    p = load().catch((e: unknown) => {
      cache.delete(key);
      throw e;
    });
    cache.set(key, p);
  }
  return p;
}

const okxCache = new Map<string, Promise<OkxCtValMap>>();
/** OKX ctVal for one asset's swaps (linear + inverse). Empty map = not listed. */
export function loadOkxCtVals(base: string): Promise<OkxCtValMap> {
  return cached(okxCache, base, async () => {
    const maps = await Promise.all(okxInstIds(base).map(async (id) => parseOkxInstruments(await getJson(OKX_INSTRUMENT + encodeURIComponent(id)))));
    const merged = new Map<string, OkxCtValMap extends ReadonlyMap<string, infer V> ? V : never>();
    for (const m of maps) for (const [k, v] of m) merged.set(k, v);
    return merged as OkxCtValMap;
  });
}

interface GateMap {
  at: number;
  m: Map<string, number>;
}
let gateMap: Promise<GateMap> | null = null;

function readGateCache(): GateMap | null {
  try {
    const raw = window.localStorage.getItem(GATE_CACHE_KEY);
    if (!raw || raw.length > 200_000) return null;
    const v = JSON.parse(raw) as unknown;
    if (typeof v !== "object" || v === null) return null;
    const { at, m } = v as { at?: unknown; m?: unknown };
    if (typeof at !== "number" || !(Date.now() - at < GATE_CACHE_TTL_MS) || typeof m !== "object" || m === null) return null;
    const map = new Map<string, number>();
    for (const [k, x] of Object.entries(m)) {
      // Storage is untrusted: keep only canonical names with sane multipliers.
      if (/^[A-Z0-9]{1,24}_USDT$/.test(k) && typeof x === "number" && Number.isFinite(x) && x > 0 && x < 1e12) map.set(k, x);
    }
    return map.size ? { at, m: map } : null;
  } catch {
    return null;
  }
}

async function fetchGateMap(): Promise<GateMap> {
  const list = await getJson(GATE_CONTRACTS);
  if (!Array.isArray(list)) throw new Error("Gate contracts: unexpected payload");
  const m = new Map<string, number>();
  for (const c of list) {
    const name = typeof c === "object" && c !== null ? (c as { name?: unknown }).name : null;
    const mult = parseGateContract(c);
    if (typeof name === "string" && /^[A-Z0-9]{1,24}_USDT$/.test(name) && mult !== null) m.set(name, mult);
  }
  const out = { at: Date.now(), m };
  try {
    window.localStorage.setItem(GATE_CACHE_KEY, JSON.stringify({ at: out.at, m: Object.fromEntries(m) }));
  } catch {
    /* storage blocked or full: the in-memory copy still serves this session */
  }
  return out;
}

/**
 * Gate quanto_multiplier for {BASE}_USDT; null = not listed. Gate's per-contract endpoint answers
 * an unknown contract with a 404 that has no CORS header, which a browser can't tell apart from a
 * network failure, so the full contract list is used instead: fetched once, reduced to a compact
 * map and cached locally for 24h.
 */
export async function loadGateMultiplier(base: string): Promise<number | null> {
  const name = `${base}_USDT`;
  gateMap ??= Promise.resolve(typeof window !== "undefined" ? readGateCache() : null)
    .then((c) => c ?? fetchGateMap())
    .catch((e: unknown) => {
      gateMap = null;
      throw e;
    });
  let g = await gateMap;
  if (!g.m.has(name) && Date.now() - g.at > GATE_MISS_REFRESH_MS) {
    gateMap = fetchGateMap().catch((e: unknown) => {
      gateMap = null;
      throw e;
    });
    g = await gateMap;
  }
  return g.m.get(name) ?? null;
}

let blofinCache: Promise<Map<string, number>> | null = null;
/** BloFin SWAP contractValue per instId, fetched once per session. */
export function loadBlofinContractValues(): Promise<Map<string, number>> {
  blofinCache ??= getJson(BLOFIN_INSTRUMENTS)
    .then(parseBlofinInstruments)
    .catch((e: unknown) => {
      blofinCache = null;
      throw e;
    });
  return blofinCache;
}

/* ------------------------------------------------------------------ */
/* Connector specs                                                     */
/* ------------------------------------------------------------------ */

export interface SocketPlan {
  urls: readonly string[];
  /** Frames sent on every (re)connect. */
  subscribe: string[];
  heartbeat?: { ms: number; payload: string | (() => string) };
  staleMs?: number;
  binary?: "gzip";
  /** Answers server pings; returns true when the frame was a control frame. */
  control?: (raw: string, send: (d: string) => boolean) => boolean;
  /** A note to show when the venue rejects the subscription (e.g. not listed). */
  rejectNote?: (raw: string) => string | null;
  parse: (raw: string) => LiqEvent[];
}

/** Resolves the socket plan for one source + asset, or a "not listed" note (no socket opened). */
export type PlanResult = { plan: SocketPlan } | { unlisted: string };

const json = (v: unknown) => JSON.stringify(v);
const LONG_STALE = 30 * 60_000; // per-coin liquidation streams can be silent for a long time

export async function planFor(id: SourceId, base: string): Promise<PlanResult> {
  switch (id) {
    case "binance":
      return {
        plan: {
          urls: [binanceUrl(base)],
          subscribe: [],
          staleMs: LONG_STALE, // Binance pings at the protocol level only
          parse: (d) => parseBinanceForceOrder(d, base),
        },
      };
    case "bybit":
      return {
        plan: {
          urls: [BYBIT_WS],
          subscribe: [json({ op: "subscribe", args: [bybitTopic(base)] })],
          heartbeat: { ms: 20_000, payload: json({ op: "ping" }) },
          rejectNote: (d) => (d.includes('"op":"subscribe"') && d.includes('"success":false') ? `No Bybit perpetual ${base}USDT` : null),
          parse: (d) => parseBybitLiquidation(d, base),
        },
      };
    case "okx": {
      const ctVals = await loadOkxCtVals(base);
      if (ctVals.size === 0) return { unlisted: `Not listed on OKX (${base}-USDT/USD-SWAP)` };
      return {
        plan: {
          urls: OKX_WS,
          // OKX's liquidation-orders channel is per instType only; the parser filters to this asset.
          subscribe: [json({ op: "subscribe", args: [{ channel: "liquidation-orders", instType: "SWAP" }] })],
          heartbeat: { ms: 20_000, payload: "ping" },
          control: (d) => d === "pong",
          parse: (d) => parseOkxLiquidation(d, base, ctVals),
        },
      };
    }
    case "bitget":
      return {
        plan: {
          urls: [BITGET_WS],
          subscribe: [json({ op: "subscribe", args: [{ instType: "usdt-futures", topic: "liquidation", symbol: `${base}USDT` }] })],
          heartbeat: { ms: 25_000, payload: "ping" },
          control: (d) => d === "pong",
          rejectNote: (d) => (d.includes('"event":"error"') ? `No Bitget USDT perpetual ${base}USDT` : null),
          parse: (d) => parseBitgetLiquidation(d, base),
        },
      };
    case "gate": {
      const mult = await loadGateMultiplier(base);
      if (mult === null) return { unlisted: `Not listed on Gate.io (${base}_USDT)` };
      return {
        plan: {
          urls: [GATE_WS],
          subscribe: [json({ time: Math.floor(Date.now() / 1000), channel: "futures.public_liquidates", event: "subscribe", payload: [`${base}_USDT`] })],
          heartbeat: { ms: 15_000, payload: () => json({ time: Math.floor(Date.now() / 1000), channel: "futures.ping" }) },
          control: (d) => d.includes('"futures.pong"'),
          parse: (d) => parseGateLiquidation(d, base, mult),
        },
      };
    }
    case "kraken":
      return {
        plan: {
          urls: [KRAKEN_WS],
          subscribe: [
            json({ event: "subscribe", feed: "trade", product_ids: [krakenProduct(base)] }),
            // Kraken pushes a heartbeat every few seconds, which keeps quiet products from looking stale.
            json({ event: "subscribe", feed: "heartbeat" }),
          ],
          control: (d) => d.includes('"feed":"heartbeat"'),
          rejectNote: (d) => (d.includes('"event":"error"') || d.includes('"event":"alert"') ? `No Kraken perpetual ${krakenProduct(base)}` : null),
          parse: (d) => parseKrakenLiquidation(d, base),
        },
      };
    case "htx":
      return {
        plan: {
          urls: [HTX_WS],
          subscribe: [json({ op: "sub", cid: "mx-liq", topic: `public.${base}-USDT.liquidation_orders` })],
          binary: "gzip",
          control: (d, send) => {
            const pong = htxPong(d);
            if (pong) send(pong);
            return pong !== null;
          },
          rejectNote: (d) => (/"err-code"\s*:\s*[1-9]/.test(d) ? `No HTX USDT swap ${base}-USDT` : null),
          parse: (d) => parseHtxLiquidation(d, base),
        },
      };
    case "dydx":
      return {
        plan: {
          urls: [DYDX_WS],
          subscribe: [json({ type: "subscribe", channel: "v4_trades", id: `${base}-USD` })],
          staleMs: LONG_STALE, // the indexer only pings at the protocol level
          rejectNote: (d) => (d.includes('"type":"error"') ? `No dYdX v4 market ${base}-USD` : null),
          parse: (d) => parseDydxLiquidation(d, base),
        },
      };
    case "blofin": {
      let cv = 1;
      try {
        const values = await loadBlofinContractValues();
        const v = values.get(`${base}-USDT`);
        if (values.size > 0 && v === undefined) return { unlisted: `Not listed on BloFin (${base}-USDT)` };
        cv = v ?? 1;
      } catch {
        cv = 1; // instruments unavailable: documented fallback multiplier of 1
      }
      return {
        plan: {
          urls: [BLOFIN_WS],
          subscribe: [json({ op: "subscribe", args: [{ channel: "trades", instId: `${base}-USDT` }] })],
          heartbeat: { ms: 25_000, payload: "ping" },
          control: (d) => d === "pong",
          rejectNote: (d) => (d.includes('"event":"error"') ? `No BloFin perpetual ${base}-USDT` : null),
          parse: (d) => parseBlofinTrades(d, base, cv),
        },
      };
    }
  }
}
