"use client";

import { useBigMoveSweep, useMarketMood, useSeasonalThemes } from "@/hooks/useAppSettings";
import { SettingsRow, SettingsSwitch } from "./SettingsPopover";

export function FunSection() {
  const [season, setSeason] = useSeasonalThemes();
  const [mood, setMood] = useMarketMood();
  const [sweep, setSweep] = useBigMoveSweep();
  return (
    <>
      <div className="px-2.5 pt-1 text-[9.5px] uppercase tracking-wider text-fg-3">Little extras</div>
      <SettingsRow label="Seasonal themes" hint="Winter, Easter and Halloween decorations on the main page">
        <SettingsSwitch label="Seasonal themes" testId="set-season" checked={season} onChange={setSeason} />
      </SettingsRow>
      <SettingsRow label="Market mood" hint="One word in the status bar for how the whole market is moving">
        <SettingsSwitch label="Market mood" testId="set-mood" checked={mood} onChange={setMood} />
      </SettingsRow>
      <SettingsRow label="Big move shimmer" hint="A gold sweep over a row when its coin passes +10%">
        <SettingsSwitch label="Big move shimmer" testId="set-sweep" checked={sweep} onChange={setSweep} />
      </SettingsRow>
    </>
  );
}
