import { parseCoinId, venueSymbol, type Venue } from "./coinId.ts";
import { ReconnectingSocket, type SocketStatus } from "./reconnectingSocket.ts";
import { safeJsonParse } from "./sanitize.ts";

/**
 * Live prices and trades of coins taken from exchanges other than MEXC, turned into the messages MEXC's
 * own stream sends (push.tickers, push.ticker, push.deal), so everything that listens to MEXC works for
 * them unchanged. One connection per exchange and 90 coins, open only while such a coin is wanted.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : isObj(v) ? [v] : []);
const n = (v: unknown): number | undefined => {
  const x = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(x) ? x : undefined;
};

export interface VenueTick {
  sym: string;
  last?: number;
  amount24?: number;
  /** In coins, from an exchange that gives no turnover. */
  volume24?: number;
  high?: number;
  low?: number;
  /** 24h change as a fraction. */
  change?: number;
  funding?: number;
  at?: number;
}
export interface VenueTrade {
  sym: string;
  p: unknown;
  /** Contracts, or coins where a contract is one coin. */
  v: unknown;
  /** Taker side: 1 buy, 2 sell. */
  T: 1 | 2;
  t: unknown;
  i?: unknown;
}
export type VenueEvent = { ticks: VenueTick[] } | { trades: VenueTrade[] };

interface Stream {
  url: (tickers: readonly string[], trades: readonly string[]) => string | Promise<string>;
  subscribe: (tickers: readonly string[], trades: readonly string[]) => unknown[];
  heartbeat?: { ms: number; payload: string | (() => string) };
  gzip?: boolean;
  /** The answer to a ping from the exchange, or null when `raw` isn't one. */
  pong?: (raw: string) => string | null;
  parse: (m: Obj) => VenueEvent | null;
}
const json = JSON.stringify;
const at = (url: string) => () => url;
const change = (last?: number, open?: number) => (last && open ? last / open - 1 : undefined);
const secs = () => Math.floor(Date.now() / 1000);

const STREAMS: Record<Venue, Stream> = {
  BINANCE: {
    url: (k, d) => `wss://fstream.binance.com/market/stream?streams=${[...k.map((s) => `${s.toLowerCase()}@miniTicker`), ...d.map((s) => `${s.toLowerCase()}@aggTrade`)].join("/")}`,
    subscribe: () => [],
    parse: (m) => {
      const d = isObj(m.data) ? m.data : m;
      if (d.e === "24hrMiniTicker") return { ticks: [{ sym: String(d.s), last: n(d.c), amount24: n(d.q), high: n(d.h), low: n(d.l), change: change(n(d.c), n(d.o)), at: n(d.E) }] };
      if (d.e === "aggTrade") return { trades: [{ sym: String(d.s), p: n(d.p), v: n(d.q), T: d.m === true ? 2 : 1, t: n(d.T), i: d.a }] };
      return null;
    },
  },
  OKX: {
    url: at("wss://ws.okx.com/ws/v5/public"),
    subscribe: (k, d) => [{ op: "subscribe", args: [...k.map((instId) => ({ channel: "tickers", instId })), ...d.map((instId) => ({ channel: "trades", instId }))] }],
    heartbeat: { ms: 20_000, payload: "ping" },
    parse: (m) => {
      const c = isObj(m.arg) ? m.arg.channel : null;
      if (c === "tickers")
        return { ticks: list(m.data).map((d) => ({ sym: String(d.instId), last: n(d.last), volume24: n(d.volCcy24h), high: n(d.high24h), low: n(d.low24h), change: change(n(d.last), n(d.open24h)), at: n(d.ts) })) };
      if (c === "trades") return { trades: list(m.data).map((d) => ({ sym: String(d.instId), p: n(d.px), v: n(d.sz), T: d.side === "sell" ? 2 : 1, t: n(d.ts), i: d.tradeId })) };
      return null;
    },
  },
  BYBIT: {
    url: at("wss://stream.bybit.com/v5/public/linear"),
    subscribe: (k, d) => [{ op: "subscribe", args: [...k.map((s) => `tickers.${s}`), ...d.map((s) => `publicTrade.${s}`)] }],
    heartbeat: { ms: 20_000, payload: json({ op: "ping" }) },
    parse: (m) => {
      const topic = String(m.topic);
      // After the first one, a ticker message holds only what changed.
      if (topic.startsWith("tickers."))
        return { ticks: list(m.data).map((d) => ({ sym: topic.slice(8), last: n(d.lastPrice), amount24: n(d.turnover24h), high: n(d.highPrice24h), low: n(d.lowPrice24h), change: n(d.price24hPcnt), funding: n(d.fundingRate), at: n(m.ts) })) };
      if (topic.startsWith("publicTrade.")) return { trades: list(m.data).map((d) => ({ sym: topic.slice(12), p: n(d.p), v: n(d.v), T: d.S === "Sell" ? 2 : 1, t: n(d.T), i: d.i })) };
      return null;
    },
  },
  BITGET: {
    url: at("wss://ws.bitget.com/v2/ws/public"),
    subscribe: (k, d) => {
      const args = [...k.map((instId) => ({ instType: "USDT-FUTURES", channel: "ticker", instId })), ...d.map((instId) => ({ instType: "USDT-FUTURES", channel: "trade", instId }))];
      return Array.from({ length: Math.ceil(args.length / 30) }, (_, i) => ({ op: "subscribe", args: args.slice(i * 30, i * 30 + 30) })); // messages are limited to 4 KB
    },
    heartbeat: { ms: 25_000, payload: "ping" },
    parse: (m) => {
      const arg = isObj(m.arg) ? m.arg : {};
      if (arg.channel === "ticker")
        return { ticks: list(m.data).map((d) => ({ sym: String(d.instId), last: n(d.lastPr), amount24: n(d.quoteVolume), high: n(d.high24h), low: n(d.low24h), change: n(d.change24h), funding: n(d.fundingRate), at: n(d.ts) ?? n(m.ts) })) };
      if (arg.channel === "trade") return { trades: list(m.data).map((d) => ({ sym: String(arg.instId), p: n(d.price), v: n(d.size), T: d.side === "sell" ? 2 : 1, t: n(d.ts), i: d.tradeId })) };
      return null;
    },
  },
  GATE: {
    url: at("wss://fx-ws.gateio.ws/v4/ws/usdt"),
    subscribe: (k, d) => [
      { time: secs(), channel: "futures.tickers", event: "subscribe", payload: k },
      ...(d.length ? [{ time: secs(), channel: "futures.trades", event: "subscribe", payload: d }] : []),
    ],
    heartbeat: { ms: 15_000, payload: () => json({ time: secs(), channel: "futures.ping" }) },
    parse: (m) => {
      if (m.event !== "update") return null;
      if (m.channel === "futures.tickers")
        return { ticks: list(m.result).map((d) => ({ sym: String(d.contract), last: n(d.last), amount24: n(d.volume_24h_quote), high: n(d.high_24h), low: n(d.low_24h), change: (n(d.change_percentage) ?? Number.NaN) / 100, funding: n(d.funding_rate), at: n(m.time_ms) })) };
      if (m.channel === "futures.trades") return { trades: list(m.result).map((d) => ({ sym: String(d.contract), p: n(d.price), v: Math.abs(n(d.size) ?? 0), T: (n(d.size) ?? 0) < 0 ? 2 : 1, t: n(d.create_time_ms), i: d.id })) };
      return null;
    },
  },
  HYPER: {
    url: at("wss://api.hyperliquid.xyz/ws"),
    subscribe: (k, d) => [...k.map((coin) => ({ type: "activeAssetCtx", coin })), ...d.map((coin) => ({ type: "trades", coin }))].map((subscription) => ({ method: "subscribe", subscription })),
    heartbeat: { ms: 30_000, payload: json({ method: "ping" }) },
    parse: (m) => {
      if (m.channel === "activeAssetCtx" && isObj(m.data) && isObj(m.data.ctx)) {
        const c = m.data.ctx;
        const last = n(c.midPx) ?? n(c.markPx);
        return { ticks: [{ sym: String(m.data.coin), last, amount24: n(c.dayNtlVlm), change: change(last, n(c.prevDayPx)), funding: n(c.funding) }] };
      }
      if (m.channel === "trades") return { trades: list(m.data).map((d) => ({ sym: String(d.coin), p: n(d.px), v: n(d.sz), T: d.side === "A" ? 2 : 1, t: n(d.time), i: d.tid })) };
      return null;
    },
  },
  BINGX: {
    url: at("wss://open-api-swap.bingx.com/swap-market"),
    subscribe: (k, d) => [...k.map((s) => `${s}@ticker`), ...d.map((s) => `${s}@trade`)].map((dataType, i) => ({ id: String(i), reqType: "sub", dataType })),
    gzip: true,
    pong: (raw) => (raw === "Ping" ? "Pong" : null),
    parse: (m) => {
      const type = String(m.dataType);
      if (type.endsWith("@ticker")) return { ticks: list(m.data).map((d) => ({ sym: String(d.s), last: n(d.c), amount24: n(d.q), high: n(d.h), low: n(d.l), at: n(d.E) })) }; // `o` isn't the price 24h ago
      if (type.endsWith("@trade")) return { trades: list(m.data).map((d) => ({ sym: String(d.s), p: n(d.p), v: n(d.q), T: d.m === true ? 2 : 1, t: n(d.T), i: d.t })) };
      return null;
    },
  },
  KUCOIN: {
    url: async () => {
      const r = await fetch("/api/kucoin-stream", { signal: AbortSignal.timeout(10_000) });
      const b = (await r.json()) as { token?: unknown };
      if (typeof b.token !== "string") throw new Error("no token");
      return `wss://ws-api-futures.kucoin.com/?token=${encodeURIComponent(b.token)}`;
    },
    subscribe: (k, d) => [
      { id: "1", type: "subscribe", topic: `/contractMarket/snapshot:${k.join(",")}` },
      ...(d.length ? [{ id: "2", type: "subscribe", topic: `/contractMarket/execution:${d.join(",")}` }] : []),
    ],
    heartbeat: { ms: 18_000, payload: json({ id: "3", type: "ping" }) },
    parse: (m) => {
      const ms = (d: Obj) => (n(d.ts) ?? Number.NaN) / 1e6; // sent in nanoseconds
      if (m.subject === "snapshot.24h")
        return { ticks: list(m.data).map((d) => ({ sym: String(d.symbol), last: n(d.lastPrice), amount24: n(d.turnover), high: n(d.highPrice), low: n(d.lowPrice), change: n(d.priceChgPct), funding: n(d.fundingRate), at: ms(d) })) };
      if (m.subject === "match") return { trades: list(m.data).map((d) => ({ sym: String(d.symbol), p: n(d.price), v: n(d.size), T: d.side === "sell" ? 2 : 1, t: ms(d), i: d.tradeId })) };
      return null;
    },
  },
  WEEX: {
    url: at("wss://ws-contract.weex.com/v3/ws/public"),
    subscribe: (k, d) => [{ method: "SUBSCRIBE", params: [...k.map((s) => `${s}@ticker`), ...d.map((s) => `${s}@trade`)], id: 1 }],
    pong: (raw) => (raw.includes('"ping"') && raw.length < 200 ? json({ method: "PONG", id: 1 }) : null),
    parse: (m) => {
      const sym = String(m.s);
      if (m.e === "ticker") return { ticks: list(m.d).map((d) => ({ sym, last: n(d.c), amount24: n(d.q), high: n(d.h), low: n(d.l), change: n(d.P), at: n(m.E) })) };
      if (m.e === "trade" || m.e === "tradeSnapshot") return { trades: list(m.d).map((d) => ({ sym, p: n(d.p), v: n(d.q), T: d.m === true ? 2 : 1, t: n(d.T), i: d.t })) };
      return null;
    },
  },
};

export function parseVenueMessage(venue: Venue, raw: string): VenueEvent | null {
  const m = safeJsonParse(raw);
  return isObj(m) ? STREAMS[venue].parse(m) : null;
}

/** Coins per connection: WEEX allows 100 channels. */
const PER_SOCKET = 90;
const SETTLE_MS = 60;
const RETRY_MS = 15_000;
type Emit = (m: Obj & { channel: string }) => void;

interface Line {
  venue: Venue;
  ids: ReadonlySet<string>;
  deals: string;
  socket: ReconnectingSocket | null;
  status: SocketStatus;
  closed: boolean;
}

export class VenueStreams {
  private lines: Line[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tickers: readonly string[] = [];
  private deals: readonly string[] = [];
  private readonly emit: Emit;
  private readonly onChange: () => void;

  constructor(emit: Emit, onChange: () => void) {
    this.emit = emit;
    this.onChange = onChange;
  }

  /** Coins whose prices are wanted, and those whose trades are wanted too. MEXC's own are skipped. */
  want(tickers: readonly string[], deals: readonly string[]): void {
    const own = (ids: readonly string[]) => [...new Set(ids.filter((s) => s.includes(".")))].sort();
    this.deals = own(deals);
    this.tickers = own([...tickers, ...deals]);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settle(), SETTLE_MS);
  }

  /** The connection a coin comes through. */
  status(id: string): SocketStatus {
    return this.lines.find((l) => l.ids.has(id))?.status ?? "connecting";
  }

  private settle() {
    const byVenue = new Map<Venue, string[]>();
    for (const id of this.tickers) {
      const c = parseCoinId(id);
      if (!c || c.market === "MEXC") continue;
      const ids = byVenue.get(c.market);
      if (ids) ids.push(id);
      else byVenue.set(c.market, [id]);
    }
    const next: Line[] = [];
    for (const [venue, ids] of byVenue) {
      const deals = this.deals.filter((d) => ids.includes(d));
      // A list that only lost a few coins keeps its connection.
      const open = this.lines.filter((l) => l.venue === venue);
      const has = new Set(open.flatMap((l) => [...l.ids]));
      if (open.length && ids.every((s) => has.has(s)) && has.size <= ids.length * 1.5 && open.map((l) => l.deals).join("") === deals.join()) {
        next.push(...open);
        continue;
      }
      for (let i = 0; i < ids.length; i += PER_SOCKET) {
        const part = ids.slice(i, i + PER_SOCKET);
        next.push({ venue, ids: new Set(part), deals: deals.filter((d) => part.includes(d)).join(), socket: null, status: "connecting", closed: false });
      }
    }
    for (const l of this.lines) {
      if (next.includes(l)) continue;
      l.closed = true;
      l.socket?.close();
    }
    const fresh = next.filter((l) => !this.lines.includes(l));
    this.lines = next;
    for (const l of fresh) void this.connect(l);
    this.onChange();
  }

  private async connect(l: Line): Promise<void> {
    const s = STREAMS[l.venue];
    const name = (id: string) => venueSymbol(parseCoinId(id)!.base, l.venue);
    const idOf = new Map([...l.ids].map((id) => [name(id), id]));
    const tickers = [...idOf.keys()];
    const deals = l.deals ? l.deals.split(",").map(name) : [];
    let url: string;
    try {
      url = await s.url(tickers, deals);
    } catch {
      setTimeout(() => !l.closed && void this.connect(l), RETRY_MS);
      return;
    }
    if (l.closed) return;
    l.socket = new ReconnectingSocket({
      urls: [url],
      onOpen: (send) => {
        for (const m of s.subscribe(tickers, deals)) send(json(m));
      },
      onMessage: (raw, send) => {
        const pong = s.pong?.(raw);
        if (pong) return void send(pong);
        const e = parseVenueMessage(l.venue, raw);
        if (e) this.forward(e, idOf);
      },
      onStatus: (st) => {
        l.status = st;
        this.onChange();
      },
      heartbeat: s.heartbeat,
      binary: s.gzip ? "gzip" : undefined,
      staleMs: 90_000,
    });
  }

  private forward(e: VenueEvent, idOf: ReadonlyMap<string, string>) {
    if ("ticks" in e) {
      for (const t of e.ticks) {
        const symbol = idOf.get(t.sym);
        if (!symbol) continue;
        const timestamp = t.at ?? Date.now();
        const all: Obj = { symbol, lastPrice: t.last, amount24: t.amount24, volume24: t.volume24, riseFallRate: t.change, high24Price: t.high, lower24Price: t.low, fundingRate: t.funding, timestamp };
        for (const k of Object.keys(all)) if (all[k] === undefined || Number.isNaN(all[k])) delete all[k];
        if (t.last) this.emit({ channel: "push.tickers", data: [all], venue: true });
        if (this.deals.includes(symbol)) this.emit({ channel: "push.ticker", symbol, data: { ...all, volume24: undefined }, ts: timestamp });
      }
      return;
    }
    const bySymbol = new Map<string, VenueTrade[]>();
    for (const t of e.trades) {
      const symbol = idOf.get(t.sym);
      if (!symbol) continue;
      const g = bySymbol.get(symbol);
      if (g) g.push(t);
      else bySymbol.set(symbol, [t]);
    }
    for (const [symbol, trades] of bySymbol) this.emit({ channel: "push.deal", symbol, data: trades.map(({ p, v, T, t, i }) => ({ p, v, T, t, i })) });
  }
}
