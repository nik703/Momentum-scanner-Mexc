import { after } from "next/server";
import { MexcError } from "@/lib/mexc";
import { clientKey, hasQuery, RateLimiter, rejectQuery, tooMany } from "@/lib/server/http";
import { buildBootstrapFallback } from "@/lib/server/scannerFallback";
import { buildScanner } from "@/lib/server/scannerPool";
import { UpstreamError } from "@/lib/server/upstream";
import type { BootstrapPayload } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const CACHE_HEADER = "public, s-maxage=12, stale-while-revalidate=24, stale-if-error=120";
/** Last good payload served (marked stale) when a rebuild fails, rather than a 502. */
const STALE_OK_MS = 180_000;
const STALE_CACHE_HEADER = "public, s-maxage=5, stale-while-revalidate=10";

// Per-instance memo + in-flight de-duplication. Vercel's CDN absorbs most traffic via s-maxage;
// this collapses concurrent cache misses on a warm instance into ONE upstream burst, and the memo
// means at most one rebuild per MEMO_MS per instance whatever the request rate. Candles are kept per
// contract and refreshed at a pace MEXC accepts (lib/server/seriesPool.ts), partly after the response.
// Query strings are rejected outright (see hasQuery), so `?cb=N` can't even reach this.
let memo: { at: number; payload: BootstrapPayload } | null = null;
let stats = "";
let inflight: Promise<BootstrapPayload> | null = null;
const MEMO_MS = 10_000;
/** Contracts still without candles (after a quiet spell or a deploy): they arrive within seconds, so don't hold on to this answer. */
const PARTIAL_MEMO_MS = 2_000;
const PARTIAL_CACHE_HEADER = "public, s-maxage=2";
const isPartial = (p: BootstrapPayload) => (p.pending ?? 0) > 0;
/** Per client: 30 in a burst, then 1/s (the app itself polls once a minute). */
const limiter = new RateLimiter(30, 1);

/**
 * MEXC first. If MEXC REST fails (e.g. HTTP 403): a recent good MEXC snapshot (< 3 min) is better
 * than another venue's numbers, so it is served (stale) first; otherwise the venue fallback
 * (Binance -> Bybit -> OKX -> Gate) supplies the baseline candles. MEXC's live sub.tickers stream
 * keeps running on the client either way.
 */
async function buildWithFallback(): Promise<BootstrapPayload> {
  try {
    const b = await buildScanner();
    stats = b.stats;
    after(b.background);
    return b.payload;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (memo && (memo.payload.source ?? "MEXC") === "MEXC" && Date.now() - memo.at < STALE_OK_MS) throw err; // GET serves it stale
    const fb = await buildBootstrapFallback();
    console.warn(`[api/scanner] MEXC failed (${raw}); fallback: ${fb.attempts.join(" ")}`);
    stats = fb.attempts.join(" ");
    if (fb.payload) return fb.payload;
    throw err;
  }
}

async function getPayload(): Promise<BootstrapPayload> {
  if (memo && Date.now() - memo.at < (isPartial(memo.payload) ? PARTIAL_MEMO_MS : MEMO_MS)) return memo.payload;
  if (!inflight) {
    inflight = buildWithFallback()
      .then((payload) => {
        memo = { at: Date.now(), payload };
        return payload;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export async function GET(req: Request) {
  if (hasQuery(req)) return rejectQuery();
  const wait = limiter.take(clientKey(req));
  if (wait > 0) return tooMany(wait);
  try {
    const payload = await getPayload();
    return Response.json(payload, {
      headers: { "Cache-Control": isPartial(payload) ? PARTIAL_CACHE_HEADER : CACHE_HEADER, "X-Bootstrap-Source": payload.source ?? "MEXC", "X-Bootstrap-Stats": stats },
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    // Only our own upstream messages go to the client; anything else stays in the server log.
    const message = err instanceof MexcError || err instanceof UpstreamError ? raw : "Upstream error";
    // Logged so transient upstream failures (rate limits, timeouts) are diagnosable in Vercel logs.
    console.warn(`[api/scanner] bootstrap rebuild failed: ${raw}`);
    // A short MEXC blip should not blank the scanner: serve the last good snapshot (the client
    // reconciles it with live ticks) as long as it is recent, and mark it stale.
    if (memo && Date.now() - memo.at < STALE_OK_MS) {
      return Response.json(memo.payload, {
        headers: {
          "Cache-Control": STALE_CACHE_HEADER,
          "X-Scanner-Stale": String(Math.round((Date.now() - memo.at) / 1000)),
        },
      });
    }
    return Response.json(
      { error: "MEXC upstream unavailable", detail: message },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
