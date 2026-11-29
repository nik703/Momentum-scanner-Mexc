import type { SocketStatus } from "./reconnectingSocket.ts";
import { SOURCE_IDS, type SourceId } from "./liqSources.ts";

/** "idle" = no drawer open, or the source is switched off. */
export type SourceStatus = SocketStatus | "idle";

export interface SourceStatusSnapshot {
  /** True while a Contract Inspection Drawer feed is running. */
  active: boolean;
  status: Readonly<Record<SourceId, SourceStatus>>;
  notes: Readonly<Partial<Record<SourceId, string>>>;
}

const idle = Object.fromEntries(SOURCE_IDS.map((id) => [id, "idle"])) as Record<SourceId, SourceStatus>;
const IDLE: SourceStatusSnapshot = { active: false, status: idle, notes: {} };

let snap: SourceStatusSnapshot = IDLE;
const listeners = new Set<() => void>();

/**
 * App-wide connection status of the cross-exchange sources, published by the drawer's active
 * LiquidationFeed and read by both Settings cogs (main page + drawer) for their status dots.
 */
export const sourceStatusStore = {
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  getSnapshot: (): SourceStatusSnapshot => snap,
  getServerSnapshot: (): SourceStatusSnapshot => IDLE,
  publish(next: SourceStatusSnapshot) {
    snap = next;
    for (const l of listeners) l();
  },
  reset() {
    if (snap === IDLE) return;
    snap = IDLE;
    for (const l of listeners) l();
  },
};
