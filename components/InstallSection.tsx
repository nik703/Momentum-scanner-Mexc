"use client";

import { install, useInstall } from "@/lib/install";
import { SettingsAction, SettingsDivider, SettingsRow } from "./SettingsPopover";

/** Only there when the app can be installed and isn't yet. */
export function InstallSection() {
  const state = useInstall();
  if (!state) return null;
  return (
    <>
      <SettingsDivider />
      {state === "ready" ? (
        <SettingsRow label="Install app" hint="Adds Momentum to your home screen or apps">
          <SettingsAction label="Install Momentum" testId="install-app" onClick={install}>
            Install
          </SettingsAction>
        </SettingsRow>
      ) : (
        <p className="px-2.5 py-1 leading-snug text-fg-2" data-testid="install-hint">
          To install: tap Share, then <span className="text-fg">Add to Home Screen</span>
        </p>
      )}
    </>
  );
}
