// Shared Electron launch flags for dev (root/WSL) and static runs.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyElectronMirror, ensureElectronBinary } from "./ensure-electron-binary.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const appRoot = resolve(here, "..");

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
  // Windows: GPU via appendSwitch in main; never pass --disable-gpu on the CLI (see laji-agent).
  return [appPath, ...flags];
}

export async function spawnElectron(extraEnv = {}) {
  if (process.platform === "linux" && process.getuid?.() === 0) {
    console.warn("[electron] running as root: passing --no-sandbox (prefer a non-root user for daily dev).");
  }
  const env = applyElectronMirror({ ...process.env, ...extraEnv });
  if (!ensureElectronBinary({ env })) {
    process.exit(1);
  }
  console.log("[electron] loading module…");
  const electron = (await import("electron")).default;
  console.log(`[electron] spawning ${electron}`);
  if (extraEnv.VITE_DEV_SERVER_URL == null) {
    delete env.VITE_DEV_SERVER_URL;
  }
  return spawn(electron, electronArgv(), { stdio: "inherit", env });
}
