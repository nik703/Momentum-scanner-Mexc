import { coinVenue } from "./coinId.ts";
import { ReconnectingSocket, type SocketStatus } from "./reconnectingSocket.ts";
import { safeJsonParse } from "./sanitize.ts";
import { VenueStreams } from "./venueStreams.ts";

/**
 * The app's ONE connection to wss://contract.mexc.com/edge.
 *
 * - A single 15s `{"method":"ping"}` heartbeat and a single reconnect loop (ReconnectingSocket).
 * - A registry of the channels the app currently WANTS. It is driven by `setFocus`:
 *     focus = null    -> scanner mode:      sub.tickers (market-wide). One sub.ticker per listed coin
 *                        was measured: about the same data, in 100 times as many messages.
 *     focus = SYMBOL  -> single-coin mode:  sub.ticker + sub.kline(Min1) + sub.deal for SYMBOL,
 *                        On desktop the boards stay live next to it (`setFocus(SYMBOL, true)`): both.
 *     Coins with a price alert (`setWatch`) that these don't cover get sub.deal, so short wicks
 *     count too, and in single-coin mode sub.ticker.
 *     While the search list is in use (`setSearch`): sub.tickers in either mode, and sub.deal for
 *     the coins it shows.
 *     Data saver (`setSaver`): nothing for the boards; starred coins they don't have and coins with a
 *     price alert get sub.ticker alone.
 *   On every (re)connect the whole registry is re-sent, so the active mode survives drops.
 * - Mode changes are diffed: unsub frames for channels being dropped are always sent BEFORE sub
 *   frames for new ones (unsub.tickers -> sub.ticker/kline/deal; unsub prev -> sub next).
 * - Coins from other exchanges ("XMR_USDT.OKX") go through VenueStreams instead, which delivers
 *   MEXC-shaped messages to the same listeners. Callers needn't tell the two apart.
 * - Consumers attach message listeners; they never subscribe or open sockets themselves.
 */

export const MEXC_WS_URL = "wss://contract.mexc.com/edge";

export interface ChannelSpec {
  /** Registry key, e.g. "tickers" or "deal:BTC_USDT". */
  key: string;
  sub: string;
  unsub: string;
}

const frame = (method: string, param: Record<string, unknown>) => JSON.stringify({ method, param });

export function tickersChannels(): ChannelSpec[] {
  return [{ key: "tickers", sub: frame("sub.tickers", {}), unsub: frame("unsub.tickers", {}) }];
}

export function focusChannels(symbol: string): ChannelSpec[] {
  return [
    { key: `ticker:${symbol}`, sub: frame("sub.ticker", { symbol }), unsub: frame("unsub.ticker", { symbol }) },
    {
      key: `kline:${symbol}`,
      sub: frame("sub.kline", { symbol, interval: "Min1" }),
      unsub: frame("unsub.kline", { symbol, interval: "Min1" }),
    },
    {
      key: `deal:${symbol}`,
      sub: frame("sub.deal", { symbol, compress: false, reduce: false }),
      unsub: frame("unsub.deal", { symbol, compress: false, reduce: false }),
    },
  ];
}

/** Trades of the alert coins `focus` doesn't cover, and their tickers unless the market-wide stream has them. With `saver`, the tickers alone. */
export function watchChannels(symbols: readonly string[], focus: string | null, saver = false): ChannelSpec[] {
  return symbols
    .filter((s) => s !== focus)
    .flatMap((s) => {
      const [ticker, , deal] = focusChannels(s);
      if (saver) return [ticker];
      return focus === null ? [deal] : [ticker, deal];
    });
}

/** What the search list needs: every ticker, and the trades of the coins it shows. */
export function searchChannels(symbols: readonly string[]): ChannelSpec[] {
  return [...tickersChannels(), ...symbols.map((s) => focusChannels(s)[2])];
}

/** One of each: the same channel may be wanted for more than one reason. */
export function uniqueChannels(all: readonly ChannelSpec[]): ChannelSpec[] {
  return [...new Map(all.map((c) => [c.key, c])).values()];
}

/** Frames to move from one channel set to another: every unsub first, then every sub. */
export function diffChannels(prev: readonly ChannelSpec[], next: readonly ChannelSpec[]): string[] {
  const nextKeys = new Set(next.map((c) => c.key));
  const prevKeys = new Set(prev.map((c) => c.key));
  return [
    ...prev.filter((c) => !nextKeys.has(c.key)).map((c) => c.unsub),
    ...next.filter((c) => !prevKeys.has(c.key)).map((c) => c.sub),
  ];
}

export type MexcMessage = Record<string, unknown> & { channel: string };
type Listener = (msg: MexcMessage) => void;

class MexcMultiplexer {
  private socket: ReconnectingSocket | null = null;
  private registry: ChannelSpec[] = [];
  private focus: string | null | undefined = undefined; // undefined = not started
  private base: ChannelSpec[] = [];
  /** The boards' prices are wanted: no coin is open, or they stay live next to it. */
  private boards = true;
  private saver = false;
  private watch: readonly string[] = [];
  private search: readonly string[] | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<{ symbol: string | null; last: SocketStatus | null; fn: (s: SocketStatus) => void }>();
  private listings: readonly string[] = [];
  private starred: readonly string[] = [];
  private venues = new VenueStreams((m) => this.deliver(m), () => this.tellStatus());
  private connectedListeners = new Set<(reconnect: boolean) => void>();
  private status: SocketStatus = "connecting";
  private opens = 0;
  /** The focused coin turned out not to exist. */
  private dropped = false;

  /** Switches mode. `null` = scanner (sub.tickers); a symbol = single-coin channels for it, `boards` = and sub.tickers. */
  setFocus(symbol: string | null, boards = false): void {
    boards ||= symbol === null;
    if (symbol === this.focus && boards === this.boards) return;
    if (symbol !== this.focus) this.dropped = false;
    this.focus = symbol;
    this.boards = boards;
    this.base = symbol === null || this.dropped || coinVenue(symbol) ? [] : focusChannels(symbol);
    this.apply();
  }

  /** Data saver: the boards are refreshed by their syncs alone. An open coin, alerts and search stay live. */
  setSaver(on: boolean): void {
    if (on === this.saver) return;
    this.saver = on;
    if (this.focus !== undefined) this.apply();
  }

  /** Coins with a price alert: every trade of theirs keeps coming, whatever is open. */
  setWatch(symbols: readonly string[]): void {
    this.watch = symbols;
    if (this.focus !== undefined) this.apply();
  }

  /** Coins in the search list while it is in use, null when it isn't. */
  setSearch(symbols: readonly string[] | null): void {
    this.search = symbols;
    if (this.focus !== undefined) this.apply();
  }

  /** Coins of other exchanges on the boards: their prices come while the boards are live. */
  setListings(symbols: readonly string[]): void {
    this.listings = symbols;
    if (this.focus !== undefined) this.apply();
  }

  /** The same for starred coins the boards don't have. */
  setStarred(symbols: readonly string[]): void {
    this.starred = symbols;
    if (this.focus !== undefined) this.apply();
  }

  /** Drops the single-coin channels for a focus that turned out invalid (404), keeping focus mode. */
  dropFocusChannels(symbol: string): void {
    if (this.focus !== symbol) return;
    this.base = [];
    this.dropped = true;
    this.apply();
  }

  getFocus(): string | null | undefined {
    return this.focus;
  }

  /** Current desired channel keys (exposed for diagnostics/tests). */
  activeChannels(): string[] {
    return this.registry.map((c) => c.key);
  }

  getStatus(): SocketStatus {
    return this.status;
  }

  addListener(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Status of MEXC's connection, or of the one `symbol` comes through. */
  onStatus(fn: (s: SocketStatus) => void, symbol: string | null = null): () => void {
    const entry = { symbol: symbol !== null && coinVenue(symbol) ? symbol : null, last: null, fn };
    this.statusListeners.add(entry);
    this.tellStatus();
    return () => {
      this.statusListeners.delete(entry);
    };
  }

  private tellStatus() {
    for (const l of [...this.statusListeners]) {
      const s = l.symbol === null ? this.status : this.venues.status(l.symbol);
      if (s === l.last) continue;
      l.last = s;
      l.fn(s);
    }
  }

  private deliver(m: MexcMessage) {
    for (const fn of this.listeners) {
      try {
        fn(m);
      } catch {
        /* one consumer's failure must not starve the others (scanner board vs drawer feed) */
      }
    }
  }

  /** Fires after the registry has been (re)sent on each open; `reconnect` is false for the first open. */
  onConnected(fn: (reconnect: boolean) => void): () => void {
    this.connectedListeners.add(fn);
    return () => {
      this.connectedListeners.delete(fn);
    };
  }

  private apply() {
    const mexc = (s: string) => coinVenue(s) === null;
    const focus = this.focus ?? null;
    const next = uniqueChannels([
      ...this.base,
      ...(!this.boards ? [] : this.saver ? this.starred.filter(mexc).map((s) => focusChannels(s)[0]) : tickersChannels()),
      ...watchChannels(this.watch.filter(mexc), focus, this.saver),
      ...(this.search ? searchChannels(this.search.filter(mexc)) : []),
    ]);
    this.venues.want(
      [...(this.boards ? [...(this.saver ? [] : this.listings), ...this.starred] : []), ...this.watch],
      [...(focus && !this.dropped ? [focus] : []), ...(this.saver ? [] : this.watch), ...(this.search ?? [])],
    );
    const frames = diffChannels(this.registry, next);
    this.registry = next;
    this.ensureSocket();
    // Frames are sent only while OPEN. If not open yet, onOpen sends the full registry.
    if (this.socket) for (const f of frames) this.socket.send(f);
  }

  private ensureSocket() {
    if (this.socket || typeof window === "undefined") return;
    this.socket = new ReconnectingSocket({
      urls: [MEXC_WS_URL],
      heartbeat: { ms: 15_000, payload: JSON.stringify({ method: "ping" }) },
      staleMs: 45_000,
      onOpen: (send) => {
        for (const c of this.registry) send(c.sub);
        const reconnect = this.opens++ > 0;
        for (const fn of this.connectedListeners) fn(reconnect);
      },
      onMessage: (raw) => {
        // Size-capped, prototype-key-stripping parse; undefined for "pong"-style or invalid frames.
        const msg = safeJsonParse(raw);
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
        const m = msg as Record<string, unknown>;
        if (typeof m.channel !== "string" || m.channel.length > 64) return;
        this.deliver(m as MexcMessage);
      },
      onStatus: (s) => {
        this.status = s;
        this.tellStatus();
      },
    });
  }
}

/** App-wide singleton (browser only). */
export const mexcSocket = new MexcMultiplexer();
