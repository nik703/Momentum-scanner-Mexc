import { computeTf, liveDeltaTurnover, missedCandle, rollCandles, type SymbolState } from "./calculator.ts";
import { insideFormation, type FormationsPayload } from "./formationScan.ts";
import { MAX_PRICE, priceNum, setDeviceClockOff } from "./sanitize.ts";
import type { SavedBoards } from "./resume.ts";
import type { BootstrapPayload, BootstrapSource, BootstrapSymbol, ScannerRow, TfMetrics, Timeframe, WsStatus } from "./types.ts";

const finiteArr = (a: unknown): a is number[] => Array.isArray(a) && a.every((x) => typeof x === "number" && Number.isFinite(x));
/** A bootstrap row is used only if every number in it is finite and the series line up. */
function validBootstrapSymbol(s: BootstrapSymbol): boolean {
  if (typeof s !== "object" || s === null || typeof s.symbol !== "string" || s.symbol.length > 30) return false;
  if (priceNum(s.lastPrice) === null || !Number.isFinite(s.amount24) || !Number.isFinite(s.volume24)) return false;
  const k = s.k;
  if (typeof k !== "object" || k === null || !finiteArr(k.t) || !finiteArr(k.o) || !finiteArr(k.c) || !finiteArr(k.a)) return false;
  return k.t.length > 0 && k.o.length === k.t.length && k.c.length === k.t.length && k.a.length === k.t.length;
}
const finiteNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export interface ScannerSnapshot {
  rows: ScannerRow[];
  status: WsStatus;
  tracked: number;
  lastTickAt: number | null;
  bootstrapAt: number | null;
  /** Venue of the baseline candles ("MEXC" unless MEXC REST was blocked). */
  baselineSource: BootstrapSource;
  /** Time of the flush that produced this snapshot (drives NEW-tag expiry). */
  flushedAt: number;
  error: string | null;
  /** The rows are from this time (an earlier visit, or before the device slept), until a sync lands; else null. */
  staleSince: number | null;
  /** When the formation scan behind `formation` ran; null before the first one. */
  formationsAt: number | null;
  /** This visit started from restored rows (stays true). */
  resumed: boolean;
  /** Contracts that joined in the last sync only because an earlier one had gaps: not new entries. */
  late: ReadonlySet<string>;
}

export interface WsTicker {
  symbol: string;
  lastPrice: number;
  amount24?: number;
  volume24?: number;
}

const FLUSH_MS = 250;
/** Without news, still publish this often: NEW badges run out by the snapshot's time. */
const IDLE_FLUSH_MS = 5_000;
/** The server's time differs from the device's by more than any cached answer's age: the device's clock is wrong. */
const CLOCK_OFF_MS = 4 * 60_000;
const NOBODY: ReadonlySet<string> = new Set();
const KEEP_MISSING_MS = 15 * 60_000;
/** A fallback venue priced further than this from MEXC lists another coin under the same ticker. */
const MAX_VENUE_GAP = 0.1;
const sameCoin = (mexc: number, venue: number) => Math.abs(mexc / venue - 1) <= MAX_VENUE_GAP;

/**
 * Framework-agnostic store. WebSocket ticks mutate per-symbol state in place
 * (O(1), no allocation churn) and mark the store dirty; a 250ms flush loop
 * rebuilds the row snapshot at most 4x/s and notifies React subscribers once.
 */
export class ScannerStore {
  private syms = new Map<string, SymbolState>();
  private prevRows = new Map<string, ScannerRow>();
  private listeners = new Set<() => void>();
  private dirty = false;
  private paused = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private snapshot: ScannerSnapshot = {
    rows: [],
    status: "CONNECTING",
    tracked: 0,
    lastTickAt: null,
    bootstrapAt: null,
    baselineSource: "MEXC",
    flushedAt: 0,
    error: null,
    staleSince: null,
    formationsAt: null,
    resumed: false,
    late: NOBODY,
  };
  private formations: FormationsPayload | null = null;
  /** "SYMBOL|tf" of formations the live price has left. */
  private left = new Set<string>();
  private saved: SavedBoards | null = null;
  /** The boards from before a stretch without prices, shown (marked old) until the next sync. */
  private away: SavedBoards | null = null;
  private late: ReadonlySet<string> = NOBODY;
  private hadGaps = false;
  private clockOff = 0;
  private askSync: (() => void) | null = null;
  private meta = {
    status: "CONNECTING" as WsStatus,
    lastTickAt: null as number | null,
    bootstrapAt: null as number | null,
    error: null as string | null,
    source: "MEXC" as BootstrapSource,
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.snapshot;

  start() {
    if (this.timer || this.paused) return;
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Single-coin focus mode: stop the 250ms flush entirely, so there are no candle rolls, row
   * rebuilds or snapshot emits, and the leaderboards never re-sort or re-render. Data that
   * arrives meanwhile is kept and published on resume(). Two things still get through: the first
   * load, so the boards are ready behind the drawer, and the connection status (see setStatus).
   */
  pause() {
    this.paused = true;
    this.stop();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.dirty = true;
    this.start();
  }

  get isPaused() {
    return this.paused;
  }

  /** `sync` is called when the boards went without prices for too long to carry on from. */
  onGap(sync: (() => void) | null) {
    this.askSync = sync;
  }

  /** Shows an earlier visit's rows, marked stale, until the first bootstrap replaces them. */
  restore(b: SavedBoards) {
    if (this.meta.bootstrapAt !== null) return;
    this.saved = b;
    this.dirty = true;
    this.flush(true);
  }

  /** The boards to save for a later visit; null while there is nothing newer than the last save. */
  exportBoards(): SavedBoards | null {
    const s = this.snapshot;
    return s.bootstrapAt === null || s.staleSince !== null || !s.rows.length ? null : { at: this.pricedAt(), rows: s.rows };
  }

  /** When the prices shown were live. */
  private pricedAt(): number {
    return Math.max(this.snapshot.lastTickAt ?? 0, this.snapshot.bootstrapAt ?? 0);
  }

  /** The time by the server's clock where the device's is far off: candles are cut by it. */
  private now(): number {
    return Date.now() - this.clockOff;
  }

  /** Hydrate (first call) or reconcile (subsequent calls) from /api/scanner. */
  applyBootstrap(p: BootstrapPayload) {
    if (this.meta.bootstrapAt && p.generatedAt <= this.meta.bootstrapAt) return; // stale CDN copy
    // A fallback-venue baseline (MEXC REST blocked): its 24h figures and candle turnover are that
    // venue's. Each symbol is re-anchored and rescaled to MEXC on its first MEXC WebSocket tick.
    const foreign = (p.source ?? "MEXC") !== "MEXC";
    const next = new Map<string, SymbolState>();
    const off = Date.now() - p.generatedAt;
    this.clockOff = Math.abs(off) > CLOCK_OFF_MS ? off : 0;
    setDeviceClockOff(this.clockOff);
    const now = this.now();
    const tickAt = (this.meta.lastTickAt ?? 0) - this.clockOff;
    for (const s of p.symbols) {
      if (!validBootstrapSymbol(s)) continue;
      const known = this.syms.get(s.symbol);
      const prev = known?.foreign ? undefined : known; // an unconfirmed venue's figures are never carried over
      // Keep the freshest price: a WS tick newer than the snapshot wins.
      const price = prev && tickAt > p.generatedAt ? prev.price : s.lastPrice;
      if (prev && s.at !== undefined && prev.at === s.at) {
        // Same server candles as last time: this state already has every tick since, so keep it.
        prev.price = price;
        next.set(s.symbol, prev);
        continue;
      }
      const otherCoin = foreign && prev !== undefined && !sameCoin(prev.price, s.lastPrice);
      if (otherCoin && p.generatedAt - (prev.at ?? 0) < KEEP_MISSING_MS && !missedCandle(prev, now)) {
        next.set(s.symbol, prev); // MEXC's own recent candles, with live prices, beat another coin's
        continue;
      }
      // 24h figures from before the server's (the boards were paused) would turn the change since into turnover.
      const last = prev && tickAt > (s.at ?? p.generatedAt) ? prev : undefined;
      const st: SymbolState = {
        symbol: s.symbol,
        at: s.at,
        price,
        amount24: last?.amount24 ?? s.amount24,
        volume24: last?.volume24 ?? s.volume24,
        t: s.k.t.slice(),
        o: s.k.o.slice(),
        c: s.k.c.slice(),
        a: s.k.a.slice(),
        anchorAmount24: s.amount24,
        anchorVolume24: s.volume24,
        liveDelta: 0,
      };
      if (foreign) {
        if (prev && !otherCoin && prev.amount24 > 0 && s.amount24 > 0) {
          // Already confirmed on MEXC: scale the venue's candle turnover to MEXC's 24h ratio and
          // anchor on MEXC's own 24h figures, so live deltas stay MEXC-only.
          const k = prev.amount24 / s.amount24;
          for (let i = 0; i < st.a.length; i++) st.a[i] *= k;
          st.anchorAmount24 = prev.amount24;
          st.anchorVolume24 = prev.volume24;
        } else {
          // Hidden once ticks flow, until its first MEXC tick confirms or drops it.
          st.price = s.lastPrice;
          st.amount24 = s.amount24;
          st.volume24 = s.volume24;
          st.foreign = true;
        }
      } else if (last) {
        st.liveDelta = liveDeltaTurnover(st, {
          amount24: last.amount24,
          volume24: last.volume24,
          lastPrice: price,
        });
      }
      rollCandles(st, now);
      next.set(s.symbol, st);
    }
    // A contract whose candles the server couldn't get this time stays, with live prices.
    if (p.failed > 0) {
      for (const [sym, prev] of this.syms) {
        if (!next.has(sym) && !prev.foreign && p.generatedAt - (prev.at ?? 0) < KEEP_MISSING_MS && !missedCandle(prev, now)) next.set(sym, prev);
      }
    }
    const first = this.meta.bootstrapAt === null;
    this.late = !first && this.hadGaps ? new Set([...next.keys()].filter((s) => !this.syms.has(s))) : NOBODY;
    this.hadGaps = p.failed > 0;
    this.away = null;
    this.syms = next;
    this.meta.bootstrapAt = p.generatedAt;
    this.meta.source = p.source ?? "MEXC";
    this.meta.error = null;
    this.dirty = true;
    this.flush(first); // the first load shows behind an open drawer too; later ones wait for resume()
  }

  /** Latest /api/formations scan. Live prices are checked against it on every flush. */
  applyFormations(p: FormationsPayload) {
    if (this.formations && p.generatedAt <= this.formations.generatedAt) return;
    this.formations = p;
    this.left.clear();
    this.dirty = true;
  }

  /** Forgets a scan too old to filter by, so the boards say they are waiting for the next one. */
  clearFormations() {
    if (!this.formations) return;
    this.formations = null;
    this.left.clear();
    this.dirty = true;
  }

  private tfMetrics(st: SymbolState, tf: Timeframe, now: number): TfMetrics {
    const m = computeTf(st, tf);
    const f = this.formations?.symbols[st.symbol]?.[tf];
    if (!f) return m;
    const key = `${st.symbol}|${tf}`;
    if (insideFormation(f, tf, st.price, now, !this.left.has(key))) {
      this.left.delete(key);
      return { ...m, formation: f.p };
    }
    this.left.add(key);
    return { ...m, formationLeft: true };
  }

  applyTickers(ticks: WsTicker[]) {
    let touched = false;
    for (const tk of ticks) {
      if (typeof tk !== "object" || tk === null || typeof tk.symbol !== "string") continue;
      const st = this.syms.get(tk.symbol);
      // 1e999 in JSON parses to Infinity; strings, NaN and absurd values are dropped too.
      if (!st || !(typeof tk.lastPrice === "number" && Number.isFinite(tk.lastPrice) && tk.lastPrice > 0 && tk.lastPrice <= MAX_PRICE)) continue;
      const clean: WsTicker = {
        symbol: tk.symbol,
        lastPrice: tk.lastPrice,
        amount24: finiteNonNeg(tk.amount24) ? tk.amount24 : undefined,
        volume24: finiteNonNeg(tk.volume24) ? tk.volume24 : undefined,
      };
      if (st.foreign && !sameCoin(clean.lastPrice, st.price)) {
        // The venue's candles are another coin's. A later sync may add the symbol again; a venue's
        // copy stays hidden until it gets through this same check.
        this.syms.delete(tk.symbol);
        touched = true;
        continue;
      }
      if (st.foreign) {
        // First MEXC tick for a fallback-venue symbol: it is listed on MEXC. Rescale the venue's
        // candle turnover by MEXC/venue 24h turnover and anchor on MEXC's figures.
        const k = clean.amount24 !== undefined && clean.amount24 > 0 && st.amount24 > 0 ? clean.amount24 / st.amount24 : 1;
        for (let i = 0; i < st.a.length; i++) st.a[i] *= k;
        st.price = clean.lastPrice;
        if (clean.amount24 !== undefined) st.amount24 = st.anchorAmount24 = clean.amount24;
        if (clean.volume24 !== undefined) st.volume24 = st.anchorVolume24 = clean.volume24;
        st.liveDelta = 0;
        st.foreign = false;
        touched = true;
        continue;
      }
      st.price = clean.lastPrice;
      st.liveDelta = liveDeltaTurnover(st, clean);
      if (clean.amount24 !== undefined) st.amount24 = clean.amount24;
      if (clean.volume24 !== undefined) st.volume24 = clean.volume24;
      touched = true;
    }
    if (touched) {
      this.meta.lastTickAt = Date.now();
      this.dirty = true;
    }
  }

  setStatus(status: WsStatus) {
    if (this.meta.status === status) return;
    this.meta.status = status;
    this.dirty = true;
    if (!this.paused) return;
    // Focus mode has no flushes: swap in the status alone, keeping the frozen boards' rows array.
    this.snapshot = { ...this.snapshot, status };
    for (const l of this.listeners) l();
  }

  setError(error: string | null) {
    this.meta.error = error;
    this.dirty = true;
    this.flush();
  }

  get hasData() {
    return this.syms.size > 0;
  }

  private flush(force = false) {
    if (this.paused && !force) return;
    const now = this.now();
    if (!this.away && this.meta.bootstrapAt !== null && [...this.syms.values()].some((st) => missedCandle(st, now))) {
      this.away = { at: this.pricedAt(), rows: this.snapshot.rows };
      this.dirty = true;
      this.askSync?.();
    }
    if (!this.away) {
      for (const st of this.syms.values()) if (rollCandles(st, now)) this.dirty = true;
    }
    if (!this.dirty && Date.now() - this.snapshot.flushedAt < IDLE_FLUSH_MS) return;
    this.dirty = false;

    const rows: ScannerRow[] = [];
    const nextPrev = new Map<string, ScannerRow>();
    // With a fallback-venue baseline, show only symbols MEXC has confirmed with a live tick, once
    // ticks are flowing (before the first tick, show the venue's list rather than a blank board).
    const hideForeign = this.meta.lastTickAt !== null;
    for (const st of this.syms.values()) {
      if (st.foreign && hideForeign) continue;
      const prev = this.prevRows.get(st.symbol);
      let tickDir: ScannerRow["tickDir"] = prev?.tickDir ?? 0;
      let tickSeq = prev?.tickSeq ?? 0;
      if (prev && prev.price !== st.price) {
        tickDir = st.price > prev.price ? 1 : -1;
        tickSeq++;
      }
      const row: ScannerRow = {
        symbol: st.symbol,
        price: st.price,
        amount24: st.amount24,
        volume24: st.foreign ? undefined : st.volume24,
        tickDir,
        tickSeq,
        tf: {
          "15M": this.tfMetrics(st, "15M", now),
          "30M": this.tfMetrics(st, "30M", now),
          "1H": this.tfMetrics(st, "1H", now),
        },
      };
      rows.push(row);
      nextPrev.set(st.symbol, row);
    }
    this.prevRows = nextPrev;
    const stale = this.meta.bootstrapAt === null ? this.saved : this.away;
    this.snapshot = {
      rows: stale?.rows ?? rows,
      status: this.meta.status,
      tracked: stale?.rows.length ?? rows.length,
      lastTickAt: this.meta.lastTickAt,
      bootstrapAt: this.meta.bootstrapAt ?? stale?.at ?? null,
      baselineSource: this.meta.source,
      flushedAt: Date.now(),
      error: this.meta.error,
      staleSince: stale?.at ?? null,
      formationsAt: this.formations?.generatedAt ?? null,
      resumed: this.saved !== null,
      late: this.late,
    };
    for (const l of this.listeners) l();
  }
}
