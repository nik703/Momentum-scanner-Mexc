"use client";

import { useEffect, useState } from "react";
import { cx } from "./ui/primitives";

/** Work that finishes sooner than this never shows a line. */
const DELAY_MS = 150;
const FILL_MS = 200;
const FADE_MS = 300;

type Phase = "idle" | "waiting" | "running" | "ending";

/**
 * 2px line on the bottom divider of a top bar (its parent must be positioned) while `active`. The
 * requests report no progress, so it eases towards 90%, then fills and fades once they are done.
 */
export function LoadingLine({ active, label, tone = "gain" }: { active: boolean; label: string; tone?: "gain" | "gold" }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [was, setWas] = useState(false);
  const [shown, setShown] = useState(tone);
  if (active && shown !== tone) setShown(tone); // the fade keeps the last active color
  if (active !== was) {
    setWas(active);
    setPhase(active ? "waiting" : phase === "running" ? "ending" : "idle");
  }

  useEffect(() => {
    if (phase !== "waiting" && phase !== "ending") return;
    const t = setTimeout(() => setPhase(phase === "waiting" ? "running" : "idle"), phase === "waiting" ? DELAY_MS : FILL_MS + FADE_MS);
    return () => clearTimeout(t);
  }, [phase]);

  if (phase === "idle") return null;
  const ending = phase === "ending";
  return (
    <div
      role="progressbar"
      aria-label={label}
      data-testid="loading-line"
      data-phase={phase}
      data-tone={shown}
      className={cx("loading-line pointer-events-none absolute inset-x-0 -bottom-px h-[2px] origin-left", shown === "gold" ? "bg-gold" : "bg-gain")}
      style={{
        transform: `scaleX(${phase === "waiting" ? 0 : ending ? 1 : 0.9})`,
        opacity: ending ? 0 : 1,
        transition: ending
          ? `transform ${FILL_MS}ms ease-out, opacity ${FADE_MS}ms ease-out ${FILL_MS}ms, background-color 300ms`
          : phase === "running"
            ? "transform 10s cubic-bezier(0.1, 0.6, 0.2, 1), background-color 300ms"
            : "none",
      }}
    />
  );
}
