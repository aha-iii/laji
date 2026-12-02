// Startup splash gate: block the main window until engine responds to Ping.
//
// Packaged installs always use the gate. Windows dev (`build:win` / `dev-windows.ps1`)
// runs from `%LOCALAPPDATA%\\laji-dev\\…` with the same sidecar layout — enable the
// gate there too so users never land in chat while the engine is still starting.
//
// Opt out for fast inner-loop dev: `LAJI_SKIP_STARTUP_GATE=1`.

import { inferDevMirrorRoot } from "./ensure-dev-agent-data-dir";

/** @param packagedInstall true for NSIS/portable builds, false for laji-dev / Vite dev runs. */
export function shouldUseStartupGate(appRoot: string, packagedInstall: boolean): boolean {
  if (process.env.LAJI_SKIP_STARTUP_GATE === "1") return false;
  if (process.env.LAJI_STARTUP_GATE === "1") return true;
  if (packagedInstall) return true;
  return inferDevMirrorRoot(appRoot) !== null;
}
