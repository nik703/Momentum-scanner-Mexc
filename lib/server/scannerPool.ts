import { fetchKline, fetchTickers, type RawTicker } from "../mexc.ts";
import type { BootstrapPayload, BootstrapSymbol } from "../types.ts";
import { fillFromVenues } from "./scannerFallback.ts";
import { SeriesPool } from "./seriesPool.ts";

export const TOP_N = 150;
const KLINE_LIMIT = 24;
/** How long a first load waits for contracts that have no candles yet. */
const WAIT_MS = 8_000;
/** Refreshing continues after the response, inside the route's 30s maxDuration. */
const REFRESH_BUDGET_MS = 25_000;
const TICKER_MEMO_MS = 3_000;

let tickers: { at: number; list: Promise<RawTicker[]> } | null = null;
/** MEXC's ticker list, shared for 3s. */
export function recentTickers(): Promise<RawTicker[]> {
  if (!tickers || Date.now() - tickers.at > TICKER_MEMO_MS) {
    const list = fetchTickers();
    const mine = { at: Date.now(), list };
    tickers = mine;
    list.catch(() => {
      if (tickers === mine) tickers = null;
    });
  }
  return tickers.list;
}

export async function topTickers(): Promise<RawTicker[]> {
  return (await recentTickers())
    .filter((t) => t.amount24 > 0)
    .sort((a, b) => b.amount24 - a.amount24)
    .slice(0, TOP_N);
}

type Stored = Pick<BootstrapSymbol, "amount24" | "volume24" | "k">;

const pool = new SeriesPool<Stored>({
  freshMs: 40_000,
  keepMs: 180_000,
  priority: 1,
  fetch: async (symbol, signal) => {
    // The 24h figures belong to the same moment as the candles: live turnover is counted from them.
    const tk = (await recentTickers()).find((t) => t.symbol === symbol);
    if (!tk) throw new Error("no ticker");
    return { amount24: tk.amount24, volume24: tk.volume24, k: await fetchKline(symbol, KLINE_LIMIT, signal) };
  },
});

export interface ScannerBuild {
  payload: BootstrapPayload;
  /** e.g. "MEXC 118, BINANCE 32, missing 0" */
  stats: string;
  /** Refresh still running: keep the function alive for it. */
  background: Promise<unknown>;
}

/** Leaderboard candles for the top contracts. Throws when MEXC's ticker list is unavailable. */
export async function buildScanner(): Promise<ScannerBuild> {
  const top = await topTickers();
  const symbols = top.map((t) => t.symbol);
  const signal = AbortSignal.timeout(REFRESH_BUDGET_MS);
  const jobs: Promise<unknown>[] = [pool.refresh(symbols, signal)];
  if (pool.pending().length) {
    const bySymbol = new Map(top.map((t) => [t.symbol, t]));
    jobs.push(
      fillFromVenues(() => pool.missing(), (s) => bySymbol.get(s)?.lastPrice ?? null, 5, KLINE_LIMIT, signal, (row, bars, via) => {
        const tk = bySymbol.get(row.symbol)!;
        const k = tk.amount24 / row.turnover24; // that exchange's turnover -> MEXC's scale
        pool.standIn(
          row.symbol,
          { amount24: tk.amount24, volume24: tk.volume24, k: { t: bars.map((b) => b[0]), o: bars.map((b) => b[1]), c: bars.map((b) => b[2]), a: bars.map((b) => b[3] * k) } },
          via,
        );
      }),
    );
  }
  const background = Promise.all(jobs).then(() => {
    if (!signal.aborted) pool.giveUp();
  });
  await pool.complete(WAIT_MS, background);

  const out: BootstrapSymbol[] = [];
  const via = new Map<string, number>();
  const now = await topTickers().catch(() => top); // prices may be seconds newer after a wait
  const price = new Map(now.map((t) => [t.symbol, t.lastPrice]));
  for (const t of top) {
    const e = pool.get(t.symbol);
    if (!e) continue;
    via.set(e.via, (via.get(e.via) ?? 0) + 1);
    out.push({ symbol: t.symbol, lastPrice: price.get(t.symbol) ?? t.lastPrice, at: e.at, ...e.value });
  }
  const failed = top.length - out.length;
  if (out.length < Math.min(20, top.length)) throw new Error(`only ${out.length}/${top.length} candle series`);
  return {
    payload: { generatedAt: Date.now(), interval: "Min5", symbols: out, failed, pending: pool.pending().length },
    stats: [...[...via].map(([v, n]) => `${v} ${n}`), `missing ${failed}`].join(", "),
    background,
  };
}
