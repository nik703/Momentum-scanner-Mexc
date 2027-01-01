import { coinName } from "./coinId.ts";

/** Leading size multipliers that exchanges put on low-priced assets (1000PEPE, 10000SATS, 1000000MOG...). */
const MULTIPLIER = /^(?:1000000|100000|10000|1000)(?=[A-Z])/;
const SYMBOL_CHARS = /^[A-Z0-9_]{2,30}$/;

/**
 * The ONLY form the server accepts in /api/contract/[symbol] and interpolates into MEXC URLs:
 * 1–20 uppercase letters/digits + "_USDT". No case-folding, no aliases, no percent-decoding.
 */
export const CONTRACT_SYMBOL_RE = /^[A-Z0-9]{1,20}_USDT$/;

export function isContractSymbol(s: unknown): s is string {
  return typeof s === "string" && s.length <= 25 && CONTRACT_SYMBOL_RE.test(s);
}

export type NormalizedSymbol =
  | { ok: true; symbol: string }
  | { ok: false; reason: "invalid" | "unsupported-quote" };

/**
 * Normalizes free-form user input into a MEXC USDT-M symbol.
 *   "sol" | "SOL" | "solusdt" | "SOL_USDT" | " sol-usdt " -> "SOL_USDT"
 *   "BTC_USD" -> unsupported-quote (USDT-M only)
 *   "s#!" -> invalid
 */
export function normalizeSymbol(input: string): NormalizedSymbol {
  const r = normalizeLoose(input);
  // Whatever the input looked like, the result must be the strict server form.
  return r.ok && !isContractSymbol(r.symbol) ? { ok: false, reason: "invalid" } : r;
}

function normalizeLoose(input: string): NormalizedSymbol {
  if (typeof input !== "string" || input.length > 64) return { ok: false, reason: "invalid" };
  const raw = input.trim().toUpperCase().replace(/[-/\s]+/g, "_");
  if (!SYMBOL_CHARS.test(raw)) return { ok: false, reason: "invalid" };
  if (/^[A-Z0-9]+_USDT$/.test(raw)) return { ok: true, symbol: raw };
  if (/^[A-Z0-9]+USDT$/.test(raw) && raw.length > 4) return { ok: true, symbol: `${raw.slice(0, -4)}_USDT` };
  if (/^[A-Z0-9]+$/.test(raw)) return { ok: true, symbol: `${raw}_USDT` };
  if (/^[A-Z0-9]+_[A-Z0-9]+$/.test(raw)) return { ok: false, reason: "unsupported-quote" };
  return { ok: false, reason: "invalid" };
}

/** Strips a 1000/10000/1000000 size prefix: "1000PEPE" -> "PEPE". Leaves "1INCH" alone. */
export function stripMultiplier(asset: string): string {
  return asset.toUpperCase().replace(MULTIPLIER, "");
}

/**
 * Leaderboard search: "sol", "1000pepe" and "BTC_USDT" find what they name. The USDT every symbol ends in
 * doesn't count on its own, or "s" and "usd" would match them all.
 */
export function symbolMatcher(query: string): (symbol: string) => boolean {
  const plain = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const q = plain(query);
  if (!q) return () => true;
  return (symbol) => {
    const all = plain(symbol.replace(/\.[A-Z]+$/, ""));
    return all.startsWith(q) || all.replace(/USDT$/, "").includes(q) || (q.length > 4 && all.endsWith(q));
  };
}

/** Units per quoted price: 1000 for "1000PEPE_USDT", "1000PEPEUSDT" or "PF_1000PEPEUSD", else 1. */
export function priceMultiplier(instrument: string): number {
  return Number(MULTIPLIER.exec(instrument.toUpperCase().replace(/^PF_/, ""))?.[0] ?? 1);
}

/** MEXC symbol -> normalized base asset: "SOL_USDT" -> "SOL", "1000PEPE_USDT" -> "PEPE". */
export function baseAsset(symbol: string): string {
  return stripMultiplier(coinName(symbol.toUpperCase()));
}
