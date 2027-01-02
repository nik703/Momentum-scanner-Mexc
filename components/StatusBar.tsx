"use client";

import { coinName } from "@/lib/coinId";
import { fmtClock } from "@/lib/format";
import { MOOD_LABEL, type Mood } from "@/lib/mood";
import type { WsStatus } from "@/lib/types";
import { Kbd, cx } from "./ui/primitives";

const MOOD_TONE: Record<Mood, string> = { asleep: "text-fg-2", calm: "text-fg", heating: "text-gold", fire: "text-alert", bleeding: "text-loss" };

export function StatusBar({
  status,
  tracked,
  lastTickAt,
  syncedAt,
  staleSince = null,
  audioLocked,
  focusSymbol,
  mood,
  saver,
  baselineSource = "MEXC",
}: {
  status: WsStatus;
  tracked: number;
  lastTickAt: number | null;
  syncedAt: number | null;
  /** Boards are from this time (an earlier visit, or before the device slept), until a sync lands. */
  staleSince?: number | null;
  audioLocked: boolean;
  /** Single-coin focus mode: market-wide stream and scanner sync are paused. */
  focusSymbol: string | null;
  /** Data saver: the time is that of the last refresh. */
  saver: boolean;
  /** How the whole list is moving in the current window; null hides it. */
  mood: Mood | null;
  /** Venue of the scanner's baseline candles; shown when MEXC REST was unavailable. */
  baselineSource?: string;
}) {
  const ok = status === "CONNECTED";
  return (
    <footer
      role="status"
      aria-live="off" // the clocks change all the time: only the connection status is announced
      className="num sticky bottom-0 z-20 flex h-7 items-center gap-x-3 overflow-x-auto whitespace-nowrap border-t border-line bg-panel px-2 text-[10.5px] text-fg-2 sm:gap-x-4 sm:px-3"
    >
      <span aria-live="polite" className="flex items-center gap-1.5">
        <span aria-hidden className={cx("h-1.5 w-1.5", ok ? "bg-gain" : "blink bg-alert")} />
        <span className={cx("font-semibold", ok ? "text-gain" : "text-alert")}>{status}</span>
      </span>
      {staleSince !== null && (
        <span className="text-alert" data-testid="stale-boards">
          UPDATING · PRICES FROM {fmtClock(staleSince).slice(0, 5)}
        </span>
      )}
      {mood && !focusSymbol && (
        <span data-testid="mood" title="How the typical coin is moving in the current window">
          <span className="hidden sm:inline">MOOD </span>
          <span className={cx("font-semibold", MOOD_TONE[mood])}>{MOOD_LABEL[mood]}</span>
        </span>
      )}
      <span>
        TRACKED <span className="text-fg">{tracked}</span>
      </span>
      <span>
        {saver ? (
          <>
            <span className="hidden sm:inline">DATA </span>SAVER{" "}
          </>
        ) : (
          <>
            <span className="hidden sm:inline">LAST </span>TICK{" "}
          </>
        )}
        <span className="text-fg">
          {fmtClock(lastTickAt).slice(0, 8)}
          <span className="hidden sm:inline">{fmtClock(lastTickAt).slice(8)}</span>
        </span>
      </span>
      <span className="hidden sm:inline">
        SYNC <span className="text-fg">{fmtClock(syncedAt)}</span>
      </span>
      {baselineSource !== "MEXC" && (
        <span className="text-alert" data-testid="baseline-source" title="MEXC REST unavailable: baseline Min5 candles from another venue, rescaled to MEXC on each symbol's first live tick">
          BASELINE {baselineSource}
        </span>
      )}
      {focusSymbol && (
        <span className="text-alert" data-testid="focus-mode">
          FOCUS {coinName(focusSymbol)} · SCANNER PAUSED
        </span>
      )}
      {audioLocked && <span className="text-alert">AUDIO LOCKED · CLICK ANYWHERE OR PRESS TEST</span>}
      <span className="ml-auto hidden items-center gap-1.5 text-fg-3 lg:flex">
        <Kbd>1</Kbd>
        <Kbd>2</Kbd>
        <Kbd>3</Kbd> timeframe
        <Kbd>T</Kbd> theme
        <Kbd>/</Kbd> search
      </span>
    </footer>
  );
}
