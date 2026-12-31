import { MAX_FRAME_CHARS } from "./sanitize.ts";

export type SocketStatus = "connecting" | "open" | "reconnecting" | "error" | "closed";

export interface ReconnectingSocketOptions {
  /** URLs tried in rotation. A fallback port helps behind firewalls that block :8443. */
  urls: readonly string[];
  /** Runs on every (re)connect: subscribe here. */
  onOpen: (send: (data: string) => void) => void;
  /** `send` lets a parser answer server-initiated application pings (e.g. HTX). */
  onMessage: (data: string, send: (data: string) => boolean) => void;
  onStatus?: (s: SocketStatus) => void;
  /** Heartbeat payload sent every `ms` while open (a function for payloads that carry a timestamp). */
  heartbeat?: { ms: number; payload: string | (() => string) };
  /** "gzip": binary frames are gzip-compressed JSON (HTX) and are inflated before onMessage. */
  binary?: "gzip";
  /** Reconnect if nothing is received for this long (default 60s). */
  staleMs?: number;
}

const BACKOFF_BASE = 1_000;
const BACKOFF_MAX = 30_000;
const STALE_MS = 60_000;
/** An attempt that hasn't connected by then is given up. The browser itself can wait for minutes. */
const CONNECT_MS = 10_000;
/** Only a connection that lasted this long resets the backoff: one accepted and dropped at once must not loop every second. */
const STABLE_MS = 10_000;

/**
 * Small, dependency-free WebSocket wrapper: heartbeat, stale detection, jittered
 * exponential backoff and URL rotation. `close()` is final: it clears every timer
 * and detaches all handlers, so nothing can fire after the owner unmounts.
 */
export class ReconnectingSocket {
  private ws: WebSocket | null = null;
  private attempts = 0;
  private urlIndex = 0;
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private openedAt = 0;
  private lastMsgAt = 0;
  private closed = false;
  private status: SocketStatus = "connecting";

  private readonly opts: ReconnectingSocketOptions;

  // No parameter properties: the tests run with Node's type stripping, which rejects them.
  constructor(opts: ReconnectingSocketOptions) {
    this.opts = opts;
    this.open();
    if (typeof document === "undefined") return;
    window.addEventListener("online", this.wake);
    document.addEventListener("visibilitychange", this.wake);
  }

  /** Back online or back in view: don't sit out the backoff, or wait to notice a connection that died asleep. */
  private wake = () => {
    if (this.closed || document.hidden) return;
    if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.lastMsgAt > (this.opts.staleMs ?? STALE_MS)) this.restart();
    if (this.retryTimer) this.open();
  };

  /** Sends only while the socket is OPEN. Returns whether it was sent. */
  send = (data: string): boolean => {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
      return true;
    }
    return false;
  };

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    if (typeof document !== "undefined") {
      window.removeEventListener("online", this.wake);
      document.removeEventListener("visibilitychange", this.wake);
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close(1000, "closed by client");
      } catch {
        /* already closing */
      }
    }
    this.setStatus("closed");
  }

  private setStatus(s: SocketStatus) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private open() {
    if (this.closed) return;
    this.clearTimers();
    const url = this.opts.urls[this.urlIndex % this.opts.urls.length];
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.connectTimer = setTimeout(() => this.restart(), CONNECT_MS);
    if (this.opts.binary) ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.openedAt = this.lastMsgAt = Date.now();
      this.setStatus("open");
      this.opts.onOpen(this.send);
      const hb = this.opts.heartbeat;
      const stale = this.opts.staleMs ?? STALE_MS;
      this.hbTimer = setInterval(
        () => {
          if (Date.now() - this.lastMsgAt > stale) {
            this.restart();
            return;
          }
          if (hb) this.send(typeof hb.payload === "function" ? hb.payload() : hb.payload);
        },
        hb?.ms ?? 15_000,
      );
    };
    ws.onmessage = (ev: MessageEvent) => {
      this.lastMsgAt = Date.now();
      if (typeof ev.data === "string") {
        // Oversized frames are dropped unparsed.
        if (ev.data.length <= MAX_FRAME_CHARS) this.deliver(ws, ev.data);
        return;
      }
      // Binary frames are only accepted from gzip sources; anything else is ignored.
      if (this.opts.binary !== "gzip" || !(ev.data instanceof ArrayBuffer) || ev.data.byteLength > MAX_FRAME_CHARS) return;
      const buf = ev.data;
      // Inflate in arrival order: one chain per socket keeps frames ordered.
      this.inflateChain = this.inflateChain
        .then(() => gunzipText(buf))
        .then((text) => {
          if (text !== null) this.deliver(ws, text);
        })
        .catch(() => {});
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.scheduleRetry();
    };
  }

  private inflateChain: Promise<void> = Promise.resolve();

  private deliver(ws: WebSocket, data: string) {
    if (this.ws !== ws || this.closed) return; // late frame from a socket that was replaced
    try {
      this.opts.onMessage(data, this.send);
    } catch {
      /* a malformed frame must never escape into the event loop or stop later frames */
    }
  }

  private restart() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.scheduleRetry();
  }

  private scheduleRetry() {
    this.clearTimers();
    if (this.closed) return;
    if (this.openedAt && Date.now() - this.openedAt >= STABLE_MS) this.attempts = 0;
    this.openedAt = 0;
    this.setStatus(this.attempts >= 3 ? "error" : "reconnecting");
    this.urlIndex++;
    const exp = Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** this.attempts);
    this.attempts++;
    this.retryTimer = setTimeout(() => this.open(), exp / 2 + Math.random() * (exp / 2));
  }

  private clearTimers() {
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.hbTimer = null;
    this.retryTimer = null;
    this.connectTimer = null;
  }
}

/** gzip -> UTF-8 text with the browser's DecompressionStream; null if unsupported, corrupt or too large. */
async function gunzipText(buf: ArrayBuffer): Promise<string | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FRAME_CHARS) {
        await reader.cancel();
        return null; // decompression bomb guard
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return new TextDecoder().decode(out);
  } catch {
    return null;
  }
}
