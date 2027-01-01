"use client";

import { useWatchlist } from "@/hooks/useWatchlist";
import { MAX_WATCH } from "@/lib/watchlist";
import { coinName } from "@/lib/coinId";
import { cx } from "./ui/primitives";

/** Outline star; gold once the coin is on the watchlist. */
export function StarButton({ symbol, className }: { symbol: string; className?: string }) {
  const { starred, toggle } = useWatchlist();
  const on = starred.includes(symbol);
  const full = !on && starred.length >= MAX_WATCH;
  const label = on ? `Remove ${coinName(symbol)} from the watchlist` : full ? `The watchlist is full (${MAX_WATCH} coins)` : `Add ${coinName(symbol)} to the watchlist`;
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={label}
      title={label}
      disabled={full}
      data-star={symbol}
      onClick={(e) => {
        e.stopPropagation(); // the row behind it opens the coin
        toggle(symbol);
      }}
      className={cx("flex items-center justify-center disabled:opacity-40", on ? "text-gold" : "text-fg-3 hover:text-gold", className)}
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
        <path d="M8 1.8l1.9 3.95 4.3.6-3.1 3.05.75 4.3L8 11.65 4.15 13.7l.75-4.3L1.8 6.35l4.3-.6z" />
      </svg>
    </button>
  );
}
