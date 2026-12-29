import { AsyncLocalStorage } from "node:async_hooks";
import { resolveSpineHome } from "../config/settings.js";

// Upstream modules ask their host for a root without passing a session.
// An AGY process may serve several profiles, including overlapping tool calls.
const directories = new AsyncLocalStorage<string | undefined>();

export function withShadowDirectory<T>(directory: string | undefined, run: () => T): T {
  return directories.run(directory?.trim() ? directory : undefined, run);
}

export function shadowDirectory() {
  return directories.getStore() ?? resolveSpineHome();
}

export {
  appendCutUsage, directoryIdentity, drainRewrite, ensureShadowDirIdentity,
  readCutUsage, sessionDir, shadowDirLocked, shadowFileIdentity, tightenCreatedShadow,
} from "../upstream/shadow.js";
