"use client";

import { useState } from "react";
import { useChartFormationsSetting, useFormationHighlightsSetting, useLiqOverlaySetting, useMacdSetting, useOverlays } from "@/hooks/useAppSettings";
import { clampOverlayField, MANY_INDICATORS, OVERLAYS, type OverlayId } from "@/lib/indicators";
import { SettingsDivider, SettingsPopover, SettingsRow, SettingsSwitch } from "./SettingsPopover";

function IndicatorIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.5 11.5l3.5-5 3 3.5 3-6 3.5 4" />
      <path d="M1.5 14h13" strokeOpacity="0.5" />
    </svg>
  );
}

const DOTS: Record<OverlayId, readonly string[]> = { ema: ["bg-ind-a", "bg-ind-b"], sma: ["bg-ind-c", "bg-fg"], bb: ["bg-fg-2"] };

function NumberField({ id, index, value, onSet }: { id: OverlayId; index: number; value: number; onSet: (v: number) => void }) {
  const f = OVERLAYS[id].fields[index];
  const [draft, setDraft] = useState<string | null>(null);
  const unsaved = draft !== null && draft !== String(value);
  const commit = (raw: string) => {
    const x = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(x)) onSet(clampOverlayField(id, index, x));
    setDraft(null);
  };
  return (
    <label className="flex items-center gap-1 text-[10.5px] text-fg-3">
      {DOTS[id][index] && <span aria-hidden className={`h-1.5 w-1.5 ${DOTS[id][index]}`} />}
      {f.name}
      <input
        type="number"
        inputMode={f.step < 1 ? "decimal" : "numeric"}
        min={f.min}
        max={f.max}
        step={f.step}
        value={draft ?? String(value)}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value.slice(0, 6))}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(e.currentTarget.value);
          else if (e.key === "Escape" && unsaved) {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setDraft(null);
          }
        }}
        data-unsaved={unsaved || undefined}
        data-testid={`ind-${id}-${index}`}
        className="h-6 w-11 rounded-[3px] border border-line bg-canvas px-1 text-right font-mono text-[11px] tabular-nums text-fg outline-none focus:border-line-strong [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
    </label>
  );
}

/** The chart's indicator button: one switch each. Lengths show up once an indicator is on. */
export function IndicatorsPanel() {
  const overlays = useOverlays();
  const [macd, setMacd] = useMacdSetting();
  const [formations, setFormations] = useChartFormationsSetting();
  const [liqs, setLiqs] = useLiqOverlaySetting();
  const [highlights, setHighlights] = useFormationHighlightsSetting();
  const count = Object.keys(overlays.active).length + [macd, formations, liqs].filter(Boolean).length;
  return (
    <SettingsPopover label="Indicators" testId="indicators" icon={<IndicatorIcon />} align="left">
      {(Object.keys(OVERLAYS) as OverlayId[]).map((id) => {
        const on = overlays.active[id];
        return (
          <div key={id}>
            <SettingsRow label={OVERLAYS[id].label} hint="1M and longer">
              <SettingsSwitch label={OVERLAYS[id].label} testId={`set-${id}`} checked={on !== undefined} onChange={(v) => overlays.toggle(id, v)} />
            </SettingsRow>
            {on && (
              <div className="flex h-7 items-center justify-end gap-3 px-2.5 pb-1">
                {on.map((v, i) => (
                  <NumberField key={i} id={id} index={i} value={v} onSet={(x) => overlays.setParams(id, on.map((old, j) => (j === i ? x : old)))} />
                ))}
              </div>
            )}
          </div>
        );
      })}
      <SettingsRow label="MACD" hint="MACD histogram (12, 26, 9) under the volume bars, with regular and hidden divergences. 1M and longer">
        <SettingsSwitch label="MACD" testId="set-macd" checked={macd} onChange={setMacd} />
      </SettingsRow>
      <SettingsRow label="Formations" hint="Detected wedge / triangle / channel rails and the bias-weighted breakout estimate">
        <SettingsSwitch label="Chart formations" testId="set-formations" checked={formations} onChange={setFormations} />
      </SettingsRow>
      <SettingsRow label="Liquidation bars" hint="Liquidations over the volume bars (purple = longs, yellow = shorts)">
        <SettingsSwitch label="Liquidation bars" testId="set-liq-overlay" checked={liqs} onChange={setLiqs} />
      </SettingsRow>
      {count >= MANY_INDICATORS && (
        <p role="status" data-testid="many-indicators" className="px-2.5 py-1 text-[11px] leading-[15px] text-loss">
          Too many indicators can clutter the chart and give conflicting signals.
        </p>
      )}
      <SettingsDivider />
      <SettingsRow label="Gold timeframe buttons" hint="Timeframe buttons turn gold where price is inside a formation, with a faded glow where it has broken out">
        <SettingsSwitch label="Gold timeframe buttons" testId="set-formation-highlights" checked={highlights} onChange={setHighlights} />
      </SettingsRow>
    </SettingsPopover>
  );
}
