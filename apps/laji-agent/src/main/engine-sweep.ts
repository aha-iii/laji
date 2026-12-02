// Reclaim private-engine runtime dirs left behind by a desktop instance that died
// without stopping its daemon.
//
// Why leftovers exist
// -------------------
// In private-engine mode (the default; see `daemon.ts`) an instance pins its
// daemon endpoint to `%TEMP%/laji-engine-<pid>/laji/daemon.endpoint`, so only the
// process named by that directory can ever reach it. `laji daemon start` spawns
// `laji serve` **detached on purpose** (the engine must outlive the CLI that
// launched it), so an instance that is force-killed, crashes, or quits while Laji
// Code is attached leaves that child running:
//
//   laji.exe serve   ← parent gone, endpoint unreachable by anyone, forever
//
// Nothing reuses it either: the next instance allocates a *new* pid-named
// directory, so the orphan is invisible to endpoint discovery. They accumulate
// one per abnormal exit, each holding an engine, a model connection and a
// multi-GB index DB open. Worse than the memory: a stale engine answering on a
// recycled pid makes "did my change take effect?" unanswerable.
//
// What this module does
// ---------------------
// At startup, scan `%TEMP%/laji-engine-*` and dismantle the directories whose
// *owning process is gone*. `laji-engine-<pid>` is created exclusively by this app
// (`allocatePrivateEngineRuntimeDir`), so no other tool's engine can be touched;
// a directory whose owner still lives is always left alone (that also covers a
// pid that got recycled by an unrelated process — conservative by design).
//
// Two guards keep a working setup intact:
// - The caller skips the sweep while a Laji Code workbench runs: Code is launched
//   with `LAJI_ENDPOINT_FILE` pointing into the instance that started it, and the
//   quit path deliberately leaves that engine up for it (`retainIf`).
// - The daemon gets a gRPC shutdown first, and is force-killed only when that
//   fails *and* its image is confirmed to be `laji` (never kill a recycled pid).

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { DaemonClient } from "@laji/client-core/daemon/client";
import { probeEndpoint } from "@laji/client-core/daemon/lifecycle";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  ENDPOINT_FILE_NAME,
  LEGACY_SOCKET_NAME,
  discoverEndpoint,
  endpointDisplay,
  readEndpointFile,
} from "@laji/client-core/daemon/socket";
import type { Discovered } from "@laji/client-core/daemon/socket";

import { isPidAlive } from "./laji-code-process";

const execFileAsync = promisify(execFile);

/** Root name of a private-engine runtime dir; mirrors `allocatePrivateEngineRuntimeDir`. */
export const ENGINE_DIR_PREFIX = "laji-engine-";
const ENGINE_DIR_RE = /^laji-engine-(\d+)$/;
/** Engine images we are allowed to force-kill. */
const LAJI_IMAGE_RE = /^laji(\.exe)?$/i;
/** Linux `USER_HZ`; the unit of `/proc/<pid>/stat` starttime. */
const UNIX_CLK_TCK = 100;

/** A directory this young may still belong to an instance that is coming up. */
const DEFAULT_MIN_AGE_MS = 10_000;
/**
 * Slack when comparing a candidate owner's start time with the runtime dir's
 * creation time. The dir is created moments after the owning process starts, so
 * a genuine owner is always *earlier*; the margin only absorbs clock granularity.
 */
const OWNER_START_SLACK_MS = 60_000;
/** Raw TCP connect probe budget: a dead daemon refuses instantly, a wedged one times out. */
const PROBE_TIMEOUT_MS = 2_000;
/** Budget for the graceful shutdown RPC before falling back to a kill. */
const GRACEFUL_STOP_TIMEOUT_MS = 5_000;
/** How long to wait for a stopped daemon to actually disappear. */
export const EXIT_WAIT_MS = 3_000;
const EXIT_POLL_MS = 150;

/** How an orphan daemon was taken down. */
export type OrphanStop = "already-gone" | "graceful" | "killed" | "left-running";

export interface OrphanEngine {
  /** `<tmp>/laji-engine-<ownerPid>`. */
  dir: string;
  /** Process named by the directory; the sweep only acts when it is gone. */
  ownerPid: number;
  /** PID recorded in the endpoint file; 0 when there was none. */
  daemonPid: number;
  /** Display form of the endpoint (`tcp://127.0.0.1:53211`), or `""`. */
  endpoint: string;
  /** Directory and endpoint files are gone. */
  removed: boolean;
  stopped: OrphanStop;
}

export interface EngineSweepReport {
  /** `laji-engine-*` directories seen. */
  scanned: number;
  reclaimed: OrphanEngine[];
  /** Directories deliberately left alone, with the reason. */
  kept: string[];
  /** Directories that should have been reclaimed but could not be. */
  failed: string[];
}

/** A daemon process known to be unreachable (currently: the one a recycled pid left behind). */
export interface StaleEngineProcess {
  pid: number;
  label: string;
}

export interface EngineSweepOptions {
  log: Logger;
  /** Protobuf root for the shutdown RPC (`DaemonClient.protoRootFor`); without it only kills are used. */
  protoRoot?: string;
  /** Directory holding `laji-engine-<pid>` roots; defaults to `os.tmpdir()`. */
  tmpDir?: string;
  selfPid?: number;
  minAgeMs?: number;
  /** Extra daemon processes to stop even though they have no reclaimable directory. */
  alsoStop?: readonly StaleEngineProcess[];
  /** Injected in tests. */
  isAlive?: (pid: number) => boolean;
  /** Wall-clock start of `pid` in ms since the epoch; `null` when unknown. */
  processStartMs?: (pid: number) => Promise<number | null>;
  imageName?: (pid: number) => Promise<string | null>;
  stopGracefully?: (found: Discovered, protoRoot: string) => Promise<boolean>;
  terminate?: (pid: number) => void;
  now?: () => number;
}

/**
 * Remove the endpoint files a *previous* process with our pid left in `runtimeRoot`.
 *
 * Windows recycles pids, and `%TEMP%` survives reboots, so a fresh instance can
 * inherit a `laji-engine-<pid>` directory that still holds a live endpoint. Left
 * in place, `laji daemon start` sees "daemon already running", the instance adopts
 * a stale engine (stale config, stale environment — exactly the class of bug that
 * is hardest to diagnose) and never spawns its own. Reading the pid here lets the
 * caller hand the leftover process to {@link sweepOrphanEngines}.
 */
export function takeStaleOwnEndpoint(runtimeRoot: string, log: Logger): StaleEngineProcess | null {
  const runtimeDir = path.join(runtimeRoot, "laji");
  const endpointFile = path.join(runtimeDir, ENDPOINT_FILE_NAME);
  if (!fs.existsSync(endpointFile)) return null;

  let pid = 0;
  try {
    pid = readEndpointFile(endpointFile)?.pid ?? 0;
  } catch (e) {
    log.warn(`stale endpoint ${endpointFile} unreadable (${describe(e)}); discarding it`);
  }
  log.warn(
    `private engine runtime ${runtimeRoot} held an endpoint from an earlier process (daemon pid ${pid}); discarding it`,
  );
  unlinkQuiet(endpointFile, log);
  unlinkQuiet(path.join(runtimeDir, LEGACY_SOCKET_NAME), log);
  if (pid <= 0) return null;
  return { pid, label: `${path.basename(runtimeRoot)} (recycled pid)` };
}

/**
 * Dismantle every `laji-engine-<pid>` directory whose owner is gone.
 *
 * Never throws: a failure to clean up one directory is reported and the remaining
 * ones are still processed, because keeping startup alive matters more.
 */
export async function sweepOrphanEngines(opts: EngineSweepOptions): Promise<EngineSweepReport> {
  const log = opts.log;
  const selfPid = opts.selfPid ?? process.pid;
  const isAlive = opts.isAlive ?? isPidAlive;
  const now = opts.now ?? Date.now;
  const minAgeMs = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const report: EngineSweepReport = { scanned: 0, reclaimed: [], kept: [], failed: [] };

  const probeStart = opts.processStartMs ?? defaultProcessStartMs;
  const startCache = new Map<number, number | null>();
  const startMs = async (pid: number): Promise<number | null> => {
    const cached = startCache.get(pid);
    if (cached !== undefined) return cached;
    let value: number | null = null;
    try {
      value = await probeStart(pid);
    } catch {
      value = null;
    }
    startCache.set(pid, value);
    return value;
  };

  for (const target of opts.alsoStop ?? []) {
    if (target.pid <= 0 || target.pid === selfPid) continue;
    const stopped = await stopDaemonProcess(target.pid, opts, isAlive);
    if (stopped === "left-running") {
      report.failed.push(`${target.label}: daemon pid ${target.pid} refused to stop`);
      continue;
    }
    log.info(`orphan engine stopped: ${target.label} (daemon pid ${target.pid}, ${stopped})`);
  }

  const tmpDir = opts.tmpDir ?? os.tmpdir();
  let names: string[];
  try {
    names = fs.readdirSync(tmpDir);
  } catch (e) {
    log.warn(`engine sweep: cannot list ${tmpDir}: ${describe(e)}`);
    return report;
  }

  for (const name of names) {
    const match = ENGINE_DIR_RE.exec(name);
    if (!match) continue;
    report.scanned += 1;
    const dir = path.join(tmpDir, name);
    const ownerPid = Number(match[1] ?? "");
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) continue;
    if (!isDirectory(dir)) continue;

    if (ownerPid === selfPid) {
      report.kept.push(`${name} (own runtime dir)`);
      continue;
    }
    const created = createdMs(dir);
    // `minAgeMs <= 0` disables the grace window. Comparing unconditionally would
    // misjudge a just-created dir: `birthtimeMs` carries sub-millisecond precision
    // while `Date.now()` does not, so the age can come out negative.
    if (minAgeMs > 0 && now() - created < minAgeMs) {
      report.kept.push(`${name} (younger than ${minAgeMs}ms)`);
      continue;
    }
    if (isAlive(ownerPid) && !(await ownerPidIsRecycled(ownerPid, created, opts, startMs))) {
      report.kept.push(`${name} (owner ${ownerPid} alive)`);
      continue;
    }

    try {
      const orphan = await reclaimOrphanEngine(dir, ownerPid, opts, isAlive);
      if (!orphan.removed) {
        report.failed.push(`${name}: ${orphan.stopped}`);
        log.warn(`engine sweep: kept ${dir}; daemon pid ${orphan.daemonPid} is still running`);
        continue;
      }
      report.reclaimed.push(orphan);
      log.info(
        `reclaimed orphan engine ${name}: owner ${ownerPid} is gone, daemon ${orphan.daemonPid} ${orphan.stopped}`,
      );
    } catch (e) {
      report.failed.push(`${name}: ${describe(e)}`);
      log.warn(`engine sweep: cannot reclaim ${dir}: ${describe(e)}`);
    }
  }

  // Reclaiming nothing is the normal case; when something *was* left behind, say
  // why it stayed so a puzzling directory does not need a debugger.
  if (report.kept.length > 0) {
    log.info(`engine sweep kept: ${report.kept.join("; ")}`);
  }

  return report;
}

/**
 * True when the live process at `ownerPid` cannot be the directory's owner because
 * it started *after* the dir was created — i.e. the pid was recycled.
 *
 * Windows hands a dead Agent's pid to whatever starts next (`dllhost`, `chrome`,
 * …), and without this check such a directory stays pinned forever: the sweep
 * would keep skipping it, and a leaked engine behind it would never be reclaimed.
 * The dir is created moments after its owning process starts, so a genuine owner
 * is always earlier than the dir; an unknown start time means "assume it is real".
 */
async function ownerPidIsRecycled(
  ownerPid: number,
  dirCreatedMs: number,
  opts: EngineSweepOptions,
  startMs: (pid: number) => Promise<number | null>,
): Promise<boolean> {
  const started = await startMs(ownerPid);
  if (started === null) return false;
  if (started <= dirCreatedMs + OWNER_START_SLACK_MS) return false;
  opts.log.info(
    `engine sweep: owner pid ${ownerPid} started ${Math.round((started - dirCreatedMs) / 1000)}s after its runtime dir was created; treating it as a recycled pid`,
  );
  return true;
}

/** Wall-clock start of `pid` in ms since the epoch; `null` when it cannot be read. */
async function defaultProcessStartMs(pid: number): Promise<number | null> {
  if (process.platform === "win32") {
    try {
      const script =
        "$ErrorActionPreference='SilentlyContinue';" +
        `$p = Get-Process -Id ${pid};` +
        "if ($p) { [int64]($p.StartTime.ToUniversalTime() - [DateTime]::new(1970,1,1,0,0,0,[DateTimeKind]::Utc)).TotalMilliseconds }";
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 8_000 },
      );
      const value = Number(stdout.trim());
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }
  return unixProcessStartMs(pid);
}

/** Linux fallback: `/proc/<pid>/stat` field 22 (ticks since boot) + `/proc/stat` `btime`. */
function unixProcessStartMs(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // `comm` may contain spaces and parens, so start counting after its last ')'.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(fields[19]); // field 22 = starttime, field 3 = state
    const btime = /^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
    if (!Number.isFinite(ticks) || btime === undefined) return null;
    return Number(btime) * 1000 + ticks * (1000 / UNIX_CLK_TCK);
  } catch {
    return null;
  }
}

/** Stop the daemon in `dir` and delete the directory. */
async function reclaimOrphanEngine(
  dir: string,
  ownerPid: number,
  opts: EngineSweepOptions,
  isAlive: (pid: number) => boolean,
): Promise<OrphanEngine> {
  const runtimeDir = path.join(dir, "laji");
  const endpointFile = path.join(runtimeDir, ENDPOINT_FILE_NAME);
  let found: Discovered | null = null;
  try {
    found = discoverEndpoint(endpointFile, path.join(runtimeDir, LEGACY_SOCKET_NAME));
  } catch (e) {
    opts.log.warn(`engine sweep: ${endpointFile} malformed (${describe(e)}); discarding the directory`);
  }

  const daemonPid = found?.file?.pid ?? 0;
  const endpoint = found ? endpointDisplay(found.endpoint) : "";
  const stopped = await stopOrphanDaemon(found, daemonPid, opts, isAlive);
  if (stopped === "left-running") {
    return { dir, ownerPid, daemonPid, endpoint, removed: false, stopped };
  }

  // The daemon is gone, so the files it wrote are inert; drop them explicitly
  // because a force-killed process never removes its own endpoint.
  unlinkQuiet(endpointFile, opts.log);
  if (found?.endpoint.kind === "unix") unlinkQuiet(found.endpoint.path, opts.log);
  fs.rmSync(dir, { recursive: true, force: true });
  return { dir, ownerPid, daemonPid, endpoint, removed: true, stopped };
}

/** Shut down the daemon behind `found`, preferring the gRPC handshake. */
async function stopOrphanDaemon(
  found: Discovered | null,
  daemonPid: number,
  opts: EngineSweepOptions,
  isAlive: (pid: number) => boolean,
): Promise<OrphanStop> {
  if (!found) return "already-gone";
  if (!(await probeEndpoint(found.endpoint, PROBE_TIMEOUT_MS))) return "already-gone";
  if (daemonPid > 0 && !isAlive(daemonPid)) return "already-gone";

  if (opts.protoRoot) {
    const stop = opts.stopGracefully ?? defaultStopGracefully;
    try {
      if (await stop(found, opts.protoRoot)) {
        if (daemonPid <= 0 || (await waitForExit(daemonPid, isAlive))) return "graceful";
      }
    } catch (e) {
      opts.log.warn(`engine sweep: graceful shutdown of ${endpointDisplay(found.endpoint)} failed: ${describe(e)}`);
    }
  }

  if (daemonPid <= 0) return "left-running";
  const stopped = await stopDaemonProcess(daemonPid, opts, isAlive);
  return stopped === "left-running" ? "left-running" : "killed";
}

/**
 * Force-kill `pid`, but only after confirming the image really is `laji`.
 *
 * The pid comes from an endpoint file that may be days old, and Windows recycles
 * pids: without the image check the sweep could kill an unrelated process. An
 * inconclusive image lookup (`null`) counts as "not confirmed" and is refused.
 */
export async function stopDaemonProcess(
  pid: number,
  opts: Pick<EngineSweepOptions, "log" | "imageName" | "terminate">,
  isAlive: (pid: number) => boolean = isPidAlive,
): Promise<OrphanStop> {
  if (pid <= 0 || pid === process.pid) return "left-running";
  if (!isAlive(pid)) return "already-gone";

  const image = await (opts.imageName ?? defaultImageName)(pid);
  if (image === null || !LAJI_IMAGE_RE.test(image)) {
    opts.log.warn(`refusing to kill pid ${pid}: image is ${image ?? "(unknown)"}, not a laji engine`);
    return "left-running";
  }
  opts.log.warn(`force-killing laji engine pid ${pid}`);
  (opts.terminate ?? defaultTerminate)(pid);
  return (await waitForExit(pid, isAlive)) ? "killed" : "left-running";
}

/** Poll until `pid` disappears; false when it outlives the budget. */
export async function waitForExit(
  pid: number,
  isAlive: (pid: number) => boolean = isPidAlive,
  timeoutMs: number = EXIT_WAIT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(EXIT_POLL_MS);
  }
  return !isAlive(pid);
}

/** Delete a private runtime dir this process allocated; best effort. */
export function removeRuntimeDir(dir: string, log: Logger): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    log.info(`removed engine runtime ${dir}`);
  } catch (e) {
    log.warn(`cannot remove engine runtime ${dir}: ${describe(e)}`);
  }
}

/** `laji serve` over gRPC; the token in the endpoint file is the only credential needed. */
async function defaultStopGracefully(found: Discovered, protoRoot: string): Promise<boolean> {
  let client: DaemonClient | null = null;
  try {
    client = new DaemonClient(found.endpoint, protoRoot);
    await withTimeout(client.shutdown(), GRACEFUL_STOP_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}

async function defaultImageName(pid: number): Promise<string | null> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"],
        { windowsHide: true, timeout: 5_000 },
      );
      const match = /^"([^"]+)"/m.exec(stdout);
      return match?.[1] ?? null;
    }
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "comm="], { timeout: 5_000 });
    const name = (stdout.split("\n")[0] ?? "").trim();
    return name === "" ? null : path.basename(name);
  } catch {
    return null;
  }
}

function defaultTerminate(pid: number): void {
  try {
    if (process.platform === "win32") {
      const child = spawn("taskkill", ["/PID", String(pid), "/F"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return;
    }
    process.kill(pid, "SIGTERM");
  } catch {
    // `stopDaemonProcess` verifies the exit afterwards and reports "left-running".
  }
}

function createdMs(dir: string): number {
  try {
    const st = fs.statSync(dir);
    return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  } catch {
    return 0;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function unlinkQuiet(p: string, log: Logger): void {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`engine sweep: cannot remove ${p}: ${describe(e)}`);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
