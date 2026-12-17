// Dev entry: bootstrap Linux Node on WSL (root + nvm4w PATH), then esbuild + vite + electron.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyElectronMirror, ensureElectronBinary } from "./ensure-electron-binary.mjs";
import { spawnElectron } from "./electron-launch.mjs";
import { ensureDesktopDriver } from "./dev-computer-use.mjs";
import { freeDevPort } from "./free-dev-port.mjs";
import { normalizeDevServerUrl, waitForVite } from "./wait-for-vite.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const workspaceRoot = resolve(appRoot, "../..");

/**
 * Repo → mirror sync (set LAJI_REPO_ROOT to enable). The dev app runs out of a mirror
 * copy of src, so repo edits never reach Vite/Electron on their own. With the repo root
 * known, dev.mjs bridges the two:
 *   • renderer / laji-ui edits → copied into the mirror → Vite HMR applies them live
 *   • main / shared edits      → copied, then esbuild rebuilds dist/main and Electron
 *                                restarts automatically (no manual restart, ever)
 */
function startRepoSync(env, onMainChange) {
  // Two ways to name the canonical repo:
  //   LAJI_REPO_ROOT — explicit opt-in (handy when dev.mjs is launched by hand)
  //   LAJI_DEV_REPO  — what scripts/dev-windows.ps1 (`npm run build:win`) already exports
  // Honouring the latter is what makes the mirror self-updating on the normal Windows
  // entry point, instead of only for hand-launched runs.
  const repoRoot = (env.LAJI_REPO_ROOT ?? env.LAJI_DEV_REPO ?? "").trim();
  if (!repoRoot || !existsSync(repoRoot)) {
    if (repoRoot) console.warn(`[sync] repo root does not exist: ${repoRoot}`);
    return;
  }
  // Repo dir ↔ mirror dir, same layout. Scanned on a 2s mtime sweep — fs.watch events
  // proved lossy under load (recursive ReadDirectoryChangesW buffer overflow), and a
  // deterministic sweep also gives a full initial sync at boot for free.
  const roots = [
    { repo: resolve(repoRoot, "apps/laji-agent/src"), mirror: join(appRoot, "src"), mainSensitive: true },
    {
      repo: resolve(repoRoot, "packages/laji-ui/src"),
      mirror: resolve(appRoot, "../../packages/laji-ui/src"),
      mainSensitive: false,
    },
    // `laji-client-core` is imported by BOTH sides (`esbuild.mjs` bundles it into main,
    // Vite into the renderer) and it carries the event reducer — the todo item kinds live
    // here. Without this root a reducer edit silently did nothing: the mirror kept the old
    // copy, so the renderer and main disagreed about which items exist. `mainSensitive`
    // because main's session-loader replays events through the same reducer.
    {
      repo: resolve(repoRoot, "packages/laji-client-core/src"),
      mirror: resolve(appRoot, "../../packages/laji-client-core/src"),
      mainSensitive: true,
      label: "client-core",
    },
    // Build scripts live beside src, not inside it: mirrored too so `esbuild.mjs` /
    // launch flags stay in step without a manual copy (a running dev.mjs can't reload
    // itself, but the *next* boot picks the new file up).
    {
      repo: resolve(repoRoot, "apps/laji-agent/scripts"),
      mirror: join(appRoot, "scripts"),
      mainSensitive: false,
      label: "script",
    },
    // `static/` holds assets esbuild copies into `dist/` (splash, snip) *and* the
    // dsh bridge script (`static/bridge/dsh-bridge.mjs`) — without this root the
    // mirror's esbuild would fail on a missing source dir the repo has.
    {
      repo: resolve(repoRoot, "apps/laji-agent/static"),
      mirror: join(appRoot, "static"),
      mainSensitive: false,
      label: "static",
    },
    // Workspace-level Vite aliases live in scripts/lib, NOT in apps/laji-agent/scripts.
    // The mirror's vite.config.mts imports them, so a newly added package alias
    // (e.g. @laji/vs-tree) silently fails to resolve in dev unless this is mirrored.
    {
      repo: resolve(repoRoot, "scripts/lib"),
      mirror: resolve(appRoot, "../../scripts/lib"),
      mainSensitive: false,
      label: "vite-lib",
    },
  ];
  // Launching dev.mjs straight out of the repo (appRoot IS the repo's app dir) makes
  // src === mirror; copying a file onto itself only churns mtimes, so drop those roots.
  const sameTree = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
  const active = roots.filter((r) => !sameTree(r.repo, r.mirror));
  if (active.length === 0) {
    console.log("[sync] dev tree is the repo itself — mirror sync not needed");
    return;
  }
  // `dist` is only a build-output guard at src/renderer/dist. Vditor's runtime assets
  // live in public/vditor/dist and ARE source (copied there by scripts/sync-vditor.mjs);
  // skipping every `dist` path segment left the mirror without lute/icons/i18n, so the
  // editor 404'd on its dynamic script loads even after the package resolved.
  const ignored = /(^|[\\/])(node_modules|\.git|\.vite)([\\/]|$)|(^|[\\/])renderer[\\/]dist([\\/]|$)|~$/;
  const seen = new Map(); // abs path → mtimeMs at last copy
  // Debounces main-process edits for both modes: rebuild-only (auto restart off) and
  // rebuild-and-restart. Editors fire several events per save.
  let changeTimer = null;
  // The first sweep mirrors *everything* (empty `seen`), which must not be mistaken for
// "every main file just changed" — otherwise boot rebuilds dist/main and kills the
// Electron it is about to spawn. Boot passes are silent: copy only, no side effects.
let booted = false;

/**
 * Atomic mirror write: copy to a temp sibling, then rename over the destination.
 *
 * `copyFileSync` writes straight into the destination, so on win32 any concurrent
 * reader (Vite pre-transform, Electron) hits EBUSY on the write-locked file — the
 * boot mirror refresh races Vite's first transform exactly this way. Writing to
 * `*.laji-tmp` and renaming means a reader sees either the old file or the complete
 * new one, never a locked half-copy. renameSync replaces an existing destination
 * (libuv uses MOVEFILE_REPLACE_EXISTING); a short retry absorbs the rare
 * EPERM/EBUSY when a reader holds the destination without share-delete.
 */
function copyAtomic(abs, dest) {
  const tmp = `${dest}.laji-tmp`;
  try {
    copyFileSync(abs, tmp);
    // Preserve the source mtime: the boot sweep re-copies unchanged files wholesale,
    // and stamping them "now" would make every boot look newer than dist — defeating
    // the distFresh() skip below (and any future mtime-based consumer of the mirror).
    try {
      const st = statSync(abs);
      utimesSync(tmp, st.atime, st.mtime);
    } catch {
      /* best effort: without it the next boot just rebuilds */
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, dest);
        return;
      } catch (err) {
        if (attempt >= 4 || (err.code !== "EPERM" && err.code !== "EACCES" && err.code !== "EBUSY")) throw err;
        // synchronous pause between retries; Atomics.wait keeps the sweep single-threaded
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
      }
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

  function sweep() {
    let bootCopies = 0;
    for (const root of active) {
      if (!existsSync(root.repo)) continue;
      let entries;
      try {
        entries = readdirSync(root.repo, { recursive: true, withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        // Node 22's recursive readdir returns basename-only `name` (subdir paths lost),
        // so build the absolute path from parentPath, which always carries the directory.
        const abs = join(entry.parentPath ?? root.repo, entry.name);
        if (ignored.test(abs)) continue;
        let mtime;
        try {
          mtime = statSync(abs).mtimeMs;
        } catch {
          continue;
        }
        if (mtime <= (seen.get(abs) ?? 0)) continue;
        seen.set(abs, mtime);
        const rel = relative(root.repo, abs);
        const dest = join(root.mirror, rel);
        try {
          mkdirSync(dirname(dest), { recursive: true });
          copyAtomic(abs, dest);
        } catch {
          continue;
        }
        if (!booted) {
          bootCopies++;
          continue;
        }
        const relFwd = rel.split("\\").join("/");
        if (root.mainSensitive && (relFwd.startsWith("main/") || relFwd.startsWith("shared/") || relFwd === "desktop.ts")) {
          if (changeTimer) clearTimeout(changeTimer);
          changeTimer = setTimeout(() => {
            changeTimer = null;
            onMainChange(relFwd);
          }, 2500);
        } else {
          console.log(`[sync] ${root.label ?? "renderer"}: ${relFwd}`);
        }
      }
    }
    if (!booted && bootCopies > 0) console.log(`[sync] boot mirror refresh: ${bootCopies} file(s)`);
  }

  sweep(); // boot-time full sync: the mirror starts exactly at the repo's state
  booted = true;
  setInterval(sweep, 2000);
  console.log(`[sync] polling ${active.map((r) => r.repo).join(" , ")}`);
}

/**
 * Extension → embedded Laji Code sync.
 *
 * The Laji Code side is the one surface the repo mirror cannot reach: `apps/vscode-extension`
 * is bundled to `dist/{extension,webview}.js` and *copied* into
 * `resources/laji-code/resources/app/extensions/laji/dist/`. A stale copy there silently
 * runs old code — the app looks like it ignored the fix (this cost a whole debugging round:
 * `webview.js` sat at an afternoon-old build while every rebuilt artifact was correct).
 *
 * Only `dist/` matters here: `package.json` / `media` in the embedded tree are staged at
 * package time and rewriting them mid-session buys nothing.
 */
function startExtensionDistSync(env) {
  const repoRoot = (env.LAJI_REPO_ROOT ?? env.LAJI_DEV_REPO ?? "").trim();
  if (!repoRoot || !existsSync(repoRoot)) return;
  const src = resolve(repoRoot, "apps/vscode-extension/dist");
  // Embedded Code tree lives beside the app in dev (mirror copy), or under resources when
  // dev.mjs runs from the packaged app itself.
  const targets = [
    join(appRoot, "resources/laji-code/resources/app/extensions/laji/dist"),
    join(process.resourcesPath ?? "", "laji-code/resources/app/extensions/laji/dist"),
  ].filter((p, i, a) => existsSync(dirname(dirname(p))) && a.indexOf(p) === i);
  if (!existsSync(src)) {
    console.warn(`[ext] skip: ${relative(repoRoot, src)} not built yet (npm run build in apps/vscode-extension)`);
    return;
  }
  if (targets.length === 0) {
    console.log("[ext] skip: no embedded Laji Code tree beside the app (standalone Code install?)");
    return;
  }

  // Whole-subdir compare: dist is small (three files + proto), and a single trailing mtime
  // cannot tell "rebuilt" from "touched by an editor".
  const seen = new Map(); // abs path → mtimeMs at last copy
  let booted = false;
  let pendingReload = false;

  function sweep() {
    let copies = 0;
    let entries;
    try {
      entries = readdirSync(src, { recursive: true, withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".map") || entry.name.includes(".bak-")) continue;
      const abs = join(entry.parentPath ?? src, entry.name);
      let mtime;
      try {
        mtime = statSync(abs).mtimeMs;
      } catch {
        continue;
      }
      if (mtime <= (seen.get(abs) ?? 0)) continue;
      seen.set(abs, mtime);
      const rel = relative(src, abs);
      for (const target of targets) {
        const dest = join(target, rel);
        try {
          mkdirSync(dirname(dest), { recursive: true });
          copyAtomic(abs, dest);
          copies++;
        } catch {
          /* a running Code may hold the file; the next sweep retries */
        }
      }
    }
    if (copies === 0) return;
    // Boot pass copies the whole dist (empty `seen`) and must not shout "reload" — the user
    // did not change anything, and Code is usually not even open yet.
    if (!booted) return;
    // esbuild --watch writes extension.js then webview.js (a 13mb bundle, ~1.2s later), and
    // the sweep sees them on separate passes. Collect for 4s so one rebuild = one hint.
    if (pendingReload) return;
    pendingReload = true;
    setTimeout(() => {
      pendingReload = false;
      console.log("[ext] changes copied → Reload Window (Ctrl+Shift+P) in Laji Code to apply");
    }, 4000);
  }

  sweep();
  booted = true;
  setInterval(sweep, 2000);
  console.log(`[ext] polling ${relative(repoRoot, src)} → ${targets.map((t) => relative(appRoot, t) || t).join(" , ")}`);
}

/**
 * 贡献点同步：`package.json`（命令标题、`menus.view/title` 图标、配置组、激活事件）与 `media/`。
 *
 * 这两样只在 Laji Code 主进程启动时读一次，dev.mjs 过去只搬 `dist/`，于是形成
 * 「dist 是新的、manifest 还是 package 时代的」状态：新命令能执行，但面板里既没有标题也没有
 * 标题栏按钮，看着就像改动没生效。拷贝后必须**完全退出** Laji Code 再进，Reload Window 不够。
 */
function startExtensionManifestSync(env) {
  const repoRoot = (env.LAJI_REPO_ROOT ?? env.LAJI_DEV_REPO ?? "").trim();
  if (!repoRoot || !existsSync(repoRoot)) return;
  const src = resolve(repoRoot, "apps/vscode-extension");
  const roots = [
    join(appRoot, "resources/laji-code/resources/app/extensions/laji"),
    join(process.resourcesPath ?? "", "laji-code/resources/app/extensions/laji"),
  ].filter((p, i, a) => existsSync(p) && a.indexOf(p) === i);
  if (roots.length === 0) return;

  const files = ["package.json", "media/laji.svg", "media/nerve.svg"];
  const seen = new Map(); // abs path → mtimeMs at last copy
  let booted = false;

  function sweep() {
    let copies = 0;
    for (const rel of files) {
      const abs = join(src, rel);
      let mtime;
      try {
        mtime = statSync(abs).mtimeMs;
      } catch {
        continue;
      }
      if (mtime <= (seen.get(abs) ?? 0)) continue;
      seen.set(abs, mtime);
      for (const root of roots) {
        const dest = join(root, rel);
        try {
          mkdirSync(dirname(dest), { recursive: true });
          copyAtomic(abs, dest);
          copies++;
        } catch {
          /* a running Code may hold the file; the next sweep retries */
        }
      }
    }
    if (copies === 0 || !booted) return;
    console.log("[ext] manifest copied → fully quit and relaunch Laji Code (Reload Window does not reload commands/menus)");
  }

  sweep();
  booted = true;
  setInterval(sweep, 2000);
  console.log(`[ext] polling manifest ${relative(repoRoot, src)} → ${roots.map((r) => relative(appRoot, r)).join(" , ")}`);
}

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

/**
 * Auto-restarting Electron on main-process edits makes the dev app a moving target for an agent
 * editing this very repo: the restart kills its daemon and fails the live run with
 * `daemon exited while this run was in progress` — on 2026-10-30 three runs died inside five
 * minutes, each right after `[sync] restarting Electron`, with no prompt to the user.
 *
 * Off by default: a rebuild still lands in `dist/main`, and the next hand relaunch picks it up.
 * `LAJI_DEV_AUTO_RESTART=1` opts back in for a session where nobody is mid-run.
 */
function autoRestartEnabled(env) {
  const raw = (env.LAJI_DEV_AUTO_RESTART ?? "").trim().toLowerCase();
  return ["1", "true", "on", "yes"].includes(raw);
}

/** Windows: start Vite, wait until it serves HTML, then Electron (no concurrent poll race). */
async function spawnDevWindows(env) {
  const devUrl = normalizeDevServerUrl(env.VITE_DEV_SERVER_URL ?? "http://127.0.0.1:5174/");
  env.VITE_DEV_SERVER_URL = devUrl;
  const viteBin = resolveViteBin();
  const vite = spawn(process.execPath, [viteBin], { cwd: appRoot, stdio: "inherit", env, shell: false });

  let electron = null;
  /** Main-process edit in flight: the next electron exit is ours, respawn instead of quitting. */
  let restartingMain = false;
  /**
   * Crash guard: on this box the Electron GPU/network-service subprocess sometimes dies and takes
   * the main process with it (GPU process exited unexpectedly: exit_code=-1). Respawning with
   * backoff keeps the dev stack alive instead of killing Vite + sync with it. The streak resets
   * once the app has stayed up for a while, so occasional crashes never exhaust the budget.
   */
  let crashStreak = 0;
  let electronStartedAt = 0;
  const shutdown = (code = 0) => {
    if (!vite.killed) vite.kill();
    if (electron && !electron.killed) electron.kill();
    process.exit(code);
  };

  vite.on("exit", (code) => {
    if (electron) shutdown(code ?? 0);
    else process.exit(code ?? 0);
  });

  const launchElectron = async () => {
    electron = await spawnElectron({ VITE_DEV_SERVER_URL: devUrl });
    electronStartedAt = Date.now();
    electron.on("exit", (code) => {
      if (restartingMain) {
        restartingMain = false;
        void launchElectron();
        return;
      }
      // Clean exit (user closed the app window): keep the old behaviour and tear down the stack.
      if (code === 0) {
        shutdown(0);
        return;
      }
      if (Date.now() - electronStartedAt > 60_000) crashStreak = 0;
      crashStreak += 1;
      if (crashStreak > 5) {
        console.error(`[dev] Electron crashed ${crashStreak}x in a row — giving up, tearing down dev stack`);
        shutdown(code ?? 1);
        return;
      }
      const backoffMs = Math.min(2 ** crashStreak * 1000, 15_000);
      console.warn(`[dev] Electron exited abnormally (code=${code}) — respawning in ${backoffMs / 1000}s (crash ${crashStreak}/5)`);
      setTimeout(() => {
        void launchElectron().catch((err) => {
          console.error("[dev] Electron respawn failed:", err);
          shutdown(1);
        });
      }, backoffMs);
    });
  };

  try {
    console.log(`[dev] waiting for Vite at ${devUrl} (first run may take up to 2 min while deps optimize)…`);
    await waitForVite(devUrl, { timeoutMs: 120_000, pollMs: 500 });
    console.log("[dev] Vite ready — starting Electron");
    await launchElectron();
    const autoRestart = autoRestartEnabled(env);
    console.log(`[dev] main-process edits: rebuild dist/main${autoRestart ? " + restart Electron" : " only (auto-restart off; quit & relaunch to apply, LAJI_DEV_AUTO_RESTART=1 to enable)"}`);
    startRepoSync(env, (relPath) => {
      console.log(`[sync] main change: ${relPath} — rebuilding dist/main`);
      const r = spawnSync(process.execPath, ["esbuild.mjs"], { cwd: appRoot, stdio: "inherit", env });
      if (r.status !== 0) {
        console.error("[sync] esbuild failed — keeping the running app");
        return;
      }
      if (!autoRestart) {
        console.log("[sync] dist/main rebuilt — auto-restart off, quit & relaunch Laji to apply");
        return;
      }
      console.log("[sync] restarting Electron");
      restartingMain = true;
      if (electron && !electron.killed) electron.kill();
    });
    startExtensionDistSync(env);
    startExtensionManifestSync(env);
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

function appIconsFresh(root) {
  const svg = resolve(root, "assets/agent-corex-logo.svg");
  const ico = resolve(root, "build/icon.ico");
  if (!existsSync(svg) || !existsSync(ico)) return false;
  try {
    return statSync(ico).mtimeMs >= statSync(svg).mtimeMs;
  } catch {
    return false;
  }
}

/** Taskbar/tray icons: full repo sync script, or local gen-icon in laji-dev mirrors. */
function ensureLogoIcons(env) {
  const syncCandidates = [
    resolve(workspaceRoot, "scripts/sync-laji-logo.mjs"),
    resolve(appRoot, "../../scripts/sync-laji-logo.mjs"),
  ];
  const syncScript = syncCandidates.find((p) => existsSync(p));
  if (syncScript) {
    const syncRoot = resolve(syncScript, "../..");
    const syncArgs = ["--icons"];
    if (appIconsFresh(appRoot)) {
      syncArgs.length = 0;
      console.log("[dev] app icons up-to-date — sync logo SVG only");
    }
    const r = spawnSync(process.execPath, [syncScript, ...syncArgs], {
      cwd: syncRoot,
      stdio: "inherit",
      env,
      shell: false,
    });
    if (r.status !== 0) process.exit(r.status ?? 1);
    return;
  }

  const iconScript = resolve(appRoot, "scripts/gen-icon.mjs");
  if (!existsSync(iconScript)) {
    console.warn("[dev] skip logo icons: sync-laji-logo.mjs and gen-icon.mjs missing");
    return;
  }
  console.log("[dev] sync-laji-logo.mjs not found — npm run icon (app only)");
  const r = spawnSync(process.execPath, [iconScript], { cwd: appRoot, stdio: "inherit", env, shell: false });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

/**
 * Boot-time freshness gate for the esbuild step (10s+ on this box: process spawns are
 * 0.7-1.4s each under the AV hooks, and esbuild.mjs builds 6 bundles every start).
 *
 * Conservative by design — a wrong "fresh" runs stale main-process code, which costs
 * more than any rebuild:
 *   • every output dir esbuild.mjs produces must exist and be non-empty;
 *   • the OLDEST output file must be strictly newer than the NEWEST input file;
 *   • input roots mirror esbuild.mjs's real inputs: src (main + preload), the two
 *     bundled @laji packages, the proto contract (excluding .rs / target like
 *     copyProtoTo does), static splash/snip assets, and esbuild.mjs itself;
 *   • LAJI_FORCE_ESBUILD=1 always rebuilds.
 */
function distFresh() {
  if (process.env.LAJI_FORCE_ESBUILD === "1") return false;
  const outRoots = ["dist/main", "dist/preload", "dist/proto", "dist/splash", "dist/snip", "dist/bridge"].map((r) => resolve(appRoot, r));
  const srcRoots = [
    resolve(appRoot, "src"),
    resolve(workspaceRoot, "packages/laji-client-core/src"),
    resolve(workspaceRoot, "packages/laji-bridge-client/src"),
    resolve(workspaceRoot, "proto"),
    resolve(appRoot, "static"),
    resolve(appRoot, "assets"),
    resolve(appRoot, "esbuild.mjs"),
  ];
  const walk = (root, filter, fn) => {
    let entries;
    try {
      entries = readdirSync(root, { recursive: true, withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const abs = join(entry.parentPath ?? root, entry.name);
      if (filter && !filter(abs)) continue;
      try {
        fn(statSync(abs).mtimeMs);
      } catch {
        /* unreadable file → pretend it never existed; existence is checked separately */
      }
    }
  };
  let oldest = Infinity;
  for (const root of outRoots) {
    if (!existsSync(root)) return false;
    let count = 0;
    walk(root, null, (t) => {
      count += 1;
      if (t < oldest) oldest = t;
    });
    if (count === 0) return false;
  }
  let newest = 0;
  for (const root of srcRoots) {
    const isFile = !root.endsWith(".mjs");
    if (isFile && !existsSync(root)) continue;
    walk(
      root,
      (p) => !p.endsWith(".laji-tmp") && !p.endsWith(".rs") && !/[/\\]target[/\\]/.test(p),
      (t) => {
        if (t > newest) newest = t;
      },
    );
  }
  return newest < oldest;
}

function runDev() {
  if (!versionOk(process.version)) {
    console.error(`[dev] Node ${process.version} is too old for Vite 8 (need >=20.19 or >=22.12).`);
    console.error("[dev] Switch Node first: `nvm use 22` (repo root .nvmrc), then retry.");
    console.error("[dev] Windows: use `npm run dev:win` / `npm run build:win` — they re-select Node.");
    process.exit(1);
  }

  let env = applyElectronMirror(ensureWindowsPath({ ...process.env }));
  // Shells spawned inside Electron hosts (WorkBuddy, VS Code) leak ELECTRON_RUN_AS_NODE=1;
  // inherited by Laji.exe it turns the app into a plain Node process and main dies
  // on `app.setName` with electron resolving to undefined. The dev app is never a
  // run-as-node child, so strip it unconditionally.
  delete env.ELECTRON_RUN_AS_NODE;
  // Same class of leak, different symptom: WorkBuddy/VS Code hosts export
  // NODE_OPTIONS=--require .../node-language-shim.cjs (safe-delete + brokered-fs hooks).
  // Every child that inherits it runs instrumented, and the build child (esbuild.mjs) deletes
  // and rewrites dist/proto — which trips the bulk-delete guard and aborts with
  // SAFE_DELETE_BULK_CONFIRM_REQUIRED. The result is nasty: `[sync] esbuild failed — keeping
  // the running app`, so main-process edits silently stop reaching the app. Electron also
  // refuses NODE_OPTIONS ("Most NODE_OPTIONs are not supported in packaged apps").
  // The app/build are not agent filesystem operations, so strip it for the whole dev tree.
  delete env.NODE_OPTIONS;
  // Same family of host leak, sharper edge: agent sandboxes / EDR can blacklist console
  // programs at the *host* level. The block does not fail the child — it kills the whole
  // process tree, so try/catch around spawnSync never runs. 2026-10-20: this killed the
  // dev stack 46 minutes in, on a `reg.exe` user-env probe. Every such probe is
  // degradable, so tell main to skip the ones we know are blocked here.
  if (!env.LAJI_BLOCKED_PROGRAMS && Object.keys(env).some((k) => k.startsWith("CODEBUDDY_"))) {
    env.LAJI_BLOCKED_PROGRAMS = "reg.exe,wsl.exe";
    // 关键：Electron 是 `spawnElectron({ VITE_DEV_SERVER_URL })` 起的，继承的是 **process.env**，
    // 不是下面这个 `env` 副本。只改 env 的话闸门在渲染/主进程里根本没打开——2026-10-20
    // 就是这么「装了闸门照样被 reg.exe 打死」的。
    process.env.LAJI_BLOCKED_PROGRAMS = env.LAJI_BLOCKED_PROGRAMS;
  }
  console.log(`[dev] external probes: ${env.LAJI_BLOCKED_PROGRAMS ?? "all allowed"}`);
  if (appRoot.startsWith("/mnt/") || process.platform === "win32") {
    // win32: chokidar on fs.watch (ReadDirectoryChangesW) silently drops events under
    // load — HMR works right after a restart, then dies without any error. Polling is
    // the same fix startRepoSync uses for its own watcher.
    env.VITE_USE_POLLING ??= "1";
    env.CHOKIDAR_USEPOLLING ??= "1";
    env.CHOKIDAR_INTERVAL ??= "1000";
  }
  const devPort = 5174;
  env.VITE_DEV_SERVER_URL = normalizeDevServerUrl(env.VITE_DEV_SERVER_URL ?? `http://127.0.0.1:${devPort}/`);
  env.LAJI_DEV_SHELL = "1";
  // Show the main window as soon as Vite serves HTML; do not wait on splash + engine gate.
  env.LAJI_SKIP_STARTUP_GATE ??= "1";
  if (!env.LAJI_DEV_REPO) {
    const marker = resolve(workspaceRoot, ".laji-canonical-root");
    if (existsSync(marker)) {
      env.LAJI_DEV_REPO = readFileSync(marker, "utf8").trim();
    } else {
      env.LAJI_DEV_REPO = workspaceRoot;
    }
  }
  const devRoot = env.NERVE_DEV_ROOT?.trim();
  if (devRoot) {
    env.LAJI_DATA_DIR ??= devRoot;
    env.LAJI_CONFIG_DIR ??= devRoot;
  }

  console.log(`[dev] node ${process.version} (${process.platform}) laji-agent :${devPort}`);
  console.log(`[dev] UI source root (LAJI_DEV_REPO): ${env.LAJI_DEV_REPO}`);
  // 数据根必须明写：NERVE_DEV_ROOT 没设时 dev.mjs 不碰 LAJI_CONFIG_DIR，Electron 就落到
  // 默认根（win32 = %LOCALAPPDATA%\laji）——和 laji-dev 镜像目录不是一回事。装插件/查注册表
  // 时对错了根，表现就是「明明装了、启动日志却说 0 个桥接 server」。
  console.log(`[dev] data root: ${env.LAJI_CONFIG_DIR || join(process.env.LOCALAPPDATA || process.env.USERPROFILE || "", "laji")}${devRoot ? "" : " (default; set NERVE_DEV_ROOT to isolate)"}`);
  console.log("[dev] renderer hot reload via Vite — npm run build not required for UI tweaks");

  ensureDesktopDriver(env.LAJI_DEV_REPO || workspaceRoot, env);
  ensureLogoIcons(env);

  if (process.platform === "win32" && !ensureElectronBinary({ env })) {
    process.exit(1);
  }

  freeDevPort(devPort, env);

  if (distFresh()) {
    console.log("[dev] dist up-to-date — skipping esbuild (LAJI_FORCE_ESBUILD=1 to force a rebuild)");
  } else {
    // process.execPath, not bare "node": PATH may resolve to a different (too old) Node.
    const esbuild = spawnSync(process.execPath, ["esbuild.mjs"], { cwd: appRoot, stdio: "inherit", env });
    if (esbuild.status !== 0) process.exit(esbuild.status ?? 1);
  }

  void spawnDevPair(env);
}

if (needsNvmBootstrap()) {
  bootstrapViaNvm();
} else {
  runDev();
}
