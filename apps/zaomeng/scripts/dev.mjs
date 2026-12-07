// Dev entry (macOS / Linux / Windows): bundle main + preload, start the Vite
// dev server, wait until it serves, then launch Electron against it.
// Kept self-contained for the standalone Zaomeng client; no shared dev helpers.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import http from "node:http";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const workspaceRoot = resolve(appRoot, "../..");
const PORT = 5176;
const DEV_URL = `http://127.0.0.1:${PORT}/`;

const require = createRequire(import.meta.url);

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

function waitForVite(url, timeoutMs = 120_000, pollMs = 500) {
  return new Promise((resolveWait, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(url, { timeout: 2_000 }, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 400) resolveWait();
        else if (Date.now() - started > timeoutMs) reject(new Error("vite timeout"));
        else setTimeout(tick, pollMs);
      });
      req.on("error", () => {
        if (Date.now() - started > timeoutMs) reject(new Error("vite timeout"));
        else setTimeout(tick, pollMs);
      });
      req.on("timeout", () => req.destroy());
    };
    tick();
  });
}

function resolveElectronPath() {
  const candidates = [
    resolve(workspaceRoot, "node_modules/electron"),
    resolve(appRoot, "node_modules/electron"),
  ];
  const root = candidates.find((p) => existsSync(resolve(p, "package.json")));
  if (!root) {
    console.error("[dev] electron package not found; run npm ci in the workspace root.");
    process.exit(1);
  }
  return require(resolve(root, "index.js"));
}

async function main() {
  const env = { ...process.env, VITE_DEV_SERVER_URL: DEV_URL, LAJI_DEV_REPO: workspaceRoot };

  const esbuild = spawnSync("node", ["esbuild.mjs"], { cwd: appRoot, stdio: "inherit", env });
  if (esbuild.status !== 0) process.exit(esbuild.status ?? 1);

  const vite = spawn(process.execPath, [resolveViteBin()], { cwd: appRoot, stdio: "inherit", env, shell: false });

  let electron = null;
  const shutdown = (code = 0) => {
    if (!vite.killed) vite.kill();
    if (electron && !electron.killed) electron.kill();
    process.exit(code);
  };

  vite.on("exit", (code) => shutdown(code ?? 0));

  try {
    console.log(`[dev] waiting for Vite at ${DEV_URL}…`);
    await waitForVite(DEV_URL);
    console.log("[dev] Vite ready — starting Electron");
    const electronPath = resolveElectronPath();
    electron = spawn(electronPath, [appRoot], { stdio: "inherit", env });
    electron.on("exit", (code) => shutdown(code ?? 0));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    shutdown(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
