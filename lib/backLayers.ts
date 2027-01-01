/**
 * The phone's back button (or gesture) closes what is open on top (settings, then the coin page)
 * instead of leaving the app. Each open layer has one history entry, numbered in its state, so the
 * entry a reload lands on is counted too. The address never changes.
 */
const KEY = "mxLayer";

interface Layer {
  close: () => void;
}

const layers: Layer[] = [];
/** Layer entries behind the current one. */
let depth = 0;
/** Our own history.go() is on its way: it ends with a popstate. */
let moving = false;
let started = false;
let queued = false;

function entryDepth(): number {
  const n = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/** Makes the number of history entries match the number of open layers. */
function settle(): void {
  queued = false;
  if (moving) return;
  while (depth < layers.length) window.history.pushState({ [KEY]: ++depth }, "");
  if (depth > layers.length) {
    moving = true;
    window.history.go(layers.length - depth);
  }
}

function settleSoon(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(settle);
}

function onPopState(): void {
  depth = entryDepth();
  if (moving) moving = false;
  else while (layers.length > depth) layers.pop()!.close();
  settleSoon();
}

/** Call when something opens. Returns what to call once it is closed, however that happened. */
export function openLayer(close: () => void): () => void {
  if (!started) {
    started = true;
    depth = entryDepth();
    window.addEventListener("popstate", onPopState);
  }
  const layer = { close };
  layers.push(layer);
  settleSoon();
  return () => {
    const i = layers.indexOf(layer);
    if (i < 0) return; // closed by the back button: its entry is gone already
    layers.splice(i, 1);
    settleSoon();
  };
}
