/**
 * One queue for all MEXC candle requests of a server instance. MEXC answers "code 510" (requests too
 * frequent) past about 20 requests per 2 seconds per address, so requests are spread out below that.
 *
 * Lower `priority` goes first: 0 = a coin someone just opened, 1 = leaderboards, 2 = formation scan.
 */
export class Pacer {
  private sent: number[] = [];
  private queue: Array<{ priority: number; seq: number; go: () => void }> = [];
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pausedUntil = 0;

  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** Resolves when the caller may send one request; rejects if `signal` aborts first. */
  take(priority: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const item = {
        priority,
        seq: this.seq++,
        go: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.queue = this.queue.filter((q) => q !== item);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(item);
      this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.pump();
    });
  }

  /** MEXC said "too frequent": other servers may share this address, so everyone waits a moment. */
  backOff(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
  }

  private pump() {
    if (this.timer) return;
    const now = Date.now();
    this.sent = this.sent.filter((t) => now - t < this.windowMs);
    while (this.queue.length && now >= this.pausedUntil && this.sent.length < this.max) {
      this.sent.push(now);
      this.queue.shift()!.go();
    }
    if (!this.queue.length) return;
    const slotAt = this.sent.length < this.max ? now : this.sent[0] + this.windowMs;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(5, slotAt - now, this.pausedUntil - now),
    );
  }
}

export const mexcKlinePacer = new Pacer(16, 2_200);
