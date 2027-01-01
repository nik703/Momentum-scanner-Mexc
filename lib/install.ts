import { useSyncExternalStore } from "react";
import { INSTALL_EVENT } from "./installScript";

/** Chrome's offer to install the app (not in TypeScript's DOM types). */
interface InstallPrompt extends Event {
  prompt(): Promise<unknown>;
}
declare global {
  interface Window {
    __installPrompt?: InstallPrompt | null;
  }
}

/** "ready": the browser can install it now. "ios": only by hand, from the Share menu. */
export type InstallState = "ready" | "ios" | null;

function installState(): InstallState {
  if (window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone) return null;
  if (window.__installPrompt) return "ready";
  // iPads call themselves Macs.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? "ios" : null;
}

function subscribe(fn: () => void): () => void {
  window.addEventListener(INSTALL_EVENT, fn);
  return () => window.removeEventListener(INSTALL_EVENT, fn);
}

export function useInstall(): InstallState {
  return useSyncExternalStore(subscribe, installState, () => null);
}

export function install(): void {
  const p = window.__installPrompt;
  if (!p) return;
  window.__installPrompt = null; // an offer works once; Chrome makes a new one if it was declined
  window.dispatchEvent(new Event(INSTALL_EVENT));
  void p.prompt().catch(() => {});
}
