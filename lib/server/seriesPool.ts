import { isRateLimited, MexcError } from "../mexc.ts";
import type { BootstrapSource } from "../types.ts";
import { mexcKlinePacer, type Pacer } from "./pacer.ts";
import { UpstreamError } from "./upstream.ts";

export interface PoolEntry<T> {
  value: T;
  /** When it was fetched. */
  at: number;
  via: BootstrapSource;
}

interface PoolOptions<T> {
  /** One paced MEXC request. */
  fetch: (symbol: string, signal: AbortSignal) => Promise<T>;
  /** Entries younger than this aren't requested again. */
  freshMs: number;
  /** Entries older than this count as missing. */
  keepMs: number;
  priority: number;
  pacer?: Pacer;
}

const WORKERS = 6;
const MAX_TRIES = 3;
/** Refusals (HTTP 403 / 451) that mean this server is blocked, not just too fast. */
const MAX_BLOCKED = 5;

/**
 * Last good candles per contract. MEXC requests are paced, so a full refresh takes ~20s: callers get
 * what is stored at once, and the refresh carries on in the background. Contracts without anything
 * go first, then stand-ins from other exchanges, then the oldest.
 */
export class SeriesPool<T> {
  private entries = new Map<string, PoolEntry<T>>();
  private givenUp = new Set<string>();
  private running: Promise<void> | null = null;
  private wanted: readonly string[] = [];
  private waiters = new Set<() => void>();
  private readonly o: PoolOptions<T>;

  constructor(o: PoolOptions<T>) {
    this.o = o;
  }

  get(symbol: string): PoolEntry<T> | null {
    const e = this.entries.get(symbol);
    return e && Date.now() - e.at < this.o.keepMs ? e : null;
  }

  missing(symbols: readonly string[] = this.wanted): string[] {
    return symbols.filter((s) => !this.get(s));
  }

  /** Wanted contracts whose candles may still arrive: missing, and not given up. */
  pending(): string[] {
    return this.missing().filter((s) => !this.givenUp.has(s));
  }

  /** Everything was tried: whatever is still missing (a contract without trades) isn't waited for again. */
  giveUp() {
    for (const s of this.missing()) this.givenUp.add(s);
  }

  /** Stores another exchange's candles, unless MEXC's own are there. */
  standIn(symbol: string, value: T, via: BootstrapSource) {
    if (this.get(symbol)?.via !== "MEXC") this.put(symbol, { value, at: Date.now(), via });
  }

  private put(symbol: string, e: PoolEntry<T>) {
    this.entries.set(symbol, e);
    this.givenUp.delete(symbol);
    for (const w of this.waiters) w();
  }

  /** Refreshes `symbols` from MEXC. Calls while one is running share it. Never rejects. */
  refresh(symbols: readonly string[], signal: AbortSignal): Promise<void> {
    this.wanted = symbols;
    this.running ??= this.run(signal).finally(() => {
      this.running = null;
      const keep = new Set(this.wanted);
      for (const [s, e] of this.entries) if (!keep.has(s) && Date.now() - e.at >= this.o.keepMs) this.entries.delete(s);
      for (const s of this.givenUp) if (!keep.has(s)) this.givenUp.delete(s);
    });
    return this.running;
  }

  /** Waits until no wanted contract is pending, `until` settles, or `ms` pass. Halfway, 90% is enough. */
  complete(ms: number, until: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        clearTimeout(half);
        this.waiters.delete(check);
        resolve();
      };
      const check = () => {
        if (this.pending().length <= allowed) done();
      };
      let allowed = 0;
      const half = setTimeout(() => {
        allowed = this.wanted.length * 0.1;
        check();
      }, ms / 2);
      const timer = setTimeout(done, ms);
      this.waiters.add(check);
      void until.finally(done);
      check();
    });
  }

  private async run(signal: AbortSignal): Promise<void> {
    const pacer = this.o.pacer ?? mexcKlinePacer;
    const tries = new Map<string, number>();
    const busy = new Set<string>();
    let blocked = 0;
    const age = (s: string) => {
      const e = this.get(s);
      return !e ? -1 : e.via !== "MEXC" ? 0 : e.at;
    };
    const next = () => {
      let best: string | null = null;
      const now = Date.now();
      for (const s of this.wanted) {
        if (busy.has(s) || (tries.get(s) ?? 0) >= MAX_TRIES || now - age(s) < this.o.freshMs) continue;
        if (best === null || (tries.get(s) ?? 0) < (tries.get(best) ?? 0) || (tries.get(s) === tries.get(best) && age(s) < age(best))) best = s;
      }
      return best;
    };
    const worker = async () => {
      while (!signal.aborted && blocked < MAX_BLOCKED && next()) {
        try {
          await pacer.take(this.o.priority, signal);
        } catch {
          return;
        }
        const s = next(); // chosen after the wait: another worker or a stand-in may have filled it
        if (!s) return;
        busy.add(s);
        tries.set(s, (tries.get(s) ?? 0) + 1);
        try {
          this.put(s, { value: await this.o.fetch(s, signal), at: Date.now(), via: "MEXC" });
        } catch (e) {
          if (isRateLimited(e)) {
            pacer.backOff(1_000);
            tries.set(s, tries.get(s)! - 1); // refused, not failed: it keeps its place in the queue
          } else if (e instanceof UpstreamError && (e.httpStatus === 403 || e.httpStatus === 451)) blocked++;
          else if (e instanceof MexcError && e.notFound) tries.set(s, MAX_TRIES);
        } finally {
          busy.delete(s);
        }
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
  }
}
