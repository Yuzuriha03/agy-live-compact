import {
  changeControls as change, readControls as read, type SessionControls,
} from "../upstream/penro-controls.js";
import { withShadowDirectory } from "./dsh-shadow.js";
import type { LiveCompactSettings } from "../types.js";

export { controlSnapshot } from "../upstream/penro-controls.js";

export function readControls(key: string, shadowDir: string): SessionControls {
  const value = withShadowDirectory(shadowDir, () => read(key));
  // The upstream reader always supplies a preset property for a stored
  // record, including an inherited preset. Its missing-file defaults must
  // still allow the AGY profile's freeze/enable settings to take effect.
  if (value.enabled && !value.frozen && !Object.hasOwn(value, "preset")) return {};
  return value;
}

export function changeControls(key: string, settings: LiveCompactSettings, action: string, preset?: string) {
  const { shadowDir } = settings;
  const before = readControls(key, shadowDir);
  const state = {
    key, shadowDir, preset: before.preset,
    enabled: before.enabled ?? settings.enabled, frozen: before.frozen ?? settings.frozen,
  };
  withShadowDirectory(shadowDir, () => change(state, null, action, preset));
  // Only an unchanged preset is a no-op. Other repeated commands also
  // revoke any grant issued since the previous command.
  if (action !== "preset" || state.preset !== before.preset) return state;
}
