import { marketRoute } from "@/lib/server/marketRoute";
import { buildListings } from "@/lib/server/markets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Board candles of the coins that the chosen exchanges list and MEXC (when chosen) doesn't. */
export const GET = marketRoute(buildListings, { memoMs: 15_000, cache: "public, s-maxage=20, stale-while-revalidate=40", label: "api/listings" });
