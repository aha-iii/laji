// Where the `laji` CLI comes from, in this order:
//
//   1. packaged app: `<resourcesPath>/bin/` (electron-builder `extraResources`)
//   2. settings override (`daemonPath`)
//   3. `PATH`
//   4. development: `Nerve-agent/target/release` (cargo output)
//
// Engine start is always `laji daemon start` → `laji serve` (no separate lajid).
// The upstream `resolveLauncher` covers 2–4; the bundled sidecar is checked here
// first so a packaged app never picks up a stray binary from the user's PATH.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  cliNames,
  launcherFor,
  releaseDirRels,
  releaseDirsFor,
  resolveLauncher,
} from "@laji/client-core/daemon/launcher";
import type { Launcher } from "@laji/client-core/daemon/launcher";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

export interface SidecarOptions {
  /** `<resourcesPath>/bin` in a packaged build; null in development. */
  resourcesBinDir: string | null;
  /** Settings override; empty = none. */
  configuredPath: string;
  /** `target/release` directories checked after PATH. */
  devReleaseDirs: readonly string[];
  /** @deprecated Ignored; no separate daemon binary. */
  preferDaemonBinary?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: Logger;
}

/** Bundled `laji` sidecar binary. */
export function bundledSidecar(
  resourcesBinDir: string | null,
  platform: NodeJS.Platform = process.platform,
  _preferDaemonBinary = false,
): string | null {
  if (!resourcesBinDir) return null;
  for (const name of cliNames(platform)) {
    const full = path.join(resourcesBinDir, name);
    if (isFile(full)) return full;
  }
  return null;
}

/**
 * Binary path handed to the daemon lifecycle as `daemonPath`: the bundled sidecar
 * when present, otherwise the settings override (which may be empty, letting the
 * lifecycle search PATH and `extraBinaryDirs`).
 */
export function effectiveDaemonPath(opts: SidecarOptions): string {
  const bundled = bundledSidecar(opts.resourcesBinDir, opts.platform);
  if (bundled) return bundled;
  return opts.configuredPath.trim();
}

/** Resolve the launcher the lifecycle would use, for display in settings / app info. */
export function resolveSidecarLauncher(opts: SidecarOptions): Launcher | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const bundled = bundledSidecar(opts.resourcesBinDir, platform);
  if (bundled) return launcherFor(bundled);
  const configured = opts.configuredPath.trim();
  if (configured !== "") {
    const found = resolveLauncher(configured, env, [], platform);
    if (found) return found;
    opts.log?.warn(`configured daemon path ${configured} not found; falling back to PATH and development directories`);
  }
  return resolveLauncher("", env, opts.devReleaseDirs, platform);
}

/**
 * Dev sidecar directory: local `resources/bin`, dev mirror (`NERVE_DEV_ROOT`),
 * `%LOCALAPPDATA%\\laji-dev`, cross-compile output, or `LAJI_SIDECAR_BIN_DIR`.
 */
export function devResourcesBinDir(
  appRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const candidates: string[] = [];
  const explicit = env.LAJI_SIDECAR_BIN_DIR?.trim();
  if (explicit) candidates.push(explicit);
  candidates.push(path.join(appRoot, "resources", "bin"));
  const devRoot = env.NERVE_DEV_ROOT?.trim();
  if (devRoot) {
    candidates.push(path.join(devRoot, "apps", "laji-agent", "resources", "bin"));
  }
  const localAppData =
    env.LOCALAPPDATA?.trim() ||
    (env.USERPROFILE?.trim() ? path.join(env.USERPROFILE, "AppData", "Local") : "");
  if (localAppData) {
    candidates.push(path.join(localAppData, "laji-dev", "apps", "laji-agent", "resources", "bin"));
  }
  const repo = env.LAJI_DEV_REPO?.trim();
  if (repo) {
    for (const rel of releaseDirRels(platform)) {
      candidates.push(path.join(repo, ...rel.split("/")));
    }
  }
  const seen = new Set<string>();
  for (const dir of candidates) {
    const norm = path.normalize(dir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (bundledSidecar(norm, platform)) return norm;
  }
  return null;
}

/** Cargo output dirs relative to the app root; on win32 includes WSL cross-compile (`gnullvm`) paths. */
export function devReleaseDirs(appRoot: string, platform: NodeJS.Platform = process.platform): string[] {
  const roots = [path.resolve(appRoot, "..", "..")];
  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo) roots.unshift(repo);
  return [...new Set(roots.flatMap((root) => releaseDirsFor([root], platform)))];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
