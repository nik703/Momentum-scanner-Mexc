"use client";

import { memo, useEffect, useState } from "react";
import { useDataSaver } from "@/hooks/useAppSettings";
import { useContractUniverse } from "@/hooks/useContractUniverse";
import { mexcSocket } from "@/lib/mexcSocket";
import { cx } from "./ui/primitives";

/** Longest the overlay may cover the app, however many steps are still pending. */
const TIMEOUT_MS = 6000;
/** Pause at 100% so completion registers. */
const HOLD_MS = 200;
const FADE_MS = 300;

interface Props {
  /** GET /api/scanner has hydrated the boards. */
  marketLoaded: boolean;
  /** A coin is open: center the bar in what the desktop drawer leaves visible. */
  drawerOpen: boolean;
}

/**
 * Frosted startup cover. Progress is the share of real startup steps that have finished; every
 * input only ever goes from pending to done, so the bar never moves backwards. It leaves when all
 * steps are done, or after TIMEOUT_MS, and then unmounts itself for good.
 *
 * It covers the boards and status bar only. The header bars (z-25, z-30) and the coin drawer (z-40)
 * stack above it, so settings and coin lookup work while loading.
 *
 * Render it as a sibling of the app container: an ancestor with transform, filter or overflow would
 * confine the backdrop blur. The blur is static; only opacity (and the bar's transform) animate.
 */
export const StartupOverlay = memo(function StartupOverlay({ marketLoaded, drawerOpen }: Props) {
  const [phase, setPhase] = useState<"loading" | "fading" | "done">("loading");
  const [socketOpen, setSocketOpen] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  // A failed symbol list counts as finished: search retries it on focus.
  const [saver] = useDataSaver(); // no live prices to wait for
  const { status: symbols } = useContractUniverse();

  const steps = [
    { label: "Connecting MEXC Futures feed", done: socketOpen },
    { label: "Loading contracts and candles", done: marketLoaded },
    { label: "Subscribing to live prices", done: subscribed || (saver && marketLoaded) },
    { label: "Loading symbol list", done: symbols === "ready" || symbols === "error" },
  ];
  const finished = steps.filter((s) => s.done).length;
  const complete = finished === steps.length;
  const percent = Math.round((finished / steps.length) * 100);
  const label = steps.find((s) => !s.done)?.label ?? "Ready";

  // Read from the socket itself: the scanner store pauses while a coin is open.
  useEffect(() => {
    if (socketOpen) return;
    return mexcSocket.onStatus((s) => {
      if (s === "open") setSocketOpen(true);
    });
  }, [socketOpen]);

  // MEXC's confirmation of a subscription (market-wide, or the open coin's), not the first price:
  // a quiet market can take 5s+ to push one.
  useEffect(() => {
    if (subscribed) return;
    return mexcSocket.addListener((m) => {
      if (m.channel.startsWith("rs.sub.") || m.channel.startsWith("push.")) setSubscribed(true);
    });
  }, [subscribed]);

  useEffect(() => {
    if (phase === "done") return;
    const t = phase === "loading" ? setTimeout(() => setPhase("fading"), TIMEOUT_MS) : setTimeout(() => setPhase("done"), FADE_MS);
    return () => clearTimeout(t);
  }, [phase]);

  useEffect(() => {
    if (phase !== "loading" || !complete) return;
    const t = setTimeout(() => setPhase("fading"), HOLD_MS);
    return () => clearTimeout(t);
  }, [phase, complete]);

  if (phase === "done") return null;
  const fading = phase === "fading";

  return (
    <div
      data-testid="startup-overlay"
      data-phase={phase}
      className={cx("fixed inset-0 z-[22] flex items-center justify-center px-6", drawerOpen && "sm:pr-[544px]")}
      style={{
        backgroundColor: "rgba(10, 12, 16, 0.45)",
        WebkitBackdropFilter: "blur(8px)",
        backdropFilter: "blur(8px)",
        opacity: fading ? 0 : 1,
        transition: `opacity ${FADE_MS}ms ease-out`,
        pointerEvents: fading ? "none" : "auto",
      }}
    >
      <div className="num w-full max-w-[280px] text-[11px] text-fg">
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <span className="truncate">{label}</span>
          <span>{percent}%</span>
        </div>
        <div
          role="progressbar"
          aria-label="Loading scanner"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${percent}%, ${label}`}
          className="h-[3px] overflow-hidden bg-line-strong"
        >
          <div
            className="h-full origin-left bg-fg transition-transform duration-150 ease-out"
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        </div>
      </div>
    </div>
  );
});
