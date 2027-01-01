import { marketRoute } from "@/lib/server/marketRoute";
import { buildListingFormations } from "@/lib/server/markets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Chart formations of the coins in /api/listings. */
export const GET = marketRoute(buildListingFormations, { memoMs: 120_000, cache: "public, s-maxage=60, stale-while-revalidate=180", label: "api/listing-formations" });
