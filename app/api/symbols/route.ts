import { MexcError } from "@/lib/mexc";
import { UpstreamError } from "@/lib/server/upstream";
import { clientKey, hasQuery, jsonError, RateLimiter, rejectQuery, tooMany } from "@/lib/server/http";
import { fetchFallbackUniverse } from "@/lib/server/scannerFallback";
import { venueUniverse } from "@/lib/server/markets";
import { getUniverse } from "@/lib/server/universe";
import type { UniverseItem } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

/** Venue-sourced lookup list used while MEXC's ticker list is unavailable (60s per instance). */
let fallbackMemo: { at: number; items: UniverseItem[]; source: string } | null = null;

const limiter = new RateLimiter(30, 1);

/** Every active MEXC *_USDT perpetual and the coins only other exchanges list, used by the top bar's contract lookup. Cached per instance for 60s. */
export async function GET(req: Request) {
  if (hasQuery(req)) return rejectQuery();
  const wait = limiter.take(clientKey(req));
  if (wait > 0) return tooMany(wait);
  try {
    const [mexc, others] = await Promise.all([getUniverse(), venueUniverse().catch(() => [])]);
    const items = [...mexc, ...others].sort((a, b) => b.amount24 - a.amount24);
    return Response.json(items, {
      headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" },
    });
  } catch (err) {
    console.warn(`[api/symbols] upstream failed: ${err instanceof Error ? err.message : String(err)}`);
    // MEXC blocked: serve the lookup list from another venue rather than an empty search box.
    if (!fallbackMemo || Date.now() - fallbackMemo.at > 60_000) {
      const fb = await fetchFallbackUniverse().catch(() => null);
      if (fb) fallbackMemo = { at: Date.now(), ...fb };
    }
    if (fallbackMemo) {
      return Response.json(fallbackMemo.items, {
        headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60", "X-Universe-Source": fallbackMemo.source },
      });
    }
    const known = err instanceof MexcError || err instanceof UpstreamError;
    return jsonError(502, "MEXC upstream unavailable", known ? (err as Error).message : "Upstream error");
  }
}
