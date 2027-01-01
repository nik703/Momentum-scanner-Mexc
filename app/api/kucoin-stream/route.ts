import { clientKey, hasQuery, jsonError, RateLimiter, rejectQuery, tooMany } from "@/lib/server/http";
import { fetchJsonStatus } from "@/lib/server/upstream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limiter = new RateLimiter(10, 0.2);

/** KuCoin's live prices need a public token that browsers can't fetch themselves. It belongs to no account. */
export async function GET(req: Request) {
  if (hasQuery(req)) return rejectQuery();
  const wait = limiter.take(clientKey(req));
  if (wait > 0) return tooMany(wait);
  try {
    const r = await fetchJsonStatus("https://api-futures.kucoin.com/api/v1/bullet-public", { label: "KuCoin", body: "" });
    const token = (r.body as { data?: { token?: unknown } } | null)?.data?.token;
    if (typeof token !== "string" || !/^[\w=.-]{20,1000}$/.test(token)) throw new Error(`HTTP ${r.status}`);
    return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.warn(`[api/kucoin-stream] ${e instanceof Error ? e.message : String(e)}`);
    return jsonError(502, "KuCoin unavailable");
  }
}
