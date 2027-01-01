"use client";

import type { ReactNode } from "react";
import { useSeason } from "@/hooks/useSeason";

function Art({ w, h, box, children }: { w: number; h: number; box: string; children: ReactNode }) {
  return (
    <svg width={w} height={h} viewBox={box} className="shrink-0" aria-hidden>
      {children}
    </svg>
  );
}

const Tree = ({ h }: { h: number }) => (
  <Art w={(h * 20) / 22} h={h} box="0 0 20 22">
    <path d="M10 0L4 9h3L1 18h7v4h4v-4h7L13 9h3Z" fill="#2f7d57" />
    <path d="M10 0L7 4.5c2 1.3 4 1.3 6 0ZM5.5 11c3 1.5 6 1.5 9 0L13 9H7Z" fill="#dfe8f2" />
  </Art>
);

const Snow = () => (
  <Art w={48} h={6} box="0 0 48 6">
    <path d="M0 6C2 2 5 3 7 2S13 0 17 1.5 24 0 28 1.5 35 0 40 2s6 1 8 4Z" fill="var(--art-snow)" />
  </Art>
);

const Egg = ({ color, zigzag = false }: { color: string; zigzag?: boolean }) => (
  <Art w={14} h={17.5} box="0 0 18 22.5">
    <path d="M9 0C14 0 18 8 18 14a9 8.5 0 0 1-18 0C0 8 4 0 9 0Z" fill={color} />
    {zigzag ? (
      <path d="M.6 11l3 2.6 2.7-2.6 2.7 2.6 2.7-2.6 2.7 2.6 3-2.6" fill="none" stroke="#fff" strokeWidth="1.5" />
    ) : (
      <>
        <path d="M.3 12.5h17.4M1.4 17h15.2" stroke="#fff" strokeWidth="1.5" />
        <circle cx="9" cy="6.5" r="1.5" fill="#fff" />
      </>
    )}
  </Art>
);

const Rabbit = () => (
  <Art w={33} h={29} box="0 -4.5 34.5 30.5">
    <g fill="var(--art-rabbit)">
      <path d="M24 10C21 3 20-3 22.5-4S27 2 27.5 9Z" />
      <path d="M27 9.5C26.5 2 28-4 30.3-3.5S31 5 30 10.5Z" />
      <circle cx="28" cy="13.5" r="5.6" />
      <path d="M26 15C15 9 4 14 4 23c0 2 1 3 3 3h20c2 0 2-2.4 0-2.4h-2.5C28 21 28 17.5 27 15Z" />
      <circle cx="4" cy="20.5" r="3.2" />
    </g>
    <circle cx="30" cy="12.6" r=".9" fill="#1a1a1a" />
    <path d="M10 26c-1-5 2-8 6-8" fill="none" stroke="#0003" />
  </Art>
);

const Pumpkin = ({ h }: { h: number }) => (
  <Art w={(h * 33) / 26} h={h} box="0 0 33 26">
    <path d="M15 5c0-3 1-4 3.5-4.5l.8 1.8C17.8 2.8 17.6 4 17.7 5Z" fill="#4d7c3a" />
    <g fill="#d9691e">
      <ellipse cx="7.5" cy="15" rx="7" ry="9.5" />
      <ellipse cx="25.5" cy="15" rx="7" ry="9.5" />
    </g>
    <g fill="#ea7a26">
      <ellipse cx="12" cy="15" rx="6.5" ry="10.5" />
      <ellipse cx="21" cy="15" rx="6.5" ry="10.5" />
    </g>
    <ellipse cx="16.5" cy="15" rx="5" ry="10.8" fill="#f28c38" />
    <path
      d="M8 13l3-4.5 3 4.5ZM19 13l3-4.5 3 4.5ZM7 16.5l3 1.3 1.3 1.7 1.4-1.4 2.3.5 1.5 1.9 1.5-1.9 2.3-.5 1.4 1.4L23 17.8l3-1.3c-1.3 4.7-5 6.5-9.5 6.5S8.3 21.2 7 16.5Z"
      fill="#2a1204"
    />
  </Art>
);

const Scythe = () => (
  <Art w={40} h={28} box="0 0 46 32">
    <path d="M4 31L21 1M10 17l4 2.3" stroke="#8a6a48" strokeWidth="2" strokeLinecap="round" />
    <path d="M19.5 2.5C30-1 41 4 45 15 38 8 30 6 18.3 6Z" fill="#aeb6c2" />
  </Art>
);

/** Small seasonal figures standing in the empty middle of a board's title bar. */
export function SeasonArt({ board }: { board: "gain" | "loss" }) {
  const season = useSeason();
  if (!season) return null;
  const gain = board === "gain";
  return (
    <span aria-hidden data-testid="season-art" data-season={season} className="pointer-events-none ml-auto mr-3 flex h-full min-w-0 items-end gap-1 overflow-hidden">
      {season === "winter" && (
        <span className="relative flex h-full w-12 items-end">
          {gain && (
            <span className="absolute bottom-[3px] left-1.5 flex items-end gap-1">
              <Tree h={22} />
              <Tree h={15} />
            </span>
          )}
          <span className="relative">
            <Snow />
          </span>
        </span>
      )}
      {season === "easter" &&
        (gain ? (
          <>
            <Rabbit />
            <Egg color="#c9a7e8" zigzag />
            <Egg color="#8fd0e8" />
          </>
        ) : (
          <>
            <Egg color="#f2c86b" />
            <Egg color="#f0a3bd" zigzag />
            <Egg color="#9ed8a5" />
          </>
        ))}
      {season === "halloween" &&
        (gain ? (
          <>
            <Scythe />
            <Pumpkin h={23} />
          </>
        ) : (
          <>
            <Pumpkin h={18} />
            <Pumpkin h={13} />
          </>
        ))}
    </span>
  );
}
