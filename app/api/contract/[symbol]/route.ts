import { coinVenue, parseCoinId } from "@/lib/coinId";
import { MexcError } from "@/lib/mexc";
import { venueCoins, venueDetail, venueKlines } from "@/lib/server/markets";
import type { ContractDetail, ContractKline } from "@/lib/types";
import {
  fetchContractWithFallback,
  fetchKlinesWithFallback,
  summarizeAttempts,
  type ContractWithFallback,
  type KlinesWithFallback,
} from "@/lib/server/contractFallback";
import { clientKey, jsonError, RateLimiter, rejectQuery, tooMany } from "@/lib/server/http";
import { contractListing } from "@/lib/server/universe";
import { isContractSymbol } from "@/lib/symbol";
import { isShortTimeframe, parseTimeframeQuery, type BiasTimeframe } from "@/lib/timeframes";

// The region is set in vercel.json (fra1, Frankfurt) rather than the US default: Binance Futures and
// Bybit refuse US IPs (HTTP 451 / CloudFront 403).

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const CACHE_OK = "public, s-maxage=5, stale-while-revalidate=10";
// Negative answers are cached briefly too, so a typo can't hammer MEXC.
const CACHE_404 = "public, s-maxage=30, stale-while-revalidate=60";
const CACHE_400 = "public, s-maxage=300";

/** Concurrent / repeated requests for one symbol share one upstream fetch for this long. */
const DETAIL_MEMO_MS = 2_000;
const DETAIL_MEMO_MAX = 256;
const detailMemo = new Map<string, { at: number; p: Promise<ContractWithFallback> }>();

/** Per client: opening a coin makes up to 10 requests, so 12 coins in a burst, then one every 2s. Only CDN misses count. */
const limiter = new RateLimiter(120, 5);

function getDetail(symbol: string): Promise<ContractWithFallback> {
  const now = Date.now();
  const hit = detailMemo.get(symbol);
  if (hit && now - hit.at < DETAIL_MEMO_MS) return hit.p;
  if (detailMemo.size >= DETAIL_MEMO_MAX) {
    for (const [k, v] of detailMemo) if (now - v.at >= DETAIL_MEMO_MS) detailMemo.delete(k);
    if (detailMemo.size >= DETAIL_MEMO_MAX) detailMemo.delete(detailMemo.keys().next().value!);
  }
  const p = fetchContractWithFallback(symbol);
  detailMemo.set(symbol, { at: now, p });
  p.catch(() => detailMemo.delete(symbol)); // failures are not memoized
  return p;
}

/** Per (symbol, tf): short timeframes 2s, 30m and up 10s (their candles barely move). */
const KLINE_MEMO_MAX = 512;
const klineMemo = new Map<string, { at: number; ttl: number; p: Promise<KlinesWithFallback> }>();

function getKlines(symbol: string, tf: BiasTimeframe): Promise<KlinesWithFallback> {
  const now = Date.now();
  const key = `${symbol}|${tf}`;
  const hit = klineMemo.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.p;
  if (klineMemo.size >= KLINE_MEMO_MAX) {
    for (const [k, v] of klineMemo) if (now - v.at >= v.ttl) klineMemo.delete(k);
    if (klineMemo.size >= KLINE_MEMO_MAX) klineMemo.delete(klineMemo.keys().next().value!);
  }
  const p = fetchKlinesWithFallback(symbol, tf);
  klineMemo.set(key, { at: now, ttl: isShortTimeframe(tf) ? 2_000 : 10_000, p });
  p.catch(() => klineMemo.delete(key));
  return p;
}

const CACHE_TF_SHORT = "public, s-maxage=5, stale-while-revalidate=10";
const CACHE_TF_LONG = "public, s-maxage=30, stale-while-revalidate=60";

/**
 * Contract detail for the Inspection Drawer.
 * Security: `symbol` must already be canonical (/^[A-Z0-9]{1,20}_USDT$/). Lowercase, aliases,
 * percent-encoded or traversal forms get a 400 before any outbound request. Valid-looking symbols
 * that MEXC doesn't list get a 404 from a cached allowlist, so random-symbol enumeration and
 * `?cb=` cache-busting can't be turned into upstream traffic.
 *
 * Availability: MEXC REST first (3.5s per attempt, one retry, plus any wait for a pacer slot); if it
 * fails (e.g. HTTP 403 from a datacenter IP), the same history from Bybit -> Binance -> OKX -> Gate.io, tagged with `source`. If no venue has
 * it, 503 { live: true }: the browser then tries the venues itself and finally runs the drawer off
 * the live MEXC WebSocket alone.
 */
export async function GET(req: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const tf = parseTimeframeQuery(req.url);
  if (tf === null) return rejectQuery("Only ?tf=1m|3m|5m|15m|30m|1h|4h|12h|1d|1w is accepted");
  const { symbol } = await ctx.params;
  // No decodeURIComponent: the router decodes once; a second decode would accept %255F-style smuggling.
  // The raw path must match too: SOL%5FUSDT would get a CDN entry of its own.
  const venue = coinVenue(symbol);
  if (!(venue || isContractSymbol(symbol)) || !new URL(req.url).pathname.endsWith(`/${symbol}`)) {
    return jsonError(400, "Invalid symbol", "Use an uppercase USDT-M symbol like SOL_USDT", { "Cache-Control": CACHE_400 });
  }

  const wait = limiter.take(clientKey(req));
  if (wait > 0) return tooMany(wait);

  if (venue) return venueResponse(symbol, tf);

  if ((await contractListing(symbol)) === "unlisted") {
    return jsonError(404, "Contract not found", `${symbol} is not an active MEXC contract`, { "Cache-Control": CACHE_404 });
  }

  if (tf !== "1m") return klinesResponse(symbol, tf);

  try {
    const r = await getDetail(symbol);
    if (r.detail) {
      if (r.source !== "MEXC") console.warn(`[api/contract] ${symbol}: served from ${r.source} (${summarizeAttempts(r.attempts)})`);
      return Response.json(r.detail, { headers: { "Cache-Control": CACHE_OK, "X-History-Source": r.source } });
    }
    console.warn(`[api/contract] ${symbol}: no REST history anywhere (${summarizeAttempts(r.attempts)})`);
    return Response.json(
      // `attempts` lets the browser skip venues the server already found don't list this coin.
      { error: "History unavailable", detail: summarizeAttempts(r.attempts), live: true, attempts: r.attempts.map(({ source, outcome }) => ({ source, outcome })) },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    if (err instanceof MexcError && err.notFound) {
      return jsonError(404, "Contract not found", `${symbol} is not an active MEXC contract`, { "Cache-Control": CACHE_404 });
    }
    console.warn(`[api/contract] ${symbol}: cascade failed: ${err instanceof Error ? err.message : String(err)}`);
    return jsonError(502, "Upstream unavailable", "Upstream error");
  }
}

const venueMemo = new Map<string, { at: number; ttl: number; p: Promise<ContractDetail | ContractKline[] | null> }>();

/** A coin of another exchange ("XMR_USDT.OKX"): that exchange's own history, with no stand-ins. */
async function venueResponse(id: string, tf: BiasTimeframe): Promise<Response> {
  const { base, market } = parseCoinId(id)!;
  if (market === "MEXC") return jsonError(400, "Invalid symbol");
  try {
    if (!(await venueCoins(market)).has(base)) return jsonError(404, "Contract not found", `${base} is not listed there`, { "Cache-Control": CACHE_404 });
    const now = Date.now();
    const key = `${id}|${tf}`;
    let hit = venueMemo.get(key);
    if (!hit || now - hit.at >= hit.ttl) {
      for (const [k, v] of venueMemo) if (now - v.at >= v.ttl) venueMemo.delete(k);
      hit = { at: now, ttl: isShortTimeframe(tf) ? DETAIL_MEMO_MS : 10_000, p: tf === "1m" ? venueDetail(id) : venueKlines(market, base, tf) };
      venueMemo.set(key, hit);
      hit.p.catch(() => venueMemo.delete(key));
    }
    const r = await hit.p;
    if (!r || (Array.isArray(r) && !r.length)) return jsonError(502, "Upstream unavailable", "No candles");
    const body = Array.isArray(r) ? { symbol: id, tf, source: market, volumeUnit: "contracts", klines: r, generatedAt: Date.now() } : r;
    return Response.json(body, { headers: { "Cache-Control": tf === "1m" ? CACHE_OK : isShortTimeframe(tf) ? CACHE_TF_SHORT : CACHE_TF_LONG } });
  } catch (err) {
    console.warn(`[api/contract] ${id} ${tf}: ${err instanceof Error ? err.message : String(err)}`);
    return jsonError(502, "Upstream unavailable", "Upstream error");
  }
}

/** `?tf=` (other than 1m): { symbol, tf, source, volumeUnit, klines } for the bias / formation timeframe. */
async function klinesResponse(symbol: string, tf: BiasTimeframe): Promise<Response> {
  try {
    const r = await getKlines(symbol, tf);
    if (r.klines.length) {
      return Response.json(
        { symbol, tf, source: r.source, volumeUnit: r.volumeUnit, klines: r.klines, generatedAt: Date.now() },
        { headers: { "Cache-Control": isShortTimeframe(tf) ? CACHE_TF_SHORT : CACHE_TF_LONG, "X-History-Source": r.source } },
      );
    }
    console.warn(`[api/contract] ${symbol} ${tf}: no klines anywhere (${summarizeAttempts(r.attempts)})`);
    return Response.json(
      { error: "History unavailable", detail: summarizeAttempts(r.attempts), live: true, attempts: r.attempts.map(({ source, outcome }) => ({ source, outcome })) },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    if (err instanceof MexcError && err.notFound) {
      return jsonError(404, "Contract not found", `${symbol} is not an active MEXC contract`, { "Cache-Control": CACHE_404 });
    }
    return jsonError(502, "Upstream unavailable", "Upstream error");
  }
}
