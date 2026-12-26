import { SCAN_CANDLES, scanFormations, type FormationsPayload } from "../formationScan.ts";
import { fetchMin15, mapLimit } from "../mexc.ts";
import type { BootstrapSource, ContractKline } from "../types.ts";
import { fetchFallbackMin15 } from "./scannerFallback.ts";
import { getUniverse } from "./universe.ts";
import { UpstreamError } from "./upstream.ts";

const TOP_N = 150;
/** Gentler than the scanner's 15: this runs every few minutes and nobody waits on it but the filter. */
const CONCURRENCY = 6;
const MEXC_BUDGET_MS = 16_000;
/** Everything, inside the route's 30s maxDuration. */
const TOTAL_BUDGET_MS = 27_000;
/** Refusals (403 / 429) after which the rest of the MEXC requests are cancelled. */
const MAX_REFUSALS = 3;
/** Other venues trade a few basis points away from MEXC. */
const FOREIGN_TOL = 0.001;

type Series = Array<{ symbol: string; klines: ContractKline[] }>;

async function fromMexc(deadline: AbortSignal): Promise<Series> {
  const top = (await getUniverse())
    .filter((x) => x.amount24 > 0)
    .sort((a, b) => b.amount24 - a.amount24)
    .slice(0, TOP_N);
  const stop = new AbortController();
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(MEXC_BUDGET_MS), stop.signal]);
  let refusals = 0;
  const res = await mapLimit(top, CONCURRENCY, async (x) => {
    signal.throwIfAborted();
    try {
      return { symbol: x.symbol, klines: await fetchMin15(x.symbol, SCAN_CANDLES, signal) };
    } catch (e) {
      if (e instanceof UpstreamError && (e.httpStatus === 403 || e.httpStatus === 429) && ++refusals >= MAX_REFUSALS) stop.abort();
      throw e;
    }
  });
  const ok = res.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!top.length || ok.length < top.length * 0.6) throw new Error(`MEXC: only ${ok.length}/${top.length} kline series`);
  return ok;
}

/** Scans the top contracts for intact formations: MEXC candles, or another venue's if MEXC refuses. */
export async function buildFormations(): Promise<FormationsPayload> {
  const deadline = AbortSignal.timeout(TOTAL_BUDGET_MS);
  let source: BootstrapSource = "MEXC";
  let series: Series;
  try {
    series = await fromMexc(deadline);
  } catch (e) {
    console.warn(`[api/formations] MEXC failed: ${e instanceof Error ? e.message : String(e)}`);
    const fb = await fetchFallbackMin15(SCAN_CANDLES, deadline);
    if (!fb) throw e;
    source = fb.source;
    series = fb.symbols;
  }
  const now = Date.now();
  const symbols: FormationsPayload["symbols"] = {};
  for (const { symbol, klines } of series) {
    const f = scanFormations(klines, now, source === "MEXC" ? 0 : FOREIGN_TOL);
    if (Object.keys(f).length) symbols[symbol] = f;
  }
  return { generatedAt: now, source, scanned: series.length, symbols };
}
