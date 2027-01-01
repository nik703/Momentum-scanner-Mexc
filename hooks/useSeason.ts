"use client";

import { useSyncExternalStore } from "react";
import { seasonOn, type Season } from "@/lib/season";
import { useSeasonalThemes, useThemeSetting } from "./useAppSettings";

const CHECK_MS = 10 * 60_000;

/** The app can stay open past midnight. */
function subscribe(fn: () => void): () => void {
  const t = setInterval(fn, CHECK_MS);
  document.addEventListener("visibilitychange", fn);
  return () => {
    clearInterval(t);
    document.removeEventListener("visibilitychange", fn);
  };
}

/** The seasonal decoration to show now, or null. The terminal look has none. */
export function useSeason(): Season | null {
  const season = useSyncExternalStore(subscribe, () => seasonOn(new Date()), () => null);
  const [on] = useSeasonalThemes();
  const [theme] = useThemeSetting();
  return on && theme !== "terminal" ? season : null;
}
