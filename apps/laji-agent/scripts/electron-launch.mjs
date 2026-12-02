// Shared Electron launch flags for dev (root/WSL) and static runs.
import { copyFileSync, existsSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyElectronMirror, ensureElectronBinary } from "./ensure-electron-binary.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const appRoot = resolve(here, "..");

/** Matches electron-builder.yml `win.executableName` — dev must use the same image name. */
export const WINDOWS_BRANDED_EXE = "LajiAgent.exe";

/**
 * Windows Task Manager shows the **executable file name**, not package.json productName.
 * Dev runs must not spawn raw `electron.exe` (shows as "Electron"); copy once to the
 * packaged name so dev and release look the same in Process Explorer / 任务管理器.
 * Set NERVE_ELECTRON_UNBRANDED=1 to force stock electron.exe for upstream debugging.
 */
export function resolveWindowsLaunchBinary(electronExePath) {
  if (process.platform !== "win32") return electronExePath;
  if (process.env.NERVE_ELECTRON_UNBRANDED === "1") return electronExePath;
  const distDir = dirname(electronExePath);
  const branded = join(distDir, WINDOWS_BRANDED_EXE);
  try {
    if (!existsSync(branded)) {
      copyFileSync(electronExePath, branded);
    } else {
      const srcM = statSync(electronExePath).mtimeMs;
      const dstM = statSync(branded).mtimeMs;
      if (srcM > dstM) copyFileSync(electronExePath, branded);
    }
    return branded;
  } catch (e) {
    console.warn(`[electron] could not create ${WINDOWS_BRANDED_EXE}: ${e}; using electron.exe`);
    return electronExePath;
  }
}

export function isWsl() {
  return Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || process.env.WSLENV);
}

/** Dev Electron argv: app directory first, then Chromium flags (matches vendor/vscode code.bat). */
export function electronArgv(appPath = appRoot) {
  const flags = [];
  if (process.platform === "linux") {
    if (process.getuid?.() === 0) {
      flags.push("--no-sandbox");
    }
    if (isWsl()) {
      flags.push("--disable-gpu");
    }
  }
  // Windows GPU disable is applied in main/index.ts via app.commandLine.appendSwitch
  // (before app ready). Do not pass --disable-gpu on the CLI: Electron treats the first
  // positional arg as the app directory, and a stale protocol handler with argv[1]=
  // "--disable-gpu" triggers "Unable to find Electron app at …\--disable-gpu".
  return [appPath, ...flags];
}

export async function spawnElectron(extraEnv = {}) {
  if (process.platform === "linux" && process.getuid?.() === 0) {
    console.warn("[electron] running as root: passing --no-sandbox (prefer a non-root user for daily dev).");
  }
  const env = applyElectronMirror({ ...process.env, ...extraEnv });
  // Host shells (WorkBuddy / VS Code extension host) leak ELECTRON_RUN_AS_NODE=1,
  // which degrades Electron into plain Node — `import electron` then yields no `app`
  // and main crashes at app.setName. Always strip it before spawning the GUI.
  delete env.ELECTRON_RUN_AS_NODE;
  // Host shells also export NODE_OPTIONS=--require .../node-language-shim.cjs. Electron ignores
  // unsupported NODE_OPTIONS and logs a scary-looking "Most NODE_OPTIONs are not supported in
  // packaged apps" error on every launch; drop it so the GUI starts clean.
  delete env.NODE_OPTIONS;
  if (!ensureElectronBinary({ env })) {
    process.exit(1);
  }
  console.log("[electron] loading module…");
  const electron = (await import("electron")).default;
  const launchBinary = resolveWindowsLaunchBinary(electron);
  console.log(`[electron] spawning ${launchBinary}`);
  if (extraEnv.VITE_DEV_SERVER_URL == null) {
    delete env.VITE_DEV_SERVER_URL;
  }
  return spawn(launchBinary, electronArgv(), { stdio: "inherit", env });
}
