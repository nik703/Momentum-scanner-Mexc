"use client";

import { useEffect, useRef } from "react";
import { useSeason } from "@/hooks/useSeason";
import type { Season } from "@/lib/season";

const FRAME_MS = 33;
const MEASURE_MS = 1_500;
const COUNT: Record<Season, number> = { winter: 70, easter: 9, halloween: 8 };
/** Wide screens get more, up to this many times the phone's number. */
const MAX_SCALE = 3;
/** What is left of the opacity behind numbers. A snowflake there could pass for a decimal point. */
const BEHIND_NUMBERS: Record<Season, number> = { winter: 0.12, easter: 0.45, halloween: 0.45 };
const EGGS = ["#c9a7e8", "#8fd0e8", "#f2c86b", "#f0a3bd", "#9ed8a5"];
const EGG = "M0-11C5-11 9-3 9 3A9 8.5 0 0 1-9 3C-9-3-5-11 0-11Z";
const ZIGZAG = "M-8 0L-5.400 2.400-3.600 0-1.200 2.400.6 0 3 2.400 4.800 0 7.200 2.400";
const BAT = "M0-3L1.5-5 2-2.5C6-7 11-7 16-4 12-3.5 11-1 10.5 1.5 8-.5 6 0 4.5 2.5 3 1.5 1.5 2 0 5-1.5 2-3 1.5-4.5 2.5-6 0-8-.5-10.5 1.5-11-1-12-3.5-16-4-11-7-6-7-2-2.5L-1.5-5Z";

interface Bit {
  x: number;
  y: number;
  /** Size, speed and brightness, 0..1. */
  z: number;
  phase: number;
}

/** Where the boards' number columns are, left to right, in CSS px. */
function numberColumns(): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const table of document.querySelectorAll('main [role="table"]')) {
    let left = Infinity;
    for (const row of table.querySelectorAll('[role="row"]')) left = Math.min(left, row.querySelectorAll('[role="cell"]')[2]?.getBoundingClientRect().left ?? Infinity);
    if (left < Infinity) out.push([left, table.getBoundingClientRect().right]);
  }
  return out;
}

/**
 * Faint snow, eggs or bats behind the text of the boards. First in the page, so the panels' backgrounds
 * are under it and the rows, title bars and everything else are over it. Off while a coin is open.
 */
export function SeasonBackdrop({ active }: { active: boolean }) {
  const season = useSeason();
  const ref = useRef<HTMLCanvasElement>(null);
  const on = active && season !== null;

  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!on || !season || !cv || !ctx) return;
    const egg = new Path2D(EGG);
    const zigzag = new Path2D(ZIGZAG);
    const bat = new Path2D(BAT);
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const bits: Bit[] = Array.from({ length: COUNT[season] * MAX_SCALE }, () => ({ x: Math.random(), y: Math.random(), z: Math.random(), phase: Math.random() * 2 * Math.PI }));
    let columns: Array<[number, number]> = [];
    let measuredAt = -Infinity;
    let drawnAt = -Infinity;
    let raf = 0;

    const draw = (ms: number) => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
      }
      const t = still.matches ? 0 : ms / 1000;
      const light = document.documentElement.dataset.theme === "light";
      const count = Math.round(COUNT[season] * Math.min(MAX_SCALE, Math.max(1, w / 430)));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      for (const b of bits.slice(0, count)) {
        let x = b.x * w;
        let y: number;
        let reach: number;
        if (season === "winter") {
          reach = 0.8 + b.z * 1.7;
          x += Math.sin(t * 0.5 + b.phase) * 9;
          y = ((b.y * h + t * (9 + b.z * 16)) % (h + 8)) - 4;
        } else if (season === "easter") {
          reach = 11;
          y = h + 20 - ((b.y * h + t * 5) % (h + 40));
        } else {
          reach = 24;
          x = ((x + t * (12 + b.z * 16)) % (w + 60)) - 30;
          y = b.y * h * 0.95 + Math.sin(t * 0.9 + b.phase) * 14;
        }
        const dim = columns.some(([l, r]) => x + reach > l && x - reach < r) ? BEHIND_NUMBERS[season] : 1;
        ctx.save();
        ctx.translate(x, y);
        if (season === "winter") {
          ctx.globalAlpha = dim * (light ? 0.45 + b.z * 0.25 : 0.16 + b.z * 0.24);
          ctx.fillStyle = light ? "#9db4cf" : "#dce8f5";
          ctx.beginPath();
          ctx.arc(0, 0, reach, 0, 2 * Math.PI);
          ctx.fill();
        } else if (season === "easter") {
          ctx.rotate(Math.sin(t * 0.4 + b.phase) * 0.3);
          ctx.scale(0.6 + b.z * 0.5, 0.6 + b.z * 0.5);
          ctx.globalAlpha = dim * (light ? 0.3 : 0.17);
          ctx.fillStyle = EGGS[Math.floor(b.phase * 10) % EGGS.length];
          ctx.fill(egg);
          ctx.strokeStyle = light ? "#fff" : "#0f1217";
          ctx.lineWidth = 1.6;
          ctx.stroke(zigzag);
        } else {
          const s = 0.7 + b.z * 0.8;
          ctx.rotate(Math.sin(t * 0.9 + b.phase) * 0.15);
          ctx.scale(s, s * (0.72 + 0.28 * Math.sin(t * 7 + b.phase)));
          ctx.globalAlpha = dim * (light ? 0.16 : 0.3);
          ctx.fillStyle = light ? "#4c3a63" : "#6d5a8a";
          ctx.fill(bat);
        }
        ctx.restore();
      }
    };

    const frame = (ms: number) => {
      raf = requestAnimationFrame(frame); // the browser pauses these while the page is hidden
      const wait = still.matches ? MEASURE_MS : FRAME_MS;
      if (ms - drawnAt < wait - 2) return;
      if (ms - measuredAt >= MEASURE_MS) {
        measuredAt = ms;
        columns = numberColumns();
      }
      drawnAt = ms;
      draw(ms);
    };
    raf = requestAnimationFrame(frame);
    const remeasure = () => {
      measuredAt = drawnAt = -Infinity;
    };
    window.addEventListener("resize", remeasure);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", remeasure);
    };
  }, [on, season]);

  return on ? <canvas ref={ref} aria-hidden data-testid="season-backdrop" className="pointer-events-none fixed inset-0 h-full w-full" /> : null;
}
