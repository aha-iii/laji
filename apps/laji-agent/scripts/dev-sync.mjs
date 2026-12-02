// Repo → dev-mirror sync daemon.
//
// The dev app runs out of %LOCALAPPDATA%\laji-dev (its own copy of src), so edits made
// in the repo never reach the running Vite/Electron on their own. This watcher closes
// that gap:
//   • renderer / laji-ui edits  → copied into the mirror → Vite HMR picks them up (no restart)
//   • main / shared edits       → copied, then the dev stack is restarted (dev.mjs rebuilds
//                                 dist/main from the mirror src at startup)
//
// Run: node scripts/dev-sync.mjs   (started detached by the dev workflow; logs to
// %LOCALAPPDATA%\laji-dev\dev-sync.log)

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, watch } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

const LAJI_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const MIRROR = process.env.LAJI_DEV_MIRROR ?? join(process.env.LOCALAPPDATA ?? "", "laji-dev");
const MIRROR_APP = join(MIRROR, "apps", "laji-agent");
const LOG_FILE = join(MIRROR, "dev-sync.log");

if (!existsSync(MIRROR_APP)) {
  console.error(`[sync] mirror not found: ${MIRROR_APP}`);
  process.exit(1);
}

/** Repo source root → mirror source root. */
const ROOTS = [
  { repo: join(LAJI_ROOT, "apps", "laji-agent", "src"), mirror: join(MIRROR_APP, "src"), mainSensitive: true },
  { repo: join(LAJI_ROOT, "packages", "laji-ui", "src"), mirror: join(MIRROR, "packages", "laji-ui", "src"), mainSensitive: false },
];

const IGNORED = /(^|[\\/])(node_modules|dist|\.git|\.vite)([\\/]|$)|\.(tmp|swp|log)$|~$/;

function log(...args) {
  const line = `[sync ${new Date().toISOString().slice(11, 19)}] ${args.join(" ")}`;
  // Detached (hidden) processes have no valid stdout — writing there throws and
  // would kill the daemon, so stdout is best-effort and the file is the record.
  try {
    console.log(line);
  } catch {
    // no console attached
  }
  try {
    appendFileSync(LOG_FILE, `${line}\n`, "utf8");
  } catch {
    // Logging must never take the watcher down.
  }
}

// A detached daemon must survive any stray error instead of exiting silently.
process.on("uncaughtException", (err) => log(`uncaught: ${err instanceof Error ? err.message : err}`));
process.on("unhandledRejection", (err) => log(`unhandled: ${err instanceof Error ? err.message : err}`));

/** Copy one repo file into the mirror, preserving its relative path. */
async function syncFile(root, absPath) {
  const rel = relative(root.repo, absPath);
  if (rel.startsWith("..") || IGNORED.test(absPath)) return false;
  const dest = join(root.mirror, rel);
  try {
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(absPath, dest);
    return true;
  } catch (err) {
    log(`copy failed ${rel}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/** A main-process edit needs the dev stack restarted (Electron cannot hot-reload main). */
function isMainSensitive(root, absPath) {
  if (!root.mainSensitive) return false;
  const rel = relative(root.repo, absPath).split(sep).join("/");
  return rel.startsWith("src/main/") || rel.startsWith("src/shared/") || rel === "src/desktop.ts";
}

/** `node scripts/dev.mjs` processes, found by command line so WorkBuddy's own node trees stay untouched. */
function devPids() {
  const ps = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*scripts/dev.mjs*' } | Select-Object -ExpandProperty ProcessId",
    ],
    { encoding: "utf8" },
  );
  return (ps.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
}

let restarting = false;
function restartDevStack(reason) {
  if (restarting) return;
  restarting = true;
  log(`restarting dev stack (${reason})`);
  try {
    for (const pid of devPids()) {
      spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore" });
    }
    // The Electron window may outlive dev.mjs (crash path) — take it down too.
    spawnSync("taskkill", ["/IM", "LajiAgent.exe", "/F"], { stdio: "ignore" });
    const start = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Start-Process -FilePath "${process.execPath}" -ArgumentList "apps/laji-agent/scripts/dev.mjs" -WorkingDirectory "${MIRROR}" -WindowStyle Minimized`,
      ],
      { detached: true, stdio: "ignore" },
    );
    start.unref();
    log("dev stack relaunched — waiting for Vite");
  } catch (err) {
    log(`restart failed: ${err instanceof Error ? err.message : err}`);
  } finally {
    // Give the new stack time to boot before another restart can fire.
    setTimeout(() => {
      restarting = false;
    }, 20_000);
  }
}

/** Debounced main-process restart: editors emit several events per save. */
let restartTimer = null;
function scheduleRestart(reason) {
  if (restartTimer !== null) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartDevStack(reason);
  }, 1200);
}

for (const root of ROOTS) {
  if (!existsSync(root.repo)) {
    log(`skip missing root ${root.repo}`);
    continue;
  }
  const watcher = watch(root.repo, { recursive: true }, (_event, filename) => {
    if (filename === null) return;
    const abs = join(root.repo, filename);
    if (IGNORED.test(abs)) return;
    void syncFile(root, abs).then((copied) => {
      if (!copied) return;
      if (isMainSensitive(root, abs)) {
        scheduleRestart(`main change: ${relative(root.repo, abs)}`);
      } else {
        log(`renderer sync: ${relative(root.repo, abs)}`);
      }
    });
  });
  watcher.on("error", (err) => log(`watch error on ${root.repo}: ${err.message}`));
  log(`watching ${root.repo}`);
}

log(`mirror: ${MIRROR}`);
