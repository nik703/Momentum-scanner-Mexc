import { after } from "next/server";
import type { FormationsPayload } from "@/lib/formationScan";
import { buildFormations } from "@/lib/server/formations";
import { clientKey, hasQuery, jsonError, RateLimiter, rejectQuery, tooMany } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** A scan is shared for minutes. Browsers track breakouts live in between. */
const MEMO_MS = 120_000;
const STALE_OK_MS = 15 * 60_000;
/** After a failed scan, wait before asking the exchanges again. */
const FAIL_COOLDOWN_MS = 30_000;
/** A scan that lacks contracts (just after a cold start) or used another exchange is repeated sooner. */
const PARTIAL_MEMO_MS = 20_000;
let memo: FormationsPayload | null = null;
let partial = false;
let inflight: Promise<FormationsPayload> | null = null;
let failedAt = 0;
const limiter = new RateLimiter(30, 1);

function getPayload(): Promise<FormationsPayload> {
  if (memo && Date.now() - memo.generatedAt < (partial ? PARTIAL_MEMO_MS : MEMO_MS)) return Promise.resolve(memo);
  if (!inflight && Date.now() - failedAt < FAIL_COOLDOWN_MS) return Promise.reject(new Error("cooling down after a failed scan"));
  inflight ??= buildFormations()
    .then((b) => {
      after(b.background);
      partial = b.partial;
      return (memo = b.payload);
    })
    .catch((e: unknown) => {
      failedAt = Date.now();
      throw e;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Contracts among the top 150 with an intact chart formation on 15M, 30M or 1H, and its rails. */
export async function GET(req: Request) {
  if (hasQuery(req)) return rejectQuery();
  const wait = limiter.take(clientKey(req));
  if (wait > 0) return tooMany(wait);
  try {
    const p = await getPayload();
    const cache = partial ? "public, s-maxage=15" : "public, s-maxage=60, stale-while-revalidate=180";
    return Response.json(p, { headers: { "Cache-Control": cache } });
  } catch (e) {
    console.warn(`[api/formations] ${e instanceof Error ? e.message : String(e)}`);
    if (memo && Date.now() - memo.generatedAt < STALE_OK_MS) {
      return Response.json(memo, { headers: { "Cache-Control": "public, s-maxage=30" } });
    }
    return jsonError(502, "Formation scan unavailable");
  }
}
