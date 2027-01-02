"use client";

import { useBreakoutTfs, useDataSaver, useMarkets } from "@/hooks/useAppSettings";
import { BREAKOUT_TFS } from "@/lib/breakoutAlerts";
import { MARKET_LABEL, MARKETS, type Market, type MarketMode } from "@/lib/coinId";
import { SettingsRow, SettingsSwitch } from "./SettingsPopover";
import { cx, SegmentedControl } from "./ui/primitives";

const MODES = [
  { value: "all", label: "All" },
  { value: "several", label: "Several" },
  { value: "one", label: "One" },
] as const satisfies ReadonlyArray<{ value: MarketMode; label: string }>;

const CHIP = "inline-flex h-6 items-center rounded-[3px] border px-1.5 text-[10.5px] hover:bg-row-hover";

/** Which exchanges the boards list coins from. */
export function MarketsSection({ down }: { down: readonly Market[] }) {
  const { choice, chosen, setMode, pick } = useMarkets();
  const [saver, setSaver] = useDataSaver();
  return (
    <div data-section="markets" data-testid="markets">
      <SettingsRow label="Coins from" hint="The exchanges the leaderboards list coins from">
        <SegmentedControl label="Exchanges to list coins from" value={choice.mode} onChange={setMode} options={MODES} compact />
      </SettingsRow>
      {choice.mode === "all" ? (
        <p className="px-2.5 pb-1.5 text-[10.5px] leading-[14px] text-fg-3">{MARKETS.map((m) => MARKET_LABEL[m]).join(", ")}</p>
      ) : (
        <div className="flex flex-wrap gap-1 px-2.5 pb-1.5" role="group" aria-label="Exchanges">
          {MARKETS.map((m) => {
            const on = chosen.includes(m);
            return (
              <button
                key={m}
                type="button"
                aria-pressed={on}
                data-testid={`market-${m}`}
                onClick={() => pick(m)}
                className={cx(CHIP, on ? "border-gain bg-gain-tint text-fg" : "border-line text-fg-3")}
              >
                {MARKET_LABEL[m]}
              </button>
            );
          })}
        </div>
      )}
      {down.length > 0 && <p className="px-2.5 pb-1.5 text-[10.5px] leading-[14px] text-alert">Not answering right now: {down.map((m) => MARKET_LABEL[m]).join(", ")}</p>}
      <SettingsRow label="Data saver" hint="Refreshes the leaderboards about once a minute instead of live. An open coin and your price alerts stay live">
        <SettingsSwitch label="Data saver: refresh the leaderboards about once a minute" testId="set-saver" checked={saver} onChange={setSaver} />
      </SettingsRow>
      {saver && <p className="px-2.5 pb-1.5 text-[10.5px] leading-[14px] text-fg-3">Boards refresh about once a minute. An open coin and price alerts stay live.</p>}
    </div>
  );
}

/** Timeframes on which starred coins alert when a candle closes outside a formation. */
export function BreakoutAlertsControl() {
  const { tfs, toggle } = useBreakoutTfs();
  return (
    <div data-testid="breakout-alerts">
      <div className="px-2.5 pt-1.5 text-[9.5px] uppercase tracking-wider text-fg-3">Breakout alerts · starred coins</div>
      <div className="flex h-9 items-center gap-1 px-2.5" role="group" aria-label="Breakout alert timeframes" title="Alert when a candle closes outside a formation. Works while the app is open">
        {BREAKOUT_TFS.map((t) => {
          const on = tfs.includes(t);
          return (
            <button key={t} type="button" aria-pressed={on} data-testid={`breakout-${t}`} onClick={() => toggle(t)} className={cx(CHIP, "num min-w-9 justify-center", on ? "border-gold bg-gold-tint text-gold" : "border-line text-fg-3")}>
              {t}
            </button>
          );
        })}
      </div>
    </div>
  );
}
