import { finiteNum, priceNum, safeJsonParse } from "./sanitize.ts";

/**
 * One-shot price alerts, set from the chart's price axis and kept in this browser. An alert goes off
 * the first time MEXC's price reaches its level, and is deleted as it does.
 */
export const ALERTS_KEY = "mexc_price_alerts";
export const MAX_ALERTS = 50;

export interface PriceAlert {
  id: string;
  symbol: string;
  price: number;
  /** The price as the chart showed it. */
  text: string;
  /** 1: the level is above the price, -1: below, 0: the price was exactly on it, so not known yet. */
  dir: 1 | -1 | 0;
  /** When it was set, epoch ms. */
  at: number;
}

const side = (level: number, price: number): PriceAlert["dir"] => (level > price ? 1 : level < price ? -1 : 0);

function parseAlert(v: unknown): PriceAlert | null {
  if (typeof v !== "object" || v === null) return null;
  const a = v as Partial<Record<keyof PriceAlert, unknown>>;
  const price = priceNum(a.price);
  const at = finiteNum(a.at);
  if (typeof a.id !== "string" || a.id.length > 64 || typeof a.symbol !== "string" || !/^[A-Z0-9_]{1,30}$/.test(a.symbol)) return null;
  if (price === null || at === null || typeof a.text !== "string" || !/^[\d.,]{1,24}$/.test(a.text)) return null;
  if (a.dir !== 1 && a.dir !== -1 && a.dir !== 0) return null;
  return { id: a.id, symbol: a.symbol, price, text: a.text, dir: a.dir, at };
}

/** Saved text is untrusted: anything malformed is left out. */
export function parseAlerts(raw: string | null): PriceAlert[] {
  const v = raw === null ? null : safeJsonParse(raw);
  return Array.isArray(v) ? v.slice(0, MAX_ALERTS).map(parseAlert).filter((a): a is PriceAlert => a !== null) : [];
}

/** Applies a new price: the alerts it sets off, and those that remain. Null when nothing changed. */
export function tripAlerts(alerts: readonly PriceAlert[], symbol: string, price: number): { fired: PriceAlert[]; left: PriceAlert[] } | null {
  const fired: PriceAlert[] = [];
  let armed = false;
  const left = alerts.flatMap((a) => {
    if (a.symbol !== symbol) return [a];
    if (a.dir === 0) {
      const dir = side(a.price, price);
      if (dir === 0) return [a];
      armed = true;
      return [{ ...a, dir }];
    }
    if (a.dir === 1 ? price < a.price : price > a.price) return [a];
    fired.push(a);
    return [];
  });
  return fired.length || armed ? { fired, left } : null;
}

// ---- store: localStorage, shared by every component and tab ----
const NONE: readonly PriceAlert[] = [];
const listeners = new Set<() => void>();
let list: readonly PriceAlert[] | null = null;

function read(): readonly PriceAlert[] {
  if (typeof window === "undefined") return NONE;
  try {
    return parseAlerts(window.localStorage.getItem(ALERTS_KEY));
  } catch {
    return list ?? NONE; // storage blocked: alerts last as long as the page
  }
}

function write(next: readonly PriceAlert[]) {
  list = next;
  try {
    window.localStorage.setItem(ALERTS_KEY, JSON.stringify(next));
  } catch {
    /* storage blocked or full */
  }
  for (const l of listeners) l();
}

export const getAlerts = (): readonly PriceAlert[] => (list ??= read());
export const getServerAlerts = (): readonly PriceAlert[] => NONE;

export function subscribeAlerts(fn: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== ALERTS_KEY && e.key !== null) return;
    list = read();
    fn();
  };
  listeners.add(fn);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

/** `current` is MEXC's price now: it decides from which side the level has to be reached. */
export function addAlert(symbol: string, price: number, text: string, current: number | null): void {
  const all = read();
  if (!priceNum(price) || all.length >= MAX_ALERTS || all.some((a) => a.symbol === symbol && a.price === price)) return;
  const at = Date.now();
  write([...all, { id: `${symbol}:${price}:${at}`, symbol, price, text, dir: current ? side(price, current) : 0, at }]);
}

export function removeAlert(id: string): void {
  write(read().filter((a) => a.id !== id));
}

/** Checks a new MEXC price and returns the alerts it set off, already deleted. */
export function checkAlerts(symbol: string, price: number): PriceAlert[] {
  if (!tripAlerts(getAlerts(), symbol, price)) return [];
  const r = tripAlerts(read(), symbol, price); // another tab may have fired and deleted it just now
  if (r) write(r.left);
  return r?.fired ?? [];
}
