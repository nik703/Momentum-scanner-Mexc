import { isPattern } from "./formationScan.ts";
import { finiteNum, priceNum, safeJsonParse } from "./sanitize.ts";
import { TIMEFRAMES, type ScannerRow, type TfMetrics } from "./types.ts";

/**
 * Session resume. When the tab is hidden the last live boards are saved, so coming back to a tab the
 * browser discarded (or a reload) shows them at once, marked as old, instead of the loading screen.
 */
export const RESUME_KEY = "mexc_resume";
/** Save time on its own, so the pre-paint script in app/layout.tsx needn't parse the boards. */
export const RESUME_AT_KEY = "mexc_resume_at";
/** Per tab (sessionStorage): the coin that was open. */
export const RESUME_COIN_KEY = "mexc_resume_coin";
/** Older boards than this are not worth showing: load normally. */
export const RESUME_MAX_AGE_MS = 12 * 60 * 60_000;
/** On <html> from before first paint while a resume is expected: hides the server-rendered overlay. */
export const RESUME_ATTR = "data-resume";

export interface SavedBoards {
  /** When these prices were live, epoch ms. */
  at: number;
  rows: ScannerRow[];
}

const numOrNull = (v: unknown) => (v === null ? null : finiteNum(v));

function parseRow(v: unknown): ScannerRow | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Partial<Record<keyof ScannerRow, unknown>>;
  const price = priceNum(r.price);
  const amount24 = finiteNum(r.amount24);
  if (typeof r.symbol !== "string" || !/^[A-Z0-9_.]{1,34}$/.test(r.symbol) || price === null || amount24 === null) return null;
  if (typeof r.tf !== "object" || r.tf === null) return null;
  const tf = {} as ScannerRow["tf"];
  for (const k of TIMEFRAMES) {
    const m = (r.tf as Record<string, Partial<TfMetrics> | undefined>)[k];
    const turnover = finiteNum(m?.turnover);
    if (!m || turnover === null) return null;
    tf[k] = { move: numOrNull(m.move), turnover, volChange: numOrNull(m.volChange), ...(isPattern(m.formation) && { formation: m.formation }) };
  }
  return { symbol: r.symbol, price, amount24, volume24: finiteNum(r.volume24) ?? undefined, tickDir: 0, tickSeq: 0, tf };
}

/** Saved text is untrusted: null unless it is recent and holds at least one valid row. */
export function parseSaved(raw: string | null, now = Date.now()): SavedBoards | null {
  if (raw === null) return null;
  const v = safeJsonParse(raw) as { at?: unknown; rows?: unknown } | null | undefined;
  const at = finiteNum(v?.at);
  if (at === null || at > now || now - at > RESUME_MAX_AGE_MS || !Array.isArray(v?.rows)) return null;
  const rows = v.rows.map(parseRow).filter((r): r is ScannerRow => r !== null);
  return rows.length ? { at, rows } : null;
}

export function loadBoards(): SavedBoards | null {
  try {
    return parseSaved(localStorage.getItem(RESUME_KEY));
  } catch {
    return null; // storage blocked
  }
}

export function saveBoards(b: SavedBoards): void {
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(b));
    localStorage.setItem(RESUME_AT_KEY, String(b.at));
  } catch {
    /* storage blocked or full: the next visit just loads normally */
  }
}

export function loadCoin(): string | null {
  try {
    const s = sessionStorage.getItem(RESUME_COIN_KEY);
    return s !== null && /^[A-Z0-9_.]{1,34}$/.test(s) ? s : null;
  } catch {
    return null;
  }
}

export function saveCoin(symbol: string | null): void {
  try {
    if (symbol === null) sessionStorage.removeItem(RESUME_COIN_KEY);
    else sessionStorage.setItem(RESUME_COIN_KEY, symbol);
  } catch {
    /* storage blocked */
  }
}

/** Runs `save` when the page is hidden or left: the last reliable moment before a tab is discarded. */
export function onLeave(save: () => void): () => void {
  const onVis = () => {
    if (document.visibilityState === "hidden") save();
  };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("pagehide", save);
  return () => {
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("pagehide", save);
  };
}
