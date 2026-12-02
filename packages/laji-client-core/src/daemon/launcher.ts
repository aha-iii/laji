// Locating the binary that starts the engine. Pure with respect to gRPC so it
// can be unit-tested with temporary directories.
//
// Product path: `laji daemon start` (spawns `laji serve` with CREATE_NO_WINDOW on
// Windows, owns wait / stale-endpoint). No separate `lajid` binary.

import * as fs from "node:fs";
import * as path from "node:path";
import type { SpawnOptions } from "node:child_process";

import { envValueOf } from "./env";

export interface Launcher {
  command: string;
  args: string[];
  display: string;
}

/** Binary names per platform; `.exe` first on win32 so `PATH` lookups do not need `PATHEXT`. */
const CLI_NAMES_UNIX = ["laji", "laji.exe"] as const;
const CLI_NAMES_WIN = ["laji.exe", "laji"] as const;

export function cliNames(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? CLI_NAMES_WIN : CLI_NAMES_UNIX;
}

/**
 * @deprecated No separate daemon binary; kept for call-site compatibility (always empty).
 */
export function daemonNames(_platform: NodeJS.Platform = process.platform): readonly string[] {
  return [];
}

/**
 * Spawn options for the launcher process. The engine must outlive the extension
 * host (`detached`, stdio ignored, `unref` by the caller) and on Windows must not
 * pop a console window (`windowsHide`); the CLI itself applies CREATE_NO_WINDOW to
 * the `serve` child it starts.
 */
export function spawnOptions(platform: NodeJS.Platform = process.platform): SpawnOptions {
  return {
    detached: true,
    stdio: "ignore",
    windowsHide: platform === "win32",
  };
}

/** Rotate `daemon.stderr.log` once it grows past this size. */
const STDERR_LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Stdio for the launcher spawn that keeps the daemon's stderr.
 *
 * The engine used to be spawned with `stdio: "ignore"`, so tracing output **and
 * Rust panic messages** were discarded — a stalled run left no evidence at all.
 * Keep them in `<data dir>/run/daemon.stderr.log` (one rotated generation);
 * fall back to `"ignore"` when the file cannot be opened.
 */
export function spawnStdio(endpointFile: string): SpawnOptions["stdio"] {
  try {
    const logPath = path.join(path.dirname(endpointFile), "daemon.stderr.log");
    try {
      if (fs.statSync(logPath).size > STDERR_LOG_MAX_BYTES) fs.renameSync(logPath, `${logPath}.1`);
    } catch {
      /* first run */
    }
    return ["ignore", "ignore", fs.openSync(logPath, "a")];
  } catch {
    return "ignore";
  }
}

/** Native `cargo build --release` output directories checked after PATH, relative to each workspace folder. */
export const RELEASE_DIRS = ["target/release", "Nerve-agent/target/release"] as const;

/** WSL cross-compile output on Windows (`scripts/cross-check-windows.sh --build`). */
export const WIN_CROSS_RELEASE_DIRS = [
  "target/x86_64-pc-windows-gnullvm/release",
  "Nerve-agent/target/x86_64-pc-windows-gnullvm/release",
] as const;

export function releaseDirRels(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? [...RELEASE_DIRS, ...WIN_CROSS_RELEASE_DIRS] : RELEASE_DIRS;
}

export function releaseDirsFor(workspaceRoots: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const out: string[] = [];
  for (const root of workspaceRoots) {
    for (const rel of releaseDirRels(platform)) {
      out.push(path.join(root, ...rel.split("/")));
    }
  }
  return out;
}

/**
 * Decide how to start the engine.
 *
 * - `configured` (setting `nerve.agent.daemonPath`) wins when set: an existing
 *   file is used as-is, otherwise it is looked up on PATH; not found → null.
 * - Otherwise search PATH, then `extraDirs` (workspace `target/release`), for
 *   the `laji` CLI only.
 */
export function resolveLauncher(
  configured: string,
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): Launcher | null {
  const candidate = configured.trim();
  if (candidate !== "") {
    const resolved = isFile(candidate) ? candidate : findOnPath(candidate, env);
    return resolved ? launcherFor(resolved) : null;
  }
  const searchDirs = [...pathDirs(env), ...extraDirs];
  const found = findInDirs(cliNames(platform), searchDirs);
  return found ? launcherFor(found) : null;
}

export function launcherFor(binary: string): Launcher {
  return { command: binary, args: ["daemon", "start"], display: `${binary} daemon start` };
}

export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (name.includes("/") || name.includes("\\")) {
    return isFile(name) ? name : null;
  }
  return findInDirs([name], pathDirs(env));
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  // Case-insensitive read: `env.PATH` misses an inherited `Path` as soon as the
  // map is a plain copy rather than the `process.env` proxy.
  return (envValueOf(env, "PATH") ?? "").split(path.delimiter).filter((d) => d !== "");
}

function findInDirs(names: readonly string[], dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutable(p: string): boolean {
  if (!isFile(p)) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
