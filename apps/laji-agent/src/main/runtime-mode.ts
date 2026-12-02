// Distinguish **packaged install** from **dev shell** when Electron reports
// `app.isPackaged=true` (branded `LajiAgent.exe` copy in dev is still unpackaged).

import { app } from "electron";

import { inferDevMirrorRoot } from "./ensure-dev-agent-data-dir";

/** True for NSIS/portable builds; false for laji-dev mirror and Vite dev server runs. */
export function isPackagedInstall(appRoot: string): boolean {
  if (process.env.VITE_DEV_SERVER_URL?.trim()) return false;
  if (process.env.LAJI_DEV_SHELL === "1" || process.env.LAJI_DEV_SHELL === "true") return false;
  if (inferDevMirrorRoot(appRoot) !== null) return false;
  return app.isPackaged;
}

/** Developer menu IPC (reload, DevTools, logs). */
export function developerFeaturesEnabled(appRoot: string): boolean {
  if (process.env.LAJI_FORCE_DEV_MENU === "1") return true;
  return !isPackagedInstall(appRoot);
}
