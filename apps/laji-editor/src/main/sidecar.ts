// Where the `laji` / `lajid` binaries come from, in this order:
//
//   1. packaged app: `<resourcesPath>/bin/` (electron-builder `extraResources`)
//   2. settings override (`daemonPath`)
//   3. `PATH`
//   4. development: `Nerve-agent/target/release` (cargo output)
//
// The upstream `resolveLauncher` covers 2–4 (configured → PATH → extra dirs); the
// bundled sidecar is checked here first so a packaged app never picks up a stray
// binary from the user's PATH. Pure with respect to Electron so the smoke harness
// and unit tests can call it with explicit directories.

import * as fs from "node:fs";
import * as path from "node:path";

import { cliNames, daemonNames, launcherFor, releaseDirsFor, resolveLauncher } from "@laji/client-core/daemon/launcher";
import type { Launcher } from "@laji/client-core/daemon/launcher";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

export interface SidecarOptions {
  /** `<resourcesPath>/bin` in a packaged build; null in development. */
  resourcesBinDir: string | null;
  /** Settings override; empty = none. */
  configuredPath: string;
  /** `target/release` directories checked after PATH. */
  devReleaseDirs: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: Logger;
}

/** Bundled sidecar binary (CLI preferred, daemon second), or null when the directory has neither. */
export function bundledSidecar(resourcesBinDir: string | null, platform: NodeJS.Platform = process.platform): string | null {
  if (!resourcesBinDir) return null;
  for (const names of [cliNames(platform), daemonNames(platform)]) {
    for (const name of names) {
      const full = path.join(resourcesBinDir, name);
      if (isFile(full)) return full;
    }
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

/** Unpacked sidecar directory next to the app (`apps/desktop/resources/bin`) during development. */
export function devResourcesBinDir(appRoot: string, platform: NodeJS.Platform = process.platform): string | null {
  const bin = path.join(appRoot, "resources", "bin");
  return bundledSidecar(bin, platform) ? bin : null;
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
