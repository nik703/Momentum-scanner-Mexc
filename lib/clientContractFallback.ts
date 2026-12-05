import { fetchVenueHistory, fetchVenueKlines, type Attempt, type FetchJson, type VenueId, type VenueKlines } from "./contractHistory.ts";
import type { BiasTimeframe } from "./timeframes.ts";
import { loadGateMultiplier } from "./liqSources.ts";
import { baseAsset } from "./symbol.ts";
import type { ContractDetail } from "./types.ts";

/**
 * Browser-side history fallback for the Contract Inspection Drawer, used when /api/contract fails
 * (502/503/network). Runs the same Bybit -> Binance -> OKX -> Gate.io waterfall as the server, but
 * from the user's own connection, which venues that refuse datacenter or US IPs usually accept.
 *
 * A venue that fails at the network level (CORS-less 403/451, offline) is skipped for the rest of
 * the session, so a geo-blocked user doesn't hit it (and log a console error) on every coin.
 */
const TIMEOUT_MS = 5_000;
const blockedThisSession = new Set<VenueId>();

const browserFetchJson: FetchJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), credentials: "omit", referrerPolicy: "no-referrer" });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text.length <= 4_000_000 ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body };
};

export interface ClientFallbackResult {
  detail: ContractDetail | null;
  attempts: Attempt[];
}

/**
 * @param serverUnlisted venues the server's cascade already found definitively don't list this coin
 *   (from the 503 body). Asking them again from the browser can't change the answer.
 */
export async function fetchContractInBrowser(
  symbol: string,
  priceHint: number | null = null,
  serverUnlisted: readonly VenueId[] = [],
): Promise<ClientFallbackResult> {
  const { history, attempts } = await fetchVenueHistory(symbol, {
    fetchJson: browserFetchJson,
    priceHint,
    skip: new Set([...blockedThisSession, ...serverUnlisted]),
    // Gate's per-contract 404 has no CORS header; the cached full contract list answers "listed?" cleanly.
    gateMultiplier: (contract) => loadGateMultiplier(contract.replace(/_USDT$/, "")),
  });
  for (const a of attempts) {
    if (a.outcome === "error" && a.source !== "LIVE" && a.source !== "MEXC" && /unreachable|fetch|network|timed out|Failed/i.test(a.detail ?? "")) {
      blockedThisSession.add(a.source);
    }
  }
  if (!history) return { detail: null, attempts };
  return {
    detail: {
      symbol,
      source: history.source,
      volumeUnit: "base",
      baseCoin: baseAsset(symbol),
      contractSize: null,
      priceScale: null,
      ticker: history.ticker,
      klines: history.candles,
      trades: history.deals,
      generatedAt: Date.now(),
    },
    attempts,
  };
}

/** Test hook: forget session blocks. */
export function resetClientFallbackBlocks(): void {
  blockedThisSession.clear();
}

/** Browser-side candles for one bias timeframe (same venue waterfall and session blocks). */
export async function fetchKlinesInBrowser(
  symbol: string,
  tf: BiasTimeframe,
  priceHint: number | null = null,
  serverUnlisted: readonly VenueId[] = [],
): Promise<{ klines: VenueKlines | null; attempts: Attempt[] }> {
  const r = await fetchVenueKlines(symbol, tf, {
    fetchJson: browserFetchJson,
    priceHint,
    skip: new Set([...blockedThisSession, ...serverUnlisted]),
    gateMultiplier: (contract) => loadGateMultiplier(contract.replace(/_USDT$/, "")),
  });
  for (const a of r.attempts) {
    if (a.outcome === "error" && a.source !== "LIVE" && a.source !== "MEXC" && /unreachable|fetch|network|timed out|Failed/i.test(a.detail ?? "")) {
      blockedThisSession.add(a.source);
    }
  }
  return r;
}
