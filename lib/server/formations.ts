import { SCAN_CANDLES, scanFormations, type FormationsPayload } from "../formationScan.ts";
import { fetchMin15 } from "../mexc.ts";
import type { BootstrapSource, ContractKline } from "../types.ts";
import { fetchFallbackMin15, fillFromVenues } from "./scannerFallback.ts";
import { topTickers } from "./scannerPool.ts";
import { SeriesPool } from "./seriesPool.ts";

/** How long a scan waits for contracts that have no candles yet. */
const WAIT_MS = 10_000;
/** Refreshing continues after the response, inside the route's 30s maxDuration. */
const REFRESH_BUDGET_MS = 25_000;
/** Other venues trade a few basis points away from MEXC. */
const FOREIGN_TOL = 0.001;

const pool = new SeriesPool<ContractKline[]>({
  freshMs: 90_000,
  keepMs: 8 * 60_000,
  priority: 2,
  fetch: (symbol, signal) => fetchMin15(symbol, SCAN_CANDLES, signal),
});

export interface FormationsBuild {
  payload: FormationsPayload;
  /** Contracts are missing that a later scan should have. */
  partial: boolean;
  /** Refresh still running: keep the function alive for it. */
  background: Promise<unknown>;
}

/** Scans the top contracts for intact formations. Contracts MEXC hasn't answered for yet use another exchange's candles. */
export async function buildFormations(): Promise<FormationsBuild> {
  let source: BootstrapSource = "MEXC";
  let series: Array<{ symbol: string; klines: ContractKline[]; tol: number }>;
  let background: Promise<unknown> = Promise.resolve();
  let partial = true;
  const signal = AbortSignal.timeout(REFRESH_BUDGET_MS);
  const top = await topTickers().catch(() => null);
  if (top?.length) {
    const symbols = top.map((t) => t.symbol);
    const price = new Map(top.map((t) => [t.symbol, t.lastPrice]));
    const jobs: Promise<unknown>[] = [pool.refresh(symbols, signal)];
    if (pool.pending().length) {
      jobs.push(
        fillFromVenues(() => pool.missing(), (s) => price.get(s) ?? null, 15, SCAN_CANDLES, signal, (row, bars, via) =>
          pool.standIn(row.symbol, bars.map(([timestamp, open, close, amount, high, low]) => ({ timestamp, open, high, low, close, vol: 0, amount })), via),
        ),
      );
    }
    background = Promise.all(jobs).then(() => {
      if (!signal.aborted) pool.giveUp();
    });
    await pool.complete(WAIT_MS, background);
    partial = pool.pending().length > 0;
    series = symbols.flatMap((symbol) => {
      const e = pool.get(symbol);
      return e ? [{ symbol, klines: e.value, tol: e.via === "MEXC" ? 0 : FOREIGN_TOL }] : [];
    });
  } else {
    const fb = await fetchFallbackMin15(SCAN_CANDLES, signal);
    if (!fb) throw new Error("no exchange answered");
    source = fb.source;
    series = fb.symbols.map((s) => ({ ...s, tol: FOREIGN_TOL }));
  }
  if (!series.length) throw new Error("no candle series");
  const now = Date.now();
  const symbols: FormationsPayload["symbols"] = {};
  for (const { symbol, klines, tol } of series) {
    const f = scanFormations(klines, now, tol);
    if (Object.keys(f).length) symbols[symbol] = f;
  }
  return { payload: { generatedAt: now, source, scanned: series.length, symbols }, partial, background };
}
