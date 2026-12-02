// Resolve the app directory when Electron is launched with flags after the app
// path (e.g. `electron.exe /path/to/apps/laji-editor --disable-gpu`).
// Protocol registration must pass this path, not `process.argv[1]` when it is a flag.

import * as fs from "node:fs";
import * as path from "node:path";

/** Matches electron-builder `win.executableName` and scripts/electron-launch.mjs. */
export const WINDOWS_BRANDED_EXE = "LajiAgent.exe";

/**
 * Dev Windows runs must register `laji-agent://` against LajiAgent.exe, not stock
 * `electron.exe` (browser prompt shows "Electron" and breaks URL handling).
 */
export function resolveWindowsBrandedExecutable(electronExecPath: string): string {
  if (process.platform !== "win32") return electronExecPath;
  if (process.env.NERVE_ELECTRON_UNBRANDED === "1") return electronExecPath;
  const distDir = path.dirname(electronExecPath);
  const branded = path.join(distDir, WINDOWS_BRANDED_EXE);
  try {
    if (!fs.existsSync(branded)) {
      fs.copyFileSync(electronExecPath, branded);
    } else {
      const srcM = fs.statSync(electronExecPath).mtimeMs;
      const dstM = fs.statSync(branded).mtimeMs;
      if (srcM > dstM) fs.copyFileSync(electronExecPath, branded);
    }
    return branded;
  } catch {
    return electronExecPath;
  }
}

export function resolveElectronAppArgvPath(fallback: string): string {
  for (const arg of process.argv.slice(1)) {
    if (arg.startsWith("-")) continue;
    const resolved = path.resolve(arg);
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        if (fs.existsSync(path.join(resolved, "package.json"))) return resolved;
        continue;
      }
      const dir = path.dirname(resolved);
      if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    } catch {
      /* try next argv entry */
    }
  }
  return fallback;
}
