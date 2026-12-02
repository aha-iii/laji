// Dev entry: bootstrap Linux Node on WSL (root + nvm4w PATH), then esbuild + vite + electron.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyElectronMirror, ensureElectronBinary } from "./ensure-electron-binary.mjs";
import { spawnElectron } from "./electron-launch.mjs";
import { freeDevPort } from "./free-dev-port.mjs";
import { normalizeDevServerUrl, waitForVite } from "./wait-for-vite.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const workspaceRoot = resolve(appRoot, "../..");

/** IDE / nvm4w terminals sometimes omit System32; concurrently then fails with spawn cmd.exe ENOENT. */
function ensureWindowsPath(env) {
  if (process.platform !== "win32") return env;
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const extras = [
    join(systemRoot, "System32"),
    systemRoot,
    join(systemRoot, "System32", "Wbem"),
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
  ];
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "Path";
  const parts = (env[pathKey] ?? "").split(";").filter(Boolean);
  env[pathKey] = [...extras, ...parts].filter((v, i, a) => a.indexOf(v) === i).join(";");
  env.ComSpec ??= join(systemRoot, "System32", "cmd.exe");
  return env;
}

function resolveViteBin() {
  const candidates = [
    resolve(workspaceRoot, "node_modules/vite/bin/vite.js"),
    resolve(appRoot, "node_modules/vite/bin/vite.js"),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    console.error("[dev] vite CLI not found; run npm ci in the workspace root.");
    process.exit(1);
  }
  return found;
}

function resolveConcurrentlyBin() {
  return resolve(workspaceRoot, "node_modules/concurrently/dist/bin/index.js");
}

/** Windows: start Vite, wait until it serves HTML, then Electron (no concurrent poll race). */
async function spawnDevWindows(env) {
  const devUrl = normalizeDevServerUrl(env.VITE_DEV_SERVER_URL ?? "http://127.0.0.1:5173/");
  env.VITE_DEV_SERVER_URL = devUrl;
  const viteBin = resolveViteBin();
  const vite = spawn(process.execPath, [viteBin], { cwd: appRoot, stdio: "inherit", env, shell: false });

  let electron = null;
  const shutdown = (code = 0) => {
    if (!vite.killed) vite.kill();
    if (electron && !electron.killed) electron.kill();
    process.exit(code);
  };

  vite.on("exit", (code) => {
    if (electron) shutdown(code ?? 0);
    else process.exit(code ?? 0);
  });

  try {
    console.log(`[dev] waiting for Vite at ${devUrl} (first run may take up to 2 min while deps optimize)…`);
    await waitForVite(devUrl, { timeoutMs: 120_000, pollMs: 500 });
    console.log("[dev] Vite ready — starting Electron");
    electron = await spawnElectron({ VITE_DEV_SERVER_URL: devUrl });
    electron.on("exit", (code) => shutdown(code ?? 0));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    shutdown(1);
  }
}

/** Linux/WSL: concurrently runs vite and the electron waiter in parallel. */
function spawnDevUnix(env) {
  const concurrentlyBin = resolveConcurrentlyBin();
  const child = spawn(
    process.execPath,
    [concurrentlyBin, "-k", "-n", "vite,electron", "vite", "node scripts/wait-and-run-electron.mjs"],
    { cwd: appRoot, stdio: "inherit", env, shell: false },
  );
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

async function spawnDevPair(env) {
  if (process.platform === "win32") {
    await spawnDevWindows(env);
    return;
  }
  spawnDevUnix(env);
}

function parseVersion(version) {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  return { major, minor };
}

function versionOk(version) {
  const { major, minor } = parseVersion(version);
  if (major > 22) return true;
  if (major === 22 && minor >= 12) return true;
  if (major === 20 && minor >= 19) return true;
  if (major === 21) return true;
  return false;
}

function nvmShCandidates() {
  const home = process.env.HOME ?? "";
  return [
    process.env.NVM_DIR ? resolve(process.env.NVM_DIR, "nvm.sh") : "",
    home ? resolve(home, ".nvm/nvm.sh") : "",
    "/home/lucongming/.nvm/nvm.sh",
  ].filter((p) => p && existsSync(p));
}

function isWslSession() {
  return Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || process.env.WSLENV);
}

function needsNvmBootstrap() {
  if (process.env.NERVE_DEV_BOOTSTRAPPED === "1") return false;

  // Windows node.exe invoked from WSL (PATH mixes nvm4w); Linux node_modules need Linux node.
  if (process.platform === "win32" && isWslSession()) {
    return nvmShCandidates().length > 0;
  }

  if (process.platform !== "linux" || !isWslSession()) return false;

  const execPath = process.execPath.replace(/\\/g, "/");
  if (execPath.includes("/.nvm/versions/node/")) return false;
  if (!versionOk(process.version)) return true;
  if (execPath.includes("nvm4w") || execPath.toLowerCase().endsWith("node.exe")) return true;
  return nvmShCandidates().length > 0 && !execPath.includes("/.nvm/");
}

function bootstrapViaNvm() {
  const nvmSh = nvmShCandidates()[0];
  if (!nvmSh) {
    console.error("[dev] WSL: need Linux Node >=20.19 (nvm not found under $HOME or /home/lucongming).");
    console.error("  Install: curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash");
    console.error("  Or run as user lucongming: su - lucongming");
    process.exit(1);
  }
  const inner = `
    set -euo pipefail
    unset npm_config_prefix
    unset PREFIX 2>/dev/null || true
    source "${nvmSh}"
    nvm use 22 >/dev/null 2>&1 || nvm use 20 >/dev/null 2>&1 || true
    export NERVE_DEV_BOOTSTRAPPED=1
    cd "${appRoot}"
    exec node scripts/dev.mjs
  `;
  const r = spawnSync("bash", ["-lc", inner], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

function runDev() {
  if (!versionOk(process.version)) {
    console.error(`[dev] Node ${process.version} is too old for Vite 8 (need >=20.19 or >=22.12).`);
    process.exit(1);
  }

  let env = applyElectronMirror(ensureWindowsPath({ ...process.env }));
  if (appRoot.startsWith("/mnt/")) {
    env.VITE_USE_POLLING ??= "1";
    env.CHOKIDAR_USEPOLLING ??= "1";
    env.CHOKIDAR_INTERVAL ??= "1000";
  }
  const devPort = 5175;
  env.VITE_DEV_SERVER_URL = normalizeDevServerUrl(env.VITE_DEV_SERVER_URL ?? `http://127.0.0.1:${devPort}/`);
  if (!env.LAJI_DEV_REPO) {
    env.LAJI_DEV_REPO = workspaceRoot;
  }

  console.log(`[dev] node ${process.version} (${process.platform}) laji-editor :${devPort}`);

  if (process.platform === "win32" && !ensureElectronBinary({ env })) {
    process.exit(1);
  }

  freeDevPort(devPort, env);

  const esbuild = spawnSync("node", ["esbuild.mjs"], { cwd: appRoot, stdio: "inherit", env });
  if (esbuild.status !== 0) process.exit(esbuild.status ?? 1);

  void spawnDevPair(env);
}

if (needsNvmBootstrap()) {
  bootstrapViaNvm();
} else {
  runDev();
}
