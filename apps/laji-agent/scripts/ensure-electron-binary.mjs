// Ensure the platform Electron binary exists before `import("electron")`.
// Without ELECTRON_MIRROR, postinstall/download often hangs on GitHub from CN networks.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const workspaceRoot = resolve(appRoot, "../..");

/** Default npmmirror when GitHub releases are slow or blocked (override with ELECTRON_MIRROR). */
export const DEFAULT_ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/";

export function applyElectronMirror(env) {
  if (!env.ELECTRON_MIRROR?.trim()) {
    env.ELECTRON_MIRROR = DEFAULT_ELECTRON_MIRROR;
  }
  // electron/index.js re-runs install.js via spawnSync and only inherits `process.env`.
  process.env.ELECTRON_MIRROR = env.ELECTRON_MIRROR;
  return env;
}

function resolveElectronPackageRoot(cwd) {
  const candidates = [
    resolve(workspaceRoot, "node_modules/electron"),
    resolve(appRoot, "node_modules/electron"),
  ];
  for (const root of candidates) {
    if (existsSync(join(root, "package.json"))) return root;
  }
  return candidates[0];
}

function electronExePath(electronRoot) {
  // macOS 解压出来是 .app 包，可执行文件不在 dist/ 根上。
  if (process.platform === "darwin") {
    return join(electronRoot, "dist", "Electron.app", "Contents", "MacOS", "Electron");
  }
  const name = process.platform === "win32" ? "electron.exe" : "electron";
  return join(electronRoot, "dist", name);
}

/**
 * Run electron/install.js when the binary is missing (or force=true).
 * Returns false when install.js fails.
 */
export function ensureElectronBinary(options = {}) {
  const { cwd = workspaceRoot, force = false, env = applyElectronMirror({ ...process.env }) } = options;
  const electronRoot = resolveElectronPackageRoot(cwd);
  const installJs = join(electronRoot, "install.js");
  const exe = electronExePath(electronRoot);

  if (!existsSync(installJs)) {
    console.error(`[electron] missing ${installJs}; run npm ci in the workspace root first.`);
    return false;
  }

  if (!force && existsSync(exe)) {
    return true;
  }

  if (!existsSync(exe)) {
    console.log(`[electron] binary missing at ${exe}`);
  }
  console.log(`[electron] installing via ${installJs} (mirror: ${env.ELECTRON_MIRROR})`);

  const r = spawnSync(process.execPath, [installJs], { cwd, env, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`[electron] install.js failed (exit ${r.status ?? "signal"})`);
    return false;
  }
  if (!existsSync(exe)) {
    console.error(`[electron] install finished but ${exe} is still missing`);
    return false;
  }
  console.log(`[electron] ready: ${exe}`);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const ok = ensureElectronBinary();
  process.exit(ok ? 0 : 1);
}
