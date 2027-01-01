import type { Market } from "./coinId.ts";
import type { FormationPattern } from "./formations.ts";

/** Wire format returned by GET /api/scanner. */
export interface BootstrapCandles {
  /** Candle open time, epoch ms. */
  t: number[];
  /** Open price. */
  o: number[];
  /** Close price. */
  c: number[];
  /** Turnover in USDT (MEXC `amount`). */
  a: number[];
}

export interface BootstrapSymbol {
  symbol: string;
  lastPrice: number;
  /** 24h turnover in USDT. */
  amount24: number;
  /** 24h volume in contracts. */
  volume24: number;
  /** When the candles and 24h figures were fetched. Absent for a fallback-venue payload. */
  at?: number;
  /** Up to 24 x Min5 candles, oldest first. Last candle is the in-progress one. */
  k: BootstrapCandles;
}

/** Where the scanner's baseline Min5 history came from (MEXC normally; a fallback venue when MEXC REST is blocked). */
export type BootstrapSource = "MEXC" | "BINANCE" | "BYBIT" | "OKX" | "GATE";

export interface BootstrapPayload {
  generatedAt: number;
  interval: "Min5";
  /**
   * "MEXC" (default when absent). For a fallback venue, `amount24`/`volume24` and candle turnover
   * are that venue's figures and symbols may include coins MEXC doesn't list: the client re-anchors
   * and rescales each symbol on its first MEXC WebSocket tick and hides symbols MEXC never ticks.
   */
  source?: BootstrapSource;
  symbols: BootstrapSymbol[];
  /** Symbols whose kline fetch failed (they are omitted from `symbols`). */
  failed: number;
  /** Of those, how many the server is still collecting: ask again in a few seconds. */
  pending?: number;
}

/** GET /api/listings/[markets]: coins of the other exchanges, in the same form. */
export interface ListingsPayload {
  generatedAt: number;
  symbols: BootstrapSymbol[];
  /** Coins whose candles are still on their way. */
  pending: number;
  /** Exchanges that didn't answer. */
  down: Market[];
}

export type Timeframe = "15M" | "30M" | "1H";

export const TIMEFRAMES: readonly Timeframe[] = ["15M", "30M", "1H"] as const;

/** Number of Min5 candles in each timeframe window. */
export const TF_CANDLES: Record<Timeframe, number> = { "15M": 3, "30M": 6, "1H": 12 };

export interface TfMetrics {
  /** % price move over the window, null when history is too short. */
  move: number | null;
  /** Current window USDT turnover (including live delta). */
  turnover: number;
  /** % change of window turnover vs baseline, null when baseline history is missing. */
  volChange: number | null;
  /** Intact chart formation on this timeframe, with the live price inside it. Absent = none (or not scanned). */
  formation?: FormationPattern;
  /** A scanned formation that the live price is currently outside of. */
  formationLeft?: boolean;
}

export interface ScannerRow {
  symbol: string;
  price: number;
  amount24: number;
  /** MEXC 24h volume in contracts (from the live ticker), when known. Seeds the drawer's contract size. */
  volume24?: number;
  /** -1 / 0 / 1 direction of the latest price change. */
  tickDir: -1 | 0 | 1;
  /** Increments whenever the price changes; used to retrigger the flash animation. */
  tickSeq: number;
  tf: Record<Timeframe, TfMetrics>;
}

export type WsStatus = "CONNECTING" | "CONNECTED" | "RECONNECTING";

/* ------------------------------------------------------------------ */
/* Contract Inspection Drawer                                          */
/* ------------------------------------------------------------------ */

/** One Min1 candle as returned by GET /api/contract/[symbol]. */
export interface ContractKline {
  /** Candle open time, epoch ms. */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Volume in contracts. */
  vol: number;
  /** Turnover in USDT. */
  amount: number;
}

export interface ContractTicker {
  lastPrice: number;
  fairPrice: number;
  indexPrice: number;
  /** Funding rate as a fraction (0.0001 = 0.01%). */
  fundingRate: number;
  amount24: number;
  volume24: number;
  /** 24h change as a fraction. */
  riseFallRate: number;
  high24Price: number;
  lower24Price: number;
  holdVol: number;
  timestamp: number;
}

/** One recent trade from GET /api/contract/[symbol] (oldest first). */
export interface ContractTrade {
  /** MEXC trade id, used to dedupe REST history against the live sub.deal stream. */
  id: string;
  price: number;
  /** Quantity in contracts. */
  vol: number;
  /** MEXC `T`: 1 = aggressive taker buy, 2 = aggressive taker sell. */
  side: 1 | 2;
  /** MEXC `O`: 1 = opening a new position, 2 = closing an existing one, 3 = both/neutral (default). */
  openFlag: number;
  timestampMs: number;
}

/** Venue that provided the drawer's REST history. "LIVE" = none: MEXC WebSocket only. */
export type HistorySource = Market | "LIVE";

export interface ContractDetail {
  symbol: string;
  /** Which venue served the 60×Min1 / trades / ticker bootstrap. Absent on older payloads = "MEXC". */
  source?: HistorySource;
  /**
   * "contracts": kline `vol` and trade `vol` are MEXC contracts (source MEXC).
   * "base": they are base-coin quantities (fallback venues); the client converts them into MEXC
   * contracts once MEXC's contract size is known from the live stream.
   */
  volumeUnit?: "contracts" | "base";
  baseCoin: string;
  /** Base units per contract (e.g. 0.0001 BTC). Null if the detail endpoint failed. */
  contractSize: number | null;
  priceScale: number | null;
  ticker: ContractTicker;
  /** Up to 60 Min1 candles, oldest first; the last one is still forming. */
  klines: ContractKline[];
  /**
   * Up to 100 most recent trades, oldest first. MEXC caps this endpoint at 100 whatever `limit`
   * is: about 7s of BTC, minutes of mid-caps. [] if unavailable. Hydrates the 10S and 1S charts.
   */
  trades: ContractTrade[];
  generatedAt: number;
}

export interface ApiError {
  error: string;
  detail?: string;
}

/** Item in GET /api/symbols (every active *_USDT perpetual). */
export interface UniverseItem {
  symbol: string;
  lastPrice: number;
  amount24: number;
  /** 24h change as a fraction. */
  riseFallRate: number;
}

/** Internal chart candle (epoch-ms open time; v = contracts, a = USDT turnover). */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  a: number;
}
