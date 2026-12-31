import { EXCHANGES, LiqRollup, WINDOW_15M_MS, type LiqEvent, type LiqPoint, type LiqTotals } from "./liquidations.ts";
import { SOURCE_BY_CODE, SOURCE_BY_ID, SOURCE_IDS, planFor, type SourceId } from "./liqSources.ts";
import { ReconnectingSocket } from "./reconnectingSocket.ts";
import { trueNow } from "./sanitize.ts";
import { priceMultiplier } from "./symbol.ts";
import { sourceStatusStore, type SourceStatus } from "./sourceStatus.ts";

export { binanceStreams, binanceUrl, bybitTopic, loadOkxCtVals, okxInstIds } from "./liqSources.ts";

const TAPE_MAX = 200;
/** Dedupe ids remembered (bounded). */
const SEEN_MAX = 5_000;
/**
 * Binance answers restricted regions (e.g. the US) with HTTP 451 on REST, while its WebSocket
 * still opens and then sends nothing. A long silence only adds an explanatory note.
 */
const BN_SILENCE_MS = 120_000;
/** A rejected subscription is retried once soon (venues also reject for passing errors), then rarely. */
const REJECT_RETRY_MS = [5_000, 5 * 60_000] as const;
/** Open this long without a rejection: the subscription stands. */
const ACCEPTED_MS = 10_000;
const FLUSH_MS = 250;
const PRUNE_MS = 1_000;

export interface LiquidationSnapshot {
  base: string;
  /** Sources currently switched on. */
  enabled: readonly SourceId[];
  status: Readonly<Record<SourceId, SourceStatus>>;
  /** Optional per-source explanation, e.g. "Not listed on Gate.io". */
  notes: Readonly<Partial<Record<SourceId, string>>>;
  /** Live tape of ENABLED sources (forced liquidations), newest first. */
  tape: readonly LiqEvent[];
  /** Trailing-15-minute forced-liquidation totals of enabled sources. */
  window15m: LiqTotals;
  /** Forced liquidations of enabled sources since the drawer opened, summed per second or minute (chart, flow bias). */
  history: readonly LiqPoint[];
  /** Trailing-15m USD of SHORT liquidations (forced buys, bullish squeeze pressure). */
  shortLiqUsd15m: number;
  /** Trailing-15m USD of LONG liquidations (forced sells, bearish cascade pressure). */
  longLiqUsd15m: number;
  /** USD-weighted average fill/bankruptcy price of trailing-15m liquidations; 0 when none. */
  liqVwap15m: number;
  /** Forced-liquidation totals since the drawer opened (enabled sources). */
  session: LiqTotals;
}

interface Conn {
  socket: ReconnectingSocket | null;
  retry: ReturnType<typeof setTimeout> | null;
  /** Rejected subscriptions in a row. */
  rejects: number;
  /** Bumped on every disconnect, so a late async plan for an old connection is discarded. */
  gen: number;
}

const ALL_IDLE = (): Record<SourceId, SourceStatus> =>
  Object.fromEntries(SOURCE_IDS.map((id) => [id, "idle"])) as Record<SourceId, SourceStatus>;

/**
 * Aggregates forced liquidations for one base asset from up to 8 venues. Each source connects or
 * disconnects on its own as it is toggled in Settings (setEnabled). A disabled source's socket is
 * closed and its events are hidden from every output. start() and stop() can be called repeatedly.
 */
export class LiquidationFeed {
  private listeners = new Set<() => void>();
  private eventListeners = new Set<(events: readonly LiqEvent[]) => void>();
  private enabled: Set<SourceId>;
  private conns = new Map<SourceId, Conn>();
  private tape: LiqEvent[] = []; // forced liquidations, newest first, capped
  private rollups = new Map<SourceId, LiqRollup>();
  private sessions = new Map<SourceId, LiqTotals>();
  private seen = new Set<string>();
  private status: Record<SourceId, SourceStatus> = ALL_IDLE();
  private notes: Partial<Record<SourceId, string>> = {};
  private bnOpenedAt: number | null = null;
  private bnFrames = 0;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private dirty = false;
  private running = false;
  private snap: LiquidationSnapshot;

  readonly base: string;
  private readonly priceUnits: number;

  /** `priceUnits`: the open MEXC contract's price multiplier, e.g. 1000 for 1000BONK_USDT. */
  constructor(base: string, enabled: Iterable<SourceId> = SOURCE_IDS, priceUnits = 1) {
    this.base = base;
    this.priceUnits = priceUnits;
    this.enabled = new Set(enabled);
    this.snap = this.build();
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): LiquidationSnapshot => this.snap;

  /**
   * Called synchronously with each batch of NEW (deduplicated) events from enabled sources, without
   * waiting for the 250ms snapshot flush. Audio pings use this so they stay low-latency.
   */
  onEvents = (fn: (events: readonly LiqEvent[]) => void) => {
    this.eventListeners.add(fn);
    return () => {
      this.eventListeners.delete(fn);
    };
  };

  start(): void {
    if (this.running || !this.base) return;
    this.running = true;
    for (const id of SOURCE_IDS) if (this.enabled.has(id)) this.connect(id);
    this.timers.push(
      setInterval(() => this.flush(), FLUSH_MS),
      setInterval(() => {
        if (this.prune()) this.dirty = true;
        this.checkBinanceSilence();
      }, PRUNE_MS),
    );
    this.publishStatus();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    for (const id of SOURCE_IDS) this.disconnect(id);
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    sourceStatusStore.reset();
  }

  /** Applies the Settings toggles: disabled sources close immediately, newly enabled ones connect. */
  setEnabled(ids: Iterable<SourceId>): void {
    const next = new Set(ids);
    const changed = next.size !== this.enabled.size || [...next].some((id) => !this.enabled.has(id));
    if (!changed) return;
    this.enabled = next;
    if (this.running) {
      for (const id of SOURCE_IDS) {
        const on = next.has(id);
        const conn = this.conns.get(id);
        if (on && !conn) this.connect(id);
        if (!on && conn) this.disconnect(id);
      }
    }
    this.dirty = true;
    this.flush();
  }

  /** Sizes of every rolling buffer (diagnostics and the flood test). */
  bufferSizes() {
    let buckets = 0;
    for (const r of this.rollups.values()) buckets += r.size;
    return { tape: this.tape.length, seen: this.seen.size, buckets };
  }

  /* ---------------------------------------------------------------- */

  private connect(id: SourceId) {
    const conn: Conn = { socket: null, retry: null, rejects: 0, gen: (this.conns.get(id)?.gen ?? 0) + 1 };
    this.conns.set(id, conn);
    this.setStatus(id, "connecting");
    this.openPlan(id, conn, 0);
  }

  private openPlan(id: SourceId, conn: Conn, attempt: number) {
    const gen = conn.gen;
    const alive = () => this.running && this.conns.get(id) === conn && conn.gen === gen;
    planFor(id, this.base)
      .then((r) => {
        if (!alive()) return;
        if ("unlisted" in r) {
          // The venue doesn't list this asset: open no socket at all.
          this.setNote(id, r.unlisted);
          this.setStatus(id, "closed");
          return;
        }
        const plan = r.plan;
        if (attempt > 0) this.setNote(id, undefined);
        conn.socket = new ReconnectingSocket({
          urls: plan.urls,
          heartbeat: plan.heartbeat,
          staleMs: plan.staleMs,
          binary: plan.binary,
          onOpen: (send) => {
            for (const f of plan.subscribe) send(f);
            if (conn.rejects === 0) return;
            if (conn.retry) clearTimeout(conn.retry);
            conn.retry = setTimeout(() => {
              if (!alive() || !conn.socket) return;
              conn.rejects = 0;
              this.setNote(id, undefined);
            }, ACCEPTED_MS);
          },
          onMessage: (d, send) => {
            if (!alive()) return;
            if (id === "binance") {
              this.bnFrames++;
              if (this.notes.binance) this.setNote("binance", undefined);
            }
            if (plan.control?.(d, send)) return;
            const note = plan.rejectNote?.(d);
            if (note) {
              const sock = conn.socket;
              conn.socket = null;
              sock?.close();
              const again = conn.rejects++ > 0;
              if (again) this.setNote(id, note);
              this.setStatus(id, again ? "closed" : "reconnecting");
              if (conn.retry) clearTimeout(conn.retry);
              conn.retry = setTimeout(() => this.openPlan(id, conn, 0), REJECT_RETRY_MS[again ? 1 : 0]);
              return;
            }
            this.add(plan.parse(d));
          },
          onStatus: (s) => {
            if (!alive() || !conn.socket) return; // rejected: its status is set above
            if (id === "binance") this.bnOpenedAt = s === "open" ? Date.now() : null;
            this.setStatus(id, s);
          },
        });
      })
      .catch(() => {
        if (!alive()) return;
        // Metadata (contract size) unavailable: without it there's no accurate USD, so don't stream.
        this.setStatus(id, "error");
        this.setNote(id, `${SOURCE_BY_ID[id].label}: contract metadata unavailable, retrying`);
        conn.retry = setTimeout(() => this.openPlan(id, conn, attempt + 1), Math.min(60_000, 5_000 * 2 ** attempt));
      });
  }

  private disconnect(id: SourceId) {
    const conn = this.conns.get(id);
    if (!conn) return;
    conn.gen++;
    conn.socket?.close();
    if (conn.retry) clearTimeout(conn.retry);
    this.conns.delete(id);
    if (id === "binance") {
      this.bnOpenedAt = null;
      this.bnFrames = 0;
    }
    this.setNote(id, undefined);
    this.status = { ...this.status, [id]: "idle" };
    this.dirty = true;
    this.publishStatus();
  }

  private checkBinanceSilence() {
    if (!this.enabled.has("binance") || this.bnFrames > 0 || this.bnOpenedAt === null || this.notes.binance) return;
    if (Date.now() - this.bnOpenedAt < BN_SILENCE_MS) return;
    this.setNote("binance", "No Binance liquidations yet (quiet market, or region-restricted: HTTP 451)");
  }

  private setNote(id: SourceId, note: string | undefined) {
    if (this.notes[id] === note) return;
    const next = { ...this.notes };
    if (note === undefined) delete next[id];
    else next[id] = note;
    this.notes = next;
    this.dirty = true;
    this.publishStatus();
  }

  private setStatus(id: SourceId, s: SourceStatus) {
    if (!this.running || this.status[id] === s) return;
    this.status = { ...this.status, [id]: s };
    this.dirty = true;
    this.publishStatus();
  }

  private publishStatus() {
    if (this.running) sourceStatusStore.publish({ active: true, status: this.status, notes: this.notes });
  }

  private add(events: LiqEvent[]) {
    if (!events.length) return;
    const fresh: LiqEvent[] = [];
    const inFrame = new Map<string, number>();
    for (const raw of events) {
      const src = SOURCE_BY_CODE[raw.exchange];
      if (!src || !this.enabled.has(src.id)) continue;
      // Identical rows in one frame are separate liquidations; the same row in a later frame is a repeat.
      const nth = (inFrame.get(raw.id) ?? 0) + 1;
      inFrame.set(raw.id, nth);
      const id = nth > 1 ? `${raw.id}#${nth}` : raw.id;
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      const e: LiqEvent = { ...raw, id, price: (raw.price / priceMultiplier(raw.instrument)) * this.priceUnits };
      fresh.push(e);
      const sess = this.sessions.get(src.id) ?? { longUsd: 0, shortUsd: 0, count: 0 };
      sess.count++;
      if (e.side === "LONG") sess.longUsd += e.usd;
      else sess.shortUsd += e.usd;
      this.sessions.set(src.id, sess);
      this.tape.unshift(e);
      if (this.tape.length > TAPE_MAX) this.tape.pop();
      let r = this.rollups.get(src.id);
      if (!r) this.rollups.set(src.id, (r = new LiqRollup()));
      r.add(e);
    }
    if (this.seen.size > SEEN_MAX) this.seen = new Set([...this.seen].slice(-SEEN_MAX / 2));
    if (fresh.length === 0) return;
    this.dirty = true;
    for (const fn of this.eventListeners) {
      try {
        fn(fresh);
      } catch {
        /* a listener (e.g. audio) must never break ingestion */
      }
    }
  }

  /** Takes events older than 15 minutes out of the rolling totals. Returns whether there were any. */
  private prune(): boolean {
    const cutoff = trueNow() - WINDOW_15M_MS;
    let rolled = false;
    for (const r of this.rollups.values()) if (r.prune(cutoff)) rolled = true;
    return rolled;
  }

  private build(): LiquidationSnapshot {
    const cutoff = trueNow() - WINDOW_15M_MS;
    const on = (e: LiqEvent) => {
      const src = SOURCE_BY_CODE[e.exchange];
      return !!src && this.enabled.has(src.id);
    };
    let longUsd = 0;
    let shortUsd = 0;
    let count = 0;
    let pv = 0;
    const history: LiqPoint[] = [];
    const session: LiqTotals = { longUsd: 0, shortUsd: 0, count: 0 };
    for (const id of this.enabled) {
      const r = this.rollups.get(id);
      if (r) {
        const t = r.totals(cutoff);
        longUsd += t.longUsd;
        shortUsd += t.shortUsd;
        count += t.count;
        pv += t.vwap * (t.longUsd + t.shortUsd);
        history.push(...r.points(id));
      }
      const s = this.sessions.get(id);
      if (s) {
        session.longUsd += s.longUsd;
        session.shortUsd += s.shortUsd;
        session.count += s.count;
      }
    }
    const usd = longUsd + shortUsd;
    const tape = this.tape.filter(on);
    return {
      base: this.base,
      enabled: SOURCE_IDS.filter((id) => this.enabled.has(id)),
      status: this.status,
      notes: this.notes,
      tape,
      window15m: { longUsd, shortUsd, count },
      history,
      shortLiqUsd15m: shortUsd,
      longLiqUsd15m: longUsd,
      liqVwap15m: usd > 0 ? pv / usd : 0,
      session,
    };
  }

  private flush() {
    if (!this.dirty) return;
    this.dirty = false;
    this.snap = this.build();
    for (const l of this.listeners) l();
  }
}

export { EXCHANGES };
