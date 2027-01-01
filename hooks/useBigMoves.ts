"use client";

import { useEffect, useRef, useState } from "react";
import { BigMoves } from "@/lib/bigMoves";
import type { ScannerRow, Timeframe } from "@/lib/types";

/** A little longer than the sweep (globals.css), so a row that moves afterwards doesn't replay it. */
const SHOW_MS = 1_600;
const NONE: ReadonlySet<string> = new Set();

/** Coins whose row is getting its gold sweep right now. */
export function useBigMoves(rows: readonly ScannerRow[], tf: Timeframe, on: boolean): ReadonlySet<string> {
  const moves = useRef<BigMoves>(null);
  const [showing, setShowing] = useState(NONE);
  useEffect(() => {
    if (!on) {
      moves.current = null;
      return;
    }
    moves.current ??= new BigMoves();
    const passed = moves.current.update(tf, rows.map((r) => ({ symbol: r.symbol, move: r.tf[tf].move })), Date.now());
    if (!passed.length) return;
    setShowing((s) => new Set([...s, ...passed]));
    setTimeout(() => setShowing((s) => new Set([...s].filter((x) => !passed.includes(x)))), SHOW_MS);
  }, [rows, tf, on]);
  return on ? showing : NONE;
}
