"use client";

import type { PriceAlert } from "@/lib/priceAlerts";

const SHOWN = 3;

/** Price alerts that went off, newest first, until dismissed. Tapping one opens its coin. */
export function PriceAlertBanner({ fired, onOpen, onDismiss }: { fired: readonly PriceAlert[]; onOpen: (symbol: string) => void; onDismiss: (id: string) => void }) {
  return (
    <div role="alert" className="pointer-events-none fixed inset-x-2 bottom-9 z-[55] flex flex-col gap-1 sm:left-3 sm:right-auto sm:w-[320px]">
      {fired.slice(0, SHOWN).map((a) => (
        <div key={a.id} data-testid="price-alert-fired" className="num pointer-events-auto flex items-stretch rounded-[3px] border border-alert bg-panel text-[12px]">
          <button
            type="button"
            onClick={() => {
              onDismiss(a.id);
              onOpen(a.symbol);
            }}
            className="min-w-0 flex-1 truncate px-3 py-2.5 text-left text-fg-2 hover:bg-row-hover"
          >
            <span className="font-semibold text-alert">{a.symbol.replace(/_USDT$/, "")}</span> {a.dir === 1 ? "rose to" : "fell to"}{" "}
            <span className="text-fg">{a.text}</span>
          </button>
          <button type="button" aria-label="Dismiss alert" onClick={() => onDismiss(a.id)} className="w-10 border-l border-line text-fg-2 hover:bg-row-hover hover:text-fg">
            ×
          </button>
        </div>
      ))}
      {fired.length > SHOWN && <div className="num self-start rounded-[3px] border border-alert bg-panel px-3 py-1 text-[11px] text-fg-2">+{fired.length - SHOWN} more</div>}
    </div>
  );
}
