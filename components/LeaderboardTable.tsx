"use client";

import { Fragment, memo, useMemo, useState } from "react";
import { ALERT_ZONE } from "@/lib/alerts";
import { coinName, coinVenue, MARKET_LABEL } from "@/lib/coinId";
import { fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import type { Timeframe } from "@/lib/types";
import { applyVolSort, nextVolSort, type VolSortMode } from "@/lib/volSort";
import { SeasonArt } from "./SeasonArt";
import { StarButton } from "./StarButton";
import { Badge, cx } from "./ui/primitives";

export interface BoardRow {
  rank: number;
  symbol: string;
  /** null: no data yet (watchlist only). */
  price: number | null;
  tickDir: -1 | 0 | 1;
  tickSeq: number;
  move: number | null;
  volChange: number | null;
  turnover: number | null;
}

/* rank | contract | price | move % | vol % | window turnover (sm+; stacked under vol % on mobile) */
const GRID =
  "grid items-center gap-x-2 pl-7 pr-2 sm:pl-8 sm:pr-3 " + // the star sits left of the rank
  "grid-cols-[1.1rem_minmax(0,1fr)_auto_3.9rem_3.6rem] max-[389px]:gap-x-1.5 min-[390px]:grid-cols-[1.5rem_minmax(0,1fr)_auto_4.4rem_4.6rem] " +
  "sm:grid-cols-[1.75rem_minmax(0,1fr)_minmax(5.5rem,auto)_5.25rem_5rem_4.25rem]";

interface RowProps {
  row: BoardRow;
  side: "gain" | "loss";
  isNew: boolean;
  /** 0..1 share of the largest |move| shown on this board, sets the magnitude bar width. */
  magnitude: number;
  selected: boolean;
  /** Just passed a big move: one gold sweep. */
  sweep: boolean;
  onSelectContract: (symbol: string) => void;
}

/**
 * One leaderboard row. The WHOLE row is a single click/tap target that opens the Contract
 * Inspection Drawer; the star on its left edge is the only other control. There is deliberately no
 * external link on the main page, so a tap can never open an exchange by accident. That link and the
 * copy action live in the drawer header.
 */
const Row = memo(
  function Row({ row, side, isNew, magnitude, selected, sweep, onSelectContract }: RowProps) {
    const vol = row.volChange;
    const volTone = vol === null ? "text-fg-3" : vol >= 100 ? "text-alert" : vol >= 0 ? "text-fg" : "text-fg-2";
    const base = coinName(row.symbol);
    const venue = coinVenue(row.symbol);

    return (
      <div
        role="row"
        tabIndex={0}
        aria-selected={selected}
        aria-label={`Open ${row.symbol} details`}
        data-row-symbol={row.symbol}
        onClick={() => onSelectContract(row.symbol)}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
            e.preventDefault();
            onSelectContract(row.symbol);
          }
        }}
        className={cx(
          GRID,
          "group relative h-9 cursor-pointer border-b border-line last:border-b-0 hover:bg-row-hover focus-visible:bg-row-hover focus-visible:outline-none",
          selected && "bg-row-hover shadow-[inset_2px_0_0_var(--fg-2)]",
        )}
      >
        {row.tickSeq > 0 && (
          <span
            key={row.tickSeq}
            aria-hidden
            className={cx("pointer-events-none absolute inset-0", row.tickDir > 0 ? "flash-gain" : "flash-loss")}
          />
        )}

        {sweep && (
          <span aria-hidden data-testid="sweep" className="pointer-events-none absolute inset-0 overflow-hidden">
            <span className="sweep absolute inset-y-0 left-0 w-1/4 bg-gold" />
          </span>
        )}

        <StarButton symbol={row.symbol} className="absolute left-0 top-0 h-full w-7 sm:w-8" />

        <span role="cell" className="num relative text-[11px] text-fg-3">
          {row.rank}
        </span>

        <span role="cell" className="relative flex min-w-0 flex-col items-start sm:flex-row sm:items-center sm:gap-1.5">
          <span className="min-w-0 max-w-full truncate font-medium text-fg group-hover:underline group-hover:decoration-fg-3 group-hover:underline-offset-2">
            {base}
            <span className="hidden text-fg-3 sm:inline">_USDT</span>
          </span>
          {/* Phones: under the name, which needs the full width. */}
          {(isNew || venue) && (
            <span className="flex gap-1 text-[9px] uppercase leading-[9px] tracking-wide text-fg-3 sm:hidden">
              {isNew && <span className="font-semibold text-alert">New</span>}
              {venue && MARKET_LABEL[venue]}
            </span>
          )}
          {venue && <span className="hidden shrink-0 text-[10px] text-fg-3 sm:inline">{MARKET_LABEL[venue]}</span>}
          {isNew && (
            <>
              <Badge tone="alert" className="shrink-0 max-sm:hidden">
                New
              </Badge>
            </>
          )}
        </span>

        <span role="cell" className="num relative text-right text-[12px] text-fg">
          {row.price === null ? "—" : fmtPrice(row.price)}
        </span>

        <span role="cell" className="relative flex h-6 items-center justify-end">
          {row.move !== null && <span
            aria-hidden
            className={cx("absolute inset-y-0 right-0 rounded-[1px]", side === "gain" ? "bg-gain-tint" : "bg-loss-tint")}
            style={{ width: `${Math.max(4, Math.round(magnitude * 100))}%` }}
          />}
          <span className={cx("num relative pr-1 text-[12px] font-semibold", row.move === null ? "text-fg-3" : side === "gain" ? "text-gain" : "text-loss")}>
            {fmtPct(row.move)}
          </span>
        </span>

        <span role="cell" className="relative flex flex-col items-end leading-[13px]">
          <span className={cx("num text-[12px]", volTone)}>{fmtPct(vol, 1)}</span>
          <span className="num text-[10px] text-fg-3 sm:hidden">{row.turnover === null ? "" : fmtUsd(row.turnover)}</span>
        </span>

        <span role="cell" className="num relative hidden text-right text-[11.5px] text-fg-2 sm:block">
          {row.turnover === null ? "—" : fmtUsd(row.turnover)}
        </span>
      </div>
    );
  },
  (a, b) =>
    a.isNew === b.isNew &&
    a.selected === b.selected &&
    a.sweep === b.sweep &&
    a.onSelectContract === b.onSelectContract &&
    a.side === b.side &&
    a.magnitude === b.magnitude &&
    a.row.rank === b.row.rank &&
    a.row.symbol === b.row.symbol &&
    a.row.price === b.row.price &&
    a.row.tickSeq === b.row.tickSeq &&
    a.row.move === b.row.move &&
    a.row.volChange === b.row.volChange &&
    a.row.turnover === b.row.turnover,
);

function AlertDivider() {
  return (
    <div role="presentation" className="relative h-0 border-t border-dashed border-line-strong">
      <span className="num absolute -top-[7px] right-2 bg-panel px-1 text-[9px] uppercase leading-[13px] tracking-widest text-fg-3">
        Top {ALERT_ZONE} · alert line
      </span>
    </div>
  );
}

export function LeaderboardTable({
  title,
  side,
  rows,
  timeframe,
  newBadges,
  now,
  totalRanked,
  loading,
  selectedSymbol,
  onSelectContract,
  paused = false,
  emptyNote,
  sweeps,
  className,
}: {
  title: string;
  /** "watch": the watchlist, where each row is coloured by its own move. */
  side: "gain" | "loss" | "watch";
  rows: BoardRow[];
  timeframe: Timeframe;
  newBadges: ReadonlyMap<string, number>;
  now: number;
  totalRanked: number;
  loading: boolean;
  selectedSymbol: string | null;
  onSelectContract: (symbol: string) => void;
  /** Focus mode: the board is frozen (no re-sort or re-render) until the drawer closes. */
  paused?: boolean;
  /** Shown instead of "no matches" while a filter is still waiting for its data. */
  emptyNote?: string;
  /** Coins to sweep now. */
  sweeps: ReadonlySet<string>;
  className?: string;
}) {
  const headId = `${side}-board-title`;
  // Per-table Vol % sort. Display order only: ranks, alerts and NEW badges stay on the price ranking.
  const [volSort, setVolSort] = useState<VolSortMode>("default");
  const shown = useMemo(() => applyVolSort(rows, volSort), [rows, volSort]);
  const sortArrow = volSort === "vol_desc" ? "↓" : volSort === "vol_asc" ? "↑" : "";
  let maxAbs = 0;
  for (const r of rows) maxAbs = Math.max(maxAbs, Math.abs(r.move ?? 0));

  return (
    <section aria-labelledby={headId} className={cx("flex min-w-0 flex-col rounded-[3px] border border-line bg-panel", className)}>
      {/* Sticks under the 44px top bar. The section can't use overflow-hidden, or sticky stops working. */}
      <div className="sticky top-[44px] z-10 rounded-t-[3px] bg-panel">
        <div className="flex h-8 items-center justify-between border-b border-line px-2 sm:px-3">
          <h2 id={headId} className="flex shrink-0 items-center gap-2 text-[12px] font-semibold uppercase tracking-wide">
            <span aria-hidden className={cx("h-2 w-[3px]", side === "gain" ? "bg-gain" : side === "loss" ? "bg-loss" : "bg-gold")} />
            {title}
            <Badge>{timeframe}</Badge>
            {paused && (
              <Badge tone="alert" className="normal-case" >
                Paused
              </Badge>
            )}
          </h2>
          {side !== "watch" && <SeasonArt board={side} />}
          <span className="num shrink-0 text-[11px] text-fg-3">
            {side === "watch" ? rows.length : `${rows.length}/${totalRanked}`}
          </span>
        </div>
        <div
          role="row"
          className={cx(GRID, "h-8 border-b border-line text-[10px] font-medium uppercase tracking-wider text-fg-3")}
        >
          <span role="columnheader">#</span>
          <span role="columnheader">Contract</span>
          <span role="columnheader" className="text-right">Price</span>
          <span role="columnheader" className="text-right">{timeframe} %</span>
          <button
            type="button"
            role="columnheader"
            aria-sort={volSort === "vol_desc" ? "descending" : volSort === "vol_asc" ? "ascending" : "none"}
            aria-label={`${timeframe} volume change: ${volSort === "default" ? "sorted by price move" : volSort === "vol_desc" ? "highest first" : "lowest first"}. Tap to change sort.`}
            title="Sort by volume change: highest first → lowest first → price move"
            data-testid={`${side}-volsort`}
            data-sort={volSort}
            onClick={() => setVolSort(nextVolSort)}
            className={cx(
              "-my-px flex h-8 cursor-pointer select-none items-center justify-end gap-0.5 whitespace-nowrap uppercase tracking-wider hover:text-fg",
              volSort !== "default" && "text-fg",
            )}
          >
            {timeframe} Vol %
            <span aria-hidden className="num inline-block w-[1ch] text-center text-[11px] leading-none">
              {sortArrow}
            </span>
          </button>
          <span role="columnheader" className="hidden text-right sm:block">{timeframe} Vol $</span>
        </div>
      </div>

      <div role="table" aria-label={`${title} ${timeframe}`} className="min-w-0">
        {loading && rows.length === 0 ? (
          <div aria-busy="true">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="flex h-9 items-center border-b border-line px-3 last:border-b-0">
                <span className="h-2 w-full max-w-[60%] bg-row-hover" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <p className="px-3 py-6 text-center text-[12px] text-fg-3">
            {emptyNote ?? `No ${side === "gain" ? "gainers" : "losers"} match the current filters.`}
          </p>
        ) : (
          shown.map((r, i) => {
            const exp = newBadges.get(r.symbol);
            const prev = shown[i - 1];
            return (
              <Fragment key={r.symbol}>
                {side !== "watch" && volSort === "default" && prev && prev.rank === ALERT_ZONE && r.rank === ALERT_ZONE + 1 && <AlertDivider />}
                <Row
                  row={r}
                  side={side === "watch" ? ((r.move ?? 0) < 0 ? "loss" : "gain") : side}
                  isNew={exp !== undefined && exp > now}
                  magnitude={maxAbs > 0 ? Math.round((Math.abs(r.move ?? 0) / maxAbs) * 50) / 50 : 0}
                  selected={r.symbol === selectedSymbol}
                  sweep={sweeps.has(r.symbol)}
                  onSelectContract={onSelectContract}
                />
              </Fragment>
            );
          })
        )}
      </div>
    </section>
  );
}
