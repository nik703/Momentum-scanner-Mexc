import { trueNow } from "./sanitize.ts";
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
 * A venue that fails at the network level (CORS-less 403/451, timeout) is skipped for a few minutes,
 * so a geo-blocked user doesn't hit it (and log a console error) on every coin, while one lost to a
 * brief outage comes back by itself. Failures while the device is offline don't count against it.
 */
const TIMEOUT_MS = 5_000;
const UNREACHABLE_COOLDOWN_MS = 5 * 60_000;
/** Venue -> when it may be tried again. */
const skipUntil = new Map<VenueId, number>();

function venuesToSkip(serverUnlisted: readonly VenueId[]): Set<VenueId> {
  const now = Date.now();
  return new Set([...[...skipUntil].filter(([, until]) => now < until).map(([v]) => v), ...serverUnlisted]);
}

function noteUnreachable(attempts: readonly Attempt[]): void {
  for (const a of attempts) {
    if (a.outcome === "error" && a.source !== "LIVE" && a.source !== "MEXC" && /unreachable|fetch|network|timed out|Failed/i.test(a.detail ?? "")) {
      skipUntil.set(a.source as VenueId, Date.now() + UNREACHABLE_COOLDOWN_MS);
    }
  }
}

/** Relabels a failure that happened while offline (checked right then), so noteUnreachable ignores it. */
async function blameDevice<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (typeof navigator !== "undefined" && navigator.onLine === false) throw new Error("device offline");
    throw e;
  }
}

const fetchJson: FetchJson = async (url) => {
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
const browserFetchJson: FetchJson = (url) => blameDevice(fetchJson(url));

/** Gate's per-contract 404 has no CORS header; the cached full contract list answers "listed?" cleanly. */
const browserGateMultiplier = (contract: string) => blameDevice(loadGateMultiplier(contract.replace(/_USDT$/, "")));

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
    skip: venuesToSkip(serverUnlisted),
    gateMultiplier: browserGateMultiplier,
  });
  noteUnreachable(attempts);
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
      generatedAt: trueNow(),
    },
    attempts,
  };
}

/** Test hook: forget cooldowns. */
export function resetClientFallbackBlocks(): void {
  skipUntil.clear();
}

/** Browser-side candles for one bias timeframe (same venue waterfall and cooldowns). */
export async function fetchKlinesInBrowser(
  symbol: string,
  tf: BiasTimeframe,
  priceHint: number | null = null,
  serverUnlisted: readonly VenueId[] = [],
): Promise<{ klines: VenueKlines | null; attempts: Attempt[] }> {
  const r = await fetchVenueKlines(symbol, tf, {
    fetchJson: browserFetchJson,
    priceHint,
    skip: venuesToSkip(serverUnlisted),
    gateMultiplier: browserGateMultiplier,
  });
  noteUnreachable(r.attempts);
  return r;
}
