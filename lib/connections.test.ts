import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { ReconnectingSocket } from "./reconnectingSocket.ts";
import { parseDealPush, reanchor } from "./candles.ts";
import { setDeviceClockOff } from "./sanitize.ts";
import { clearTfCache, getTf, loadTf } from "./tfCandles.ts";

/** Connection attempts made in `ms` against a server that never answers, or accepts and hangs up. */
function attempts(mode: "hang" | "flap", ms: number): number {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 0, 1) });
  const real = globalThis.WebSocket;
  let made = 0;
  class Fake {
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() {
      made++;
      if (mode === "hang") return;
      setTimeout(() => {
        this.onopen?.();
        this.onclose?.();
      }, 50);
    }
    send() {}
    close() {}
  }
  globalThis.WebSocket = Fake as unknown as typeof WebSocket;
  const s = new ReconnectingSocket({ urls: ["wss://x"], onOpen: () => {}, onMessage: () => {} });
  try {
    for (let t = 0; t < ms; t += 100) mock.timers.tick(100);
    return made;
  } finally {
    s.close();
    globalThis.WebSocket = real;
    mock.timers.reset();
  }
}

test("a connection attempt that hangs is given up and tried again", () => {
  assert.ok(attempts("hang", 60_000) >= 4);
});

test("a socket that is accepted and dropped at once backs off", () => {
  assert.ok(attempts("flap", 120_000) <= 12);
});

test("live prices still count on a device whose clock is far behind", () => {
  const ahead = [{ p: 1, v: 1, T: 1, O: 3, t: Date.now() + 10 * 60_000 }];
  assert.equal(parseDealPush(ahead).length, 0);
  setDeviceClockOff(-10 * 60_000);
  try {
    assert.equal(parseDealPush(ahead).length, 1);
  } finally {
    setDeviceClockOff(0);
  }
});

test("a candle opened at an old price leaves no false wick after a refresh", async () => {
  assert.deepEqual(reanchor({ t: 0, o: 60, h: 66, l: 60, c: 66, v: 1, a: 1 }, 65), { t: 0, o: 65, h: 66, l: 65, c: 66, v: 1, a: 1 });
  const real = globalThis.fetch;
  const t = Math.floor(Date.now() / 900_000) * 900_000;
  const answer = (timestamp: number, p: number) => ({ timestamp, open: p, high: p + 1, low: p - 1, close: p, vol: 1, amount: 1 });
  let klines = [answer(t - 900_000, 60)];
  globalThis.fetch = (async () => Response.json({ source: "MEXC", volumeUnit: "contracts", klines })) as typeof fetch;
  try {
    clearTfCache();
    await loadTf("A_USDT", "15m");
    // Back after a while: the live feed opens the new candle at the last price it knew.
    getTf("A_USDT", "15m")!.candles.push({ t, o: 60, h: 66, l: 60, c: 66, v: 0, a: 0 });
    klines = [answer(t - 900_000, 60), answer(t, 65)];
    const s = await loadTf("A_USDT", "15m", { force: true });
    assert.deepEqual([s.candles[1].o, s.candles[1].h, s.candles[1].l, s.candles[1].c], [65, 66, 64, 66]);
  } finally {
    globalThis.fetch = real;
    clearTfCache();
  }
});
