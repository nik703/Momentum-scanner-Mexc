import { after } from "next/server";
import { parseMarketsPath, type Market } from "../coinId.ts";
import type { Build } from "./markets.ts";
import { clientKey, hasQuery, jsonError, RateLimiter, rejectQuery, tooMany } from "./http.ts";

interface Kept<T> {
  at: number;
  payload: T;
  partial: boolean;
}

/** GET handler for one choice of exchanges: one build at a time per choice, shared for a while. */
export function marketRoute<T>(build: (m: readonly Market[]) => Promise<Build<T>>, o: { memoMs: number; cache: string; label: string }) {
  const kept = new Map<string, Kept<T>>();
  const running = new Map<string, Promise<Kept<T>>>();
  const limiter = new RateLimiter(30, 1);
  const load = (key: string, markets: readonly Market[]) => {
    const hit = kept.get(key);
    if (hit && Date.now() - hit.at < (hit.partial ? 3_000 : o.memoMs)) return Promise.resolve(hit);
    let p = running.get(key);
    if (!p) {
      p = build(markets)
        .then((b) => {
          after(b.background);
          const k = { at: Date.now(), payload: b.payload, partial: b.partial };
          if (kept.size > 64) kept.clear(); // payloads only: the candles behind them are kept per coin
          kept.set(key, k);
          return k;
        })
        .finally(() => running.delete(key));
      running.set(key, p);
    }
    return p;
  };
  return async function GET(req: Request, ctx: { params: Promise<{ markets: string }> }): Promise<Response> {
    if (hasQuery(req)) return rejectQuery();
    const { markets: path } = await ctx.params;
    const markets = parseMarketsPath(path);
    if (!markets || !new URL(req.url).pathname.endsWith(`/${path}`)) return jsonError(400, "Unknown exchanges", undefined, { "Cache-Control": "public, s-maxage=300" });
    const wait = limiter.take(clientKey(req));
    if (wait > 0) return tooMany(wait);
    try {
      const k = await load(path, markets);
      return Response.json(k.payload, { headers: { "Cache-Control": k.partial ? "public, s-maxage=3" : o.cache } });
    } catch (e) {
      console.warn(`[${o.label}] ${path}: ${e instanceof Error ? e.message : String(e)}`);
      return jsonError(502, "Exchanges unavailable");
    }
  };
}
