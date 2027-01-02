"use client";

import { useCallback, useSyncExternalStore } from "react";
import { usePersistentState } from "./usePersistentState";

/** Room for the boards next to a coin page. Phones held sideways are wide enough, but not tall enough. */
const DESKTOP = "(min-width: 900px) and (min-height: 500px)";
const SIZES = ["half", "full"] as const;

/** "sheet": over the boards, which pause (phones and small windows). "half": next to them. "full": the whole page. */
export type CoinView = "sheet" | (typeof SIZES)[number];

/** Where the coin page sits. `full` covers the top bar too, but not alert messages. */
export const COIN_VIEW_CLASS: Record<CoinView, string> = {
  sheet: "inset-0 z-40 sm:left-auto sm:top-[44px] sm:w-[520px] sm:border-l",
  half: "bottom-7 right-0 top-[44px] z-40 w-1/2 border-l",
  full: "inset-0 z-[52]",
};

const subscribe = (fn: () => void) => {
  const mq = window.matchMedia(DESKTOP);
  mq.addEventListener("change", fn);
  return () => mq.removeEventListener("change", fn);
};

/** How a coin page opens here. The choice between half and full is kept for the next coin and visit. */
export function useCoinView(): { view: CoinView; toggle: () => void } {
  const desktop = useSyncExternalStore(subscribe, () => window.matchMedia(DESKTOP).matches, () => false);
  const [size, setSize] = usePersistentState("mexc_coin_view", "half", SIZES);
  const toggle = useCallback(() => setSize(size === "full" ? "half" : "full"), [size, setSize]);
  return { view: desktop ? size : "sheet", toggle };
}
