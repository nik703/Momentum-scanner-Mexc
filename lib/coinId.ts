import { safeJsonParse } from "./sanitize.ts";

/**
 * The exchanges coins are listed from, most trusted volume first (that order breaks ties). A coin on
 * MEXC keeps its plain MEXC name, "SOL_USDT". A coin taken from another exchange names it: "XMR_USDT.OKX".
 */
export const MARKETS = ["MEXC", "BINANCE", "OKX", "BYBIT", "BITGET", "GATE", "HYPER", "BINGX", "KUCOIN", "WEEX"] as const;
export type Market = (typeof MARKETS)[number];
/** Every exchange but MEXC. */
export type Venue = Exclude<Market, "MEXC">;
export const MARKET_LABEL: Record<Market, string> = {
  MEXC: "MEXC",
  BINANCE: "Binance",
  OKX: "OKX",
  BYBIT: "Bybit",
  BITGET: "Bitget",
  GATE: "Gate.io",
  HYPER: "Hyperliquid",
  BINGX: "BingX",
  KUCOIN: "KuCoin",
  WEEX: "WEEX",
};

const COIN_RE = /^([A-Z0-9]{1,20})_USDT(?:\.([A-Z]{3,8}))?$/;
const isVenue = (v: unknown): v is Venue => v !== "MEXC" && (MARKETS as readonly unknown[]).includes(v);

export function parseCoinId(id: unknown): { base: string; market: Market } | null {
  const m = typeof id === "string" && id.length <= 34 ? COIN_RE.exec(id) : null;
  if (!m) return null;
  if (m[2] === undefined) return { base: m[1], market: "MEXC" };
  return isVenue(m[2]) ? { base: m[1], market: m[2] } : null;
}
export const isCoinId = (id: unknown): id is string => parseCoinId(id) !== null;
export const coinId = (base: string, market: Market): string => `${base}_USDT${market === "MEXC" ? "" : `.${market}`}`;
/** "SOL" for "SOL_USDT" and "SOL_USDT.OKX". */
export const coinName = (id: string): string => id.replace(/_USDT(?:\.[A-Z]+)?$/, "");
/** The exchange a coin is read from, or null for MEXC. */
export const coinVenue = (id: string): Venue | null => {
  const m = parseCoinId(id)?.market;
  return m && m !== "MEXC" ? m : null;
};

/** What the exchange itself calls the coin's USDT perpetual. */
export function venueSymbol(base: string, venue: Venue): string {
  switch (venue) {
    case "OKX":
      return `${base}-USDT-SWAP`;
    case "BINGX":
      return `${base}-USDT`;
    case "GATE":
      return `${base}_USDT`;
    case "KUCOIN":
      return `${base === "BTC" ? "XBT" : base}USDTM`;
    case "HYPER":
      return base.replace(/^1000(?=[A-Z])/, "k"); // kPEPE is 1,000 PEPE
    default:
      return `${base}USDT`;
  }
}

export function tradeUrl(id: string): string {
  const c = parseCoinId(id);
  const b = c?.base ?? "";
  switch (c?.market) {
    case "BINANCE":
      return `https://www.binance.com/en/futures/${b}USDT`;
    case "OKX":
      return `https://www.okx.com/trade-swap/${b.toLowerCase()}-usdt-swap`;
    case "BYBIT":
      return `https://www.bybit.com/trade/usdt/${b}USDT`;
    case "BITGET":
      return `https://www.bitget.com/futures/usdt/${b}USDT`;
    case "GATE":
      return `https://www.gate.com/futures/USDT/${b}_USDT`;
    case "HYPER":
      return `https://app.hyperliquid.xyz/trade/${venueSymbol(b, "HYPER")}`;
    case "BINGX":
      return `https://bingx.com/en/perpetual/${b}-USDT`;
    case "KUCOIN":
      return `https://www.kucoin.com/futures/trade/${venueSymbol(b, "KUCOIN")}`;
    case "WEEX":
      return `https://www.weex.com/futures/${b}-USDT`;
    default:
      return `https://futures.mexc.com/exchange/${encodeURIComponent(id)}`;
  }
}

/* ---- which exchanges the boards use (a setting) ---- */
export const MARKETS_KEY = "mexc_markets";
export type MarketMode = "all" | "several" | "one";
export interface MarketChoice {
  mode: MarketMode;
  /** The exchanges of "several" and the one of "one". Each mode remembers its own. */
  several: readonly Market[];
  one: Market;
}
export const DEFAULT_MARKETS: MarketChoice = { mode: "all", several: ["MEXC", "BINANCE", "OKX"], one: "MEXC" };

/** Saved text is untrusted: anything unusable falls back to all exchanges. */
export function parseMarkets(raw: string | null): MarketChoice {
  const v = raw === null ? null : safeJsonParse(raw);
  if (typeof v !== "object" || v === null) return DEFAULT_MARKETS;
  const { mode, several, one } = v as { mode?: unknown; several?: unknown; one?: unknown };
  const list = Array.isArray(several) ? MARKETS.filter((m) => several.includes(m)) : [];
  return {
    mode: mode === "several" || mode === "one" ? mode : "all",
    several: list.length ? list : DEFAULT_MARKETS.several,
    one: MARKETS.find((m) => m === one) ?? DEFAULT_MARKETS.one,
  };
}
export const chosenMarkets = (c: MarketChoice): readonly Market[] => (c.mode === "all" ? MARKETS : c.mode === "one" ? [c.one] : c.several);

/** "mexc-okx-weex": the path of /api/listings. Only this exact spelling is accepted, so each choice has one cache entry. */
export const marketsPath = (markets: readonly Market[]): string => MARKETS.filter((m) => markets.includes(m)).join("-").toLowerCase();
export function parseMarketsPath(path: string): Market[] | null {
  const parts = path.length <= 80 ? path.toUpperCase().split("-") : [];
  const list = MARKETS.filter((m) => parts.includes(m));
  return list.length && marketsPath(list) === path ? list : null;
}
