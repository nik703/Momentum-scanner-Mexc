"use client";

import { useRef, type MouseEvent } from "react";
import { TIMEFRAMES, type Timeframe } from "@/lib/types";
import { InstallSection } from "./InstallSection";
import { FunSection } from "./FunSection";
import { LoadingLine } from "./LoadingLine";
import { ContractLookup } from "./ContractLookup";
import { themeOptions, type Theme } from "@/hooks/useAppSettings";
import type { Market } from "@/lib/coinId";
import { BreakoutAlertsControl, MarketsSection } from "./MarketsSection";
import { DataSourcesSection, LeaderboardRowsControl, SettingsAction, SettingsDivider, SettingsPopover, SettingsRow, VolumeControl } from "./SettingsPopover";
import { cx, Kbd, SegmentedControl } from "./ui/primitives";

export const MIN_VOLUMES = ["0", "1000000", "5000000", "25000000"] as const;
export type MinVolume = (typeof MIN_VOLUMES)[number];
const MIN_VOL_OPTS = [
  { value: "0", label: "All" },
  { value: "1000000", label: ">$1M" },
  { value: "5000000", label: ">$5M" },
  { value: "25000000", label: ">$25M" },
] as const satisfies ReadonlyArray<{ value: MinVolume; label: string }>;

export { type Theme };

interface Props {
  timeframe: Timeframe;
  onTimeframe: (tf: Timeframe) => void;
  minVolume: MinVolume;
  onMinVolume: (v: MinVolume) => void;
  /** Hide contracts whose volume % (for the active timeframe) is negative. */
  positiveVolOnly: boolean;
  onPositiveVolOnly: (v: boolean) => void;
  /** Show only contracts inside an unbroken chart formation on the active timeframe. */
  formationsOnly: boolean;
  onFormationsOnly: (v: boolean) => void;
  /** The watchlist panel above the boards. */
  watchlist: boolean;
  onWatchlist: (v: boolean) => void;
  /** Chosen exchanges that aren't answering. */
  down: readonly Market[];
  /** Leaderboard data / the formation scan is on its way: a thin line under the bar. */
  loading: boolean;
  scanning: boolean;
  query: string;
  onQuery: (q: string) => void;
  theme: Theme;
  onTheme: (t: Theme) => void;
  onTestPing: () => void;
  onOpenContract: (symbol: string) => void;
  /** Single-coin focus mode (drawer open): the lookup doesn't refresh a list it already has. */
  focused: boolean;
  /** A coin page has the right half of the page. */
  split: boolean;
}

function VolumeFilter(p: Pick<Props, "minVolume" | "onMinVolume">) {
  return (
    <div className="flex items-center gap-1.5">
      {/* Phones need the room, so the filters and toggles stay on one row. */}
      <span className="hidden whitespace-nowrap text-[10px] font-medium uppercase tracking-wider text-fg-3 sm:inline">24h Vol</span>
      <SegmentedControl label="Minimum 24h volume" value={p.minVolume} onChange={p.onMinVolume} options={MIN_VOL_OPTS} mono />
    </div>
  );
}

const TOGGLE = "num inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[3px] border px-2 text-[11.5px] font-medium transition-colors";
const TOGGLE_OFF = "border-line text-fg-2 hover:text-fg";

function FilterToggles(p: Pick<Props, "positiveVolOnly" | "onPositiveVolOnly" | "formationsOnly" | "onFormationsOnly" | "watchlist" | "onWatchlist">) {
  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        aria-pressed={p.watchlist}
        aria-label="Watchlist"
        title="Show your starred coins above the leaderboards"
        data-testid="watchlist-toggle"
        onClick={() => p.onWatchlist(!p.watchlist)}
        className={cx(TOGGLE, p.watchlist ? "border-gold bg-gold-tint text-gold" : TOGGLE_OFF)}
      >
        ★<span className="ml-1 hidden xl:inline">WATCHLIST</span>
      </button>
      <button
        type="button"
        aria-pressed={p.formationsOnly}
        aria-label="Only coins in a chart formation"
        title="Show only contracts inside a wedge, triangle, channel or range on the current timeframe that hasn't broken out"
        data-testid="formations-only"
        onClick={() => p.onFormationsOnly(!p.formationsOnly)}
        className={cx(TOGGLE, p.formationsOnly ? "border-gold bg-gold-tint text-gold" : TOGGLE_OFF)}
      >
        FORM
      </button>
      <button
        type="button"
        aria-pressed={p.positiveVolOnly}
        aria-label="Hide negative volume %"
        title="Hide contracts with a negative volume % on the current timeframe"
        data-testid="positive-vol"
        onClick={() => p.onPositiveVolOnly(!p.positiveVolOnly)}
        className={cx(TOGGLE, p.positiveVolOnly ? "border-gain bg-gain-tint text-gain" : TOGGLE_OFF)}
      >
        +VOL %
      </button>
    </div>
  );
}

const SECRET_TAPS = 5;
const SECRET_TAP_GAP_MS = 600;

export function TerminalHeader(p: Props) {
  const taps = useRef({ n: 0, at: 0 });
  const onLogoTap = (e: MouseEvent) => {
    const t = taps.current;
    t.n = e.timeStamp - t.at < SECRET_TAP_GAP_MS ? t.n + 1 : 1;
    t.at = e.timeStamp;
    if (t.n < SECRET_TAPS) return;
    t.n = 0;
    p.onTheme(p.theme === "terminal" ? "dark" : "terminal");
  };
  return (
    <>
      <header className="sticky top-0 z-30 flex h-[44px] sm:z-50 items-center gap-2 border-b border-line bg-panel px-2 sm:gap-3 sm:px-3">
        {/* Five quick taps switch to the terminal look and back. Not announced: it's a secret. */}
        <div className="-my-2 -ml-2 flex shrink-0 select-none items-center gap-2 py-2 pl-2" data-testid="logo" onClick={onLogoTap}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden className="text-gain">
            <path d="M2 11.5l3.5-3.5 2.5 2.5L14 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          <h1 className="num hidden text-[12px] font-semibold uppercase tracking-wider sm:block">
            MEXC<span className="text-fg-3">/</span>Momentum
          </h1>
        </div>

        <span aria-hidden className="hidden h-5 w-px bg-line sm:block" />

        <div className="flex items-center gap-1.5">
          <SegmentedControl
            label="Timeframe"
            value={p.timeframe}
            onChange={p.onTimeframe}
            mono
            options={TIMEFRAMES.map((t, i) => ({ value: t, label: t, hint: `${t} window (key ${i + 1})` }))}
          />
          <span className="hidden items-center gap-0.5 xl:flex">
            <Kbd>1</Kbd>
            <Kbd>2</Kbd>
            <Kbd>3</Kbd>
          </span>
        </div>

        <div className="hidden items-center gap-3 lg:flex">
          <VolumeFilter {...p} />
          <FilterToggles {...p} />
        </div>

        {/* One lookup at every width: it fills the gap between the timeframe and the cog. */}
        <ContractLookup
          query={p.query}
          onQuery={p.onQuery}
          onOpenContract={p.onOpenContract}
          focused={p.focused}
          menuAlign="right"
          className="min-w-0 flex-1 lg:w-52 lg:flex-none"
        />

        <div className="ml-auto flex shrink-0 items-center">
          {/* Theme, alert volume, leaderboard rows and the drawer's data sources live in the cog; live filters stay in the bar. */}
          <SettingsPopover label="Scanner settings" testId="main-settings">
            <SettingsRow label="Theme" hint="Shortcut: T">
              <SegmentedControl
                label="Theme"
                value={p.theme}
                onChange={p.onTheme}
                options={themeOptions(p.theme)}
                compact
              />
            </SettingsRow>
            <SettingsDivider />
            <div className="px-2.5 pt-1 text-[9.5px] uppercase tracking-wider text-fg-3">Alert volume · Top 10 entry ping</div>
            <VolumeControl />
            <SettingsRow label="Preview" hint="Chime when a contract enters the Top 10 from outside the Top 15">
              <SettingsAction label="Play test chime (also unlocks browser audio)" testId="test-ping" onClick={p.onTestPing}>
                Test
              </SettingsAction>
            </SettingsRow>
            <SettingsDivider />
            <BreakoutAlertsControl />
            <SettingsDivider />
            <MarketsSection down={p.down} />
            <SettingsDivider />
            <LeaderboardRowsControl />
            <SettingsDivider />
            <FunSection />
            <SettingsDivider />
            <DataSourcesSection testIdPrefix="main-src" />
            <InstallSection />
          </SettingsPopover>
        </div>
        <LoadingLine
          active={p.loading || p.scanning}
          label={p.loading ? "Loading leaderboards" : "Scanning for formations"}
          tone={p.scanning && !p.loading ? "gold" : "gain"}
        />
      </header>

      {/* Below lg the volume filters move to a secondary toolbar so the top bar stays 44px tall.
          Both bars stack above the startup overlay (z-[22]), so they work while the boards load. */}
      <div className={cx("relative z-[25] flex flex-wrap items-center gap-2 border-b border-line bg-panel px-2 py-1.5 sm:px-3 lg:hidden", p.split && "mr-[50%]")}>
        <VolumeFilter {...p} />
        <div className="ml-auto flex">
          <FilterToggles {...p} />
        </div>
      </div>
    </>
  );
}
