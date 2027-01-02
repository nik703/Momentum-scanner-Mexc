"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  clampLeaderboardLimit,
  LEADERBOARD_MAX,
  LEADERBOARD_MIN,
  useAudioVolume,
  useFeedSources,
  useLeaderboardLimit,
} from "@/hooks/useAppSettings";
import { unlockAudio } from "@/lib/audio";
import { openLayer } from "@/lib/backLayers";
import { SOURCES, SOURCE_IDS, type SourceId } from "@/lib/liqSources";
import { sourceStatusStore, type SourceStatus } from "@/lib/sourceStatus";
import { CopyButton } from "./CopyButton";
import { cx } from "./ui/primitives";

const OPEN_EVENT = "mx:open-settings";

/** Source repository (`git remote get-url origin`), linked at the foot of every settings cog. */
export const REPO_URL = "https://github.com/nik703/Momentum-scanner-Mexc";
/** The author's own Ethereum address (also Base, Polygon and other EVM networks). */
const ETH_ADDRESS = "0x04a13b381517e8754b6e21bcd6dd8122829f210b";
const REPO_PATH = REPO_URL.replace(/^https:\/\//, "");

/**
 * Opens a SettingsPopover by its testId from elsewhere in the UI (e.g. the drawer's
 * "Sources (n/8)" button), optionally scrolling a section of the panel into view.
 */
export function openSettings(testId: string, section?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { testId, section } }));
}

function CogIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.3">
      <circle cx="8" cy="8" r="2.1" />
      <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.15 1.15M11.45 11.45l1.15 1.15M3.4 12.6l1.15-1.15M11.45 4.55l1.15-1.15" />
      <circle cx="8" cy="8" r="4.6" />
    </svg>
  );
}

/**
 * Top-right settings cog: a 28×28 trigger with a 256px panel anchored to its right edge.
 *
 * Dismissal is layered. Click outside closes it. Escape closes the popover FIRST: a
 * capture-phase window listener runs before the app's bubble-phase Escape handler (which closes
 * the Contract Inspection Drawer) and stops the event there, so the drawer stays open. A second
 * Escape then reaches the drawer. A field with an unsaved edit (data-unsaved) comes before both:
 * its Escape only reverts the edit. The cog's panel ends with the source-repository link and the ETH address.
 */
export function SettingsPopover({
  label,
  children,
  testId,
  icon,
  align = "right",
}: {
  label: string;
  children: ReactNode;
  testId: string;
  /** Instead of the cog; the panel then has no repository link or ETH address. */
  icon?: ReactNode;
  /** "left": the panel hangs from the left edge of the nearest positioned ancestor. */
  align?: "right" | "left";
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [focusSection, setFocusSection] = useState<string | null>(null);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ testId?: string; section?: string }>).detail;
      if (d?.testId !== testId) return;
      setOpen(true);
      setFocusSection(d.section ?? null);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, [testId]);

  useEffect(() => {
    if (!open || !focusSection) return;
    const el = panelRef.current?.querySelector<HTMLElement>(`[data-section="${focusSection}"]`);
    el?.scrollIntoView({ block: "nearest" });
    el?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [open, focusSection]);

  // Blur first: closing unmounts a focused field without a blur event, which would lose its edit.
  const dismiss = useCallback(() => {
    const el = document.activeElement;
    if (el instanceof HTMLElement && panelRef.current?.contains(el)) el.blur();
    setOpen(false);
  }, []);
  useEffect(() => (open ? openLayer(dismiss) : undefined), [open, dismiss]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.target instanceof Element && e.target.hasAttribute("data-unsaved")) return; // the field reverts itself
      e.preventDefault();
      e.stopPropagation(); // keep the drawer open; this Escape belongs to the popover
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current || !(e.target instanceof Node) || rootRef.current.contains(e.target)) return;
      dismiss();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [open, dismiss]);

  return (
    <div ref={rootRef} className={cx("shrink-0", align === "right" && "relative")} data-testid={testId}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid={`${testId}-trigger`}
        onClick={() => setOpen((v) => !v)}
        className={cx(
          "inline-flex h-7 w-7 items-center justify-center rounded-[3px] border border-line transition-colors",
          open ? "bg-row-hover text-fg" : "text-fg-2 hover:text-fg",
        )}
      >
        {icon ?? <CogIcon />}
      </button>
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={label}
          data-testid={`${testId}-panel`}
          // Capped to the viewport (the drawer cog holds ~20 rows) and scrollable inside.
          className={cx(
            "num absolute top-full z-[60] mt-1 max-h-[calc(100dvh-96px)] w-[256px] overflow-y-auto overscroll-contain rounded-[3px] border border-line bg-panel py-1 text-[11.5px] tabular-nums",
            align === "left" ? "left-0" : "right-0",
          )}
        >
          {children}
          {!icon && <div className="flex items-baseline gap-2 px-2.5 pb-0.5 pt-1.5" data-section="repo">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={`${REPO_PATH} (opens in a new tab)`}
              data-testid={`${testId}-github`}
              className="font-mono text-[11px] tabular-nums text-fg-3 hover:text-fg hover:underline"
            >
              GitHub <span aria-hidden>↗</span>
              <span className="sr-only"> repository {REPO_PATH} (opens in a new tab)</span>
            </a>
            <span className="num text-[10px] text-fg-3" data-testid={`${testId}-version`}>
              v{process.env.NEXT_PUBLIC_APP_VERSION}
            </span>
          </div>}
          {!icon && <div className="flex h-6 items-center gap-2 px-2.5 text-[10px] text-fg-3" data-section="eth">
            <span>ETH</span>
            <span title={ETH_ADDRESS}>{ETH_ADDRESS.slice(0, 10)}…{ETH_ADDRESS.slice(-10)}</span>
            <span className="-mr-1.5 ml-auto flex">
              <CopyButton text={ETH_ADDRESS} what="Ethereum address" testId={`${testId}-copy-eth`} />
            </span>
          </div>}
        </div>
      )}
    </div>
  );
}

/** One 32px settings row: a label on the left, a control on the right. */
export function SettingsRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex h-8 items-center justify-between gap-2 px-2.5" title={hint}>
      <span className="truncate text-fg-2">{label}</span>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

export function SettingsDivider() {
  return <div aria-hidden className="my-1 h-px bg-line" />;
}

/** ON/OFF switch used inside the settings panel. */
export function SettingsSwitch({
  checked,
  onChange,
  label,
  testId,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  testId: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      className="inline-flex h-6 items-center gap-1.5 rounded-[3px] border border-line px-1.5 text-[10.5px] font-medium uppercase hover:bg-row-hover"
    >
      <span
        aria-hidden
        className={cx(
          "relative inline-flex h-3 w-5 shrink-0 items-center rounded-full border",
          checked ? "border-gain bg-gain-tint" : "border-line-strong bg-canvas",
        )}
      >
        <span
          className={cx(
            "absolute h-1.5 w-1.5 rounded-full transition-transform",
            checked ? "translate-x-2.5 bg-gain" : "translate-x-0.5 bg-fg-3",
          )}
        />
      </span>
      <span className={cx("w-[3ch] text-left", checked ? "text-fg" : "text-fg-3")}>{checked ? "ON" : "OFF"}</span>
    </button>
  );
}

/** Small inline action button (Test / Long / Short). */
export function SettingsAction({
  children,
  onClick,
  label,
  testId,
  tone,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
  testId: string;
  tone?: "liq-long" | "liq-short";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid={testId}
      className={cx(
        "inline-flex h-6 items-center rounded-[3px] border border-line px-1.5 text-[10.5px] font-medium uppercase hover:bg-row-hover",
        tone === "liq-long" ? "text-liq-long" : tone === "liq-short" ? "text-liq-short" : "text-fg-2 hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

function SpeakerIcon({ muted }: { muted: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M2.5 6v4h2.6L8.5 13V3L5.1 6z" fill="currentColor" stroke="none" />
      {muted ? (
        <path d="M10.5 6l3.5 4M14 6l-3.5 4" strokeLinecap="round" />
      ) : (
        <>
          <path d="M10.6 5.8a3 3 0 0 1 0 4.4" strokeLinecap="round" />
          <path d="M12.3 4.2a5.3 5.3 0 0 1 0 7.6" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

/**
 * Shared 0–100 alert volume: mute/unmute button (remembers the previous level), range slider,
 * and live numeric readout. Both cogs render this same control against the same persisted
 * state, so they always agree.
 */
export function VolumeControl({ testIdPrefix = "volume" }: { testIdPrefix?: string }) {
  const { volume, setVolume, toggleMute } = useAudioVolume();
  const muted = volume === 0;
  return (
    <div className="flex h-8 items-center gap-2 px-2.5" data-testid={`${testIdPrefix}-control`}>
      <button
        type="button"
        onClick={() => {
          toggleMute();
          if (muted) void unlockAudio(); // unmuting is a user gesture: unlock audio too
        }}
        aria-label={muted ? "Unmute alerts" : "Mute alerts"}
        aria-pressed={muted}
        title={muted ? "Unmute (restore previous volume)" : "Mute"}
        data-testid={`${testIdPrefix}-mute`}
        className={cx(
          "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[3px] border border-line hover:bg-row-hover",
          muted ? "text-fg-3" : "text-fg",
        )}
      >
        <SpeakerIcon muted={muted} />
      </button>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={volume}
        onChange={(e) => {
          const v = Number(e.target.value);
          setVolume(v);
          if (v > 0) void unlockAudio(); // a drag is a user gesture
        }}
        aria-label="Alert volume"
        aria-valuetext={muted ? "Muted" : `${volume} percent`}
        data-testid={`${testIdPrefix}-slider`}
        className="h-1 min-w-0 flex-1 cursor-pointer accent-gain"
      />
      <span className="w-7 text-right font-mono text-[11px] tabular-nums text-fg" data-testid={`${testIdPrefix}-readout`} aria-hidden>
        {volume}
      </span>
    </div>
  );
}

const LIMIT_PRESETS = [20, 35, 50] as const;

/**
 * "Leaderboard rows (20-50)": a typed count plus 20 / 35 / 50 quick-sets. Typing is free while
 * focused (nothing is applied per keystroke); Enter or blur parses, clamps to 20..50 and persists
 * (mexc_leaderboard_limit). Unparseable input reverts to the current value. Escape
 * reverts an edit and keeps the popover open; with nothing to revert it closes the popover.
 */
export function LeaderboardRowsControl({ testIdPrefix = "lb-rows" }: { testIdPrefix?: string }) {
  const [limit, setLimit] = useLeaderboardLimit();
  const [draft, setDraft] = useState<string | null>(null); // non-null only while editing
  const unsaved = draft !== null && draft !== String(limit);
  const inputId = useId();
  const commit = (raw: string) => {
    const v = clampLeaderboardLimit(raw, limit);
    if (v !== limit) setLimit(v);
    setDraft(null);
    return v;
  };
  return (
    <div data-section="leaderboard-rows" data-testid={`${testIdPrefix}-control`}>
      <label htmlFor={inputId} className="block px-2.5 pt-1.5 text-[9.5px] uppercase tracking-wider text-fg-3">
        Leaderboard rows ({LEADERBOARD_MIN}-{LEADERBOARD_MAX})
      </label>
      <div className="flex h-9 items-center gap-1.5 px-2.5">
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={LEADERBOARD_MIN}
          max={LEADERBOARD_MAX}
          step={1}
          value={draft ?? String(limit)}
          onFocus={(e) => {
            setDraft(String(limit));
            e.currentTarget.select();
          }}
          onChange={(e) => setDraft(e.target.value.slice(0, 6))}
          onBlur={(e) => commit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const v = commit(e.currentTarget.value);
              setDraft(String(v)); // stay in edit mode, showing the clamped value
            } else if (e.key === "Escape" && unsaved) {
              e.preventDefault();
              e.stopPropagation(); // revert the edit; a second Escape closes the popover
              e.nativeEvent.stopImmediatePropagation();
              setDraft(String(limit));
            }
          }}
          aria-describedby={`${inputId}-hint`}
          data-unsaved={unsaved || undefined}
          data-testid={`${testIdPrefix}-input`}
          className="h-7 w-16 rounded-[3px] border border-line bg-canvas px-1.5 text-right font-mono text-xs tabular-nums text-fg outline-none focus:border-line-strong [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <div className="flex items-center gap-1" role="group" aria-label="Quick set leaderboard rows">
          {LIMIT_PRESETS.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={limit === n}
              aria-label={`Show ${n} rows`}
              data-testid={`${testIdPrefix}-preset-${n}`}
              onClick={() => {
                setLimit(n);
                setDraft(null);
              }}
              className={cx(
                "inline-flex h-6 min-w-[1.9rem] items-center justify-center rounded-[3px] border px-1 font-mono text-[10.5px] tabular-nums hover:bg-row-hover",
                limit === n ? "border-line-strong text-fg" : "border-line text-fg-3",
              )}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      <p id={`${inputId}-hint`} className="sr-only">
        Rows shown in both Top Gainers and Top Losers. Press Enter or leave the field to apply.
      </p>
    </div>
  );
}

const DOT: Record<SourceStatus, string> = {
  open: "bg-gain",
  connecting: "bg-alert",
  reconnecting: "bg-alert",
  error: "bg-loss",
  closed: "bg-fg-3",
  idle: "bg-fg-3",
};

const STATUS_TEXT: Record<SourceStatus, string> = {
  open: "connected",
  connecting: "connecting",
  reconnecting: "reconnecting",
  error: "error",
  closed: "not streaming",
  idle: "idle",
};

/**
 * "Liquidation Sources (n/8)": All / None, one switch per cross-exchange source and a live connection dot
 * (green connected, amber connecting, muted idle/off) while a drawer feed is running. Rendered in
 * both cogs against the same persisted set (mexc_liq_sources_v3), so they always agree.
 */
export function DataSourcesSection({ testIdPrefix }: { testIdPrefix: string }) {
  const { enabled, isOn, toggle, setAll, setNone } = useFeedSources();
  const live = useSyncExternalStore(sourceStatusStore.subscribe, sourceStatusStore.getSnapshot, sourceStatusStore.getServerSnapshot);
  return (
    <div data-section="sources" data-testid={`${testIdPrefix}-sources`}>
      <div className="flex h-8 items-center justify-between gap-2 px-2.5">
        <span className="whitespace-nowrap text-[9.5px] uppercase tracking-wider text-fg-3" data-testid={`${testIdPrefix}-sources-count`}>
          Liquidation Sources ({enabled.length}/{SOURCE_IDS.length})
        </span>
        <div className="flex items-center gap-1">
          <SettingsAction label="Enable all liquidation sources" testId={`${testIdPrefix}-sources-all`} onClick={setAll}>
            All
          </SettingsAction>
          <SettingsAction label="Disable all liquidation sources" testId={`${testIdPrefix}-sources-none`} onClick={setNone}>
            None
          </SettingsAction>
        </div>
      </div>
      <div className="max-h-[172px] overflow-y-auto overscroll-contain border-y border-line" role="group" aria-label="Liquidation sources">
        {SOURCES.map((src) => {
          const on = isOn(src.id);
          const st: SourceStatus = on && live.active ? live.status[src.id] : "idle";
          const note = on ? live.notes[src.id] : undefined;
          const title = `${src.label}: ${on ? STATUS_TEXT[st] : "off"}${note ? ` (${note})` : ""}`;
          return (
            <div key={src.id} className="flex h-7 items-center justify-between gap-2 px-2.5" title={title}>
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  data-testid={`${testIdPrefix}-source-dot-${src.id}`}
                  data-status={on ? st : "off"}
                  className={cx("h-1.5 w-1.5 shrink-0", on ? DOT[st] : "bg-line-strong", on && (st === "connecting" || st === "reconnecting") && "blink")}
                />
                <span className={cx("truncate", on ? "text-fg-2" : "text-fg-3")}>{src.label}</span>
              </span>
              <SettingsSwitch
                label={`${src.label} liquidation source`}
                testId={`${testIdPrefix}-source-${src.id}`}
                checked={on}
                onChange={(v) => toggle(src.id as SourceId, v)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
