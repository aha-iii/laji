// Laji data directory resolution (daemon config, skills, built-in Workbench).
// Kept free of `vscode` imports so unit tests can import it without mocks.
//
// The root itself is defined once in `@laji/client-core/shared/laji-assets` (same
// function the Agent main process uses) — this module only adds the VS Code specific
// Workbench paths on top of it.

import * as os from "node:os";
import * as path from "node:path";

import { lajiRoot } from "@laji/client-core/shared/laji-assets";

/** Subdirectory under Laji data root for the default scratch workspace. */
export const WORKBENCH_DIR_NAME = "workbench";
export const WORKBENCH_DISPLAY_NAME = "Workbench";

/** Laji daemon / skills data root (`%LOCALAPPDATA%/laji` on Windows). */
export function lajiDataRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return lajiRoot(env, platform, home);
}

export function workbenchRootPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(lajiDataRoot(env, platform, home), WORKBENCH_DIR_NAME);
}
