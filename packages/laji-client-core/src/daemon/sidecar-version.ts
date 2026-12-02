// Read the version string baked into a bundled lajid/laji sidecar binary.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Launcher } from "./launcher";
import { resolveLauncher } from "./launcher";

const execFileAsync = promisify(execFile);

/** Normalize `0.1.0`, `v0.1.0`, `lajid 0.1.0` → comparable token. */
export function normalizeVersionToken(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/);
  return match ? match[1]! : trimmed.replace(/^v/i, "");
}

export function versionsCompatible(expected: string, live: string): boolean {
  const a = normalizeVersionToken(expected);
  const b = normalizeVersionToken(live);
  if (a === b) return true;
  // Same major.minor.patch prefix is enough for sidecar upgrades within a release train.
  const strip = (v: string) => v.split(/[-+]/)[0] ?? v;
  return strip(a) === strip(b);
}

/** Run `--version` on the resolved sidecar binary; null when unknown. */
export async function readSidecarBinaryVersion(
  daemonPath: string,
  extraDirs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const launcher = resolveLauncher(daemonPath, env, extraDirs);
  if (!launcher) return null;
  return readLauncherVersion(launcher);
}

export async function readLauncherVersion(launcher: Launcher): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(launcher.command, ["--version"], {
      timeout: 2_000,
      windowsHide: true,
    });
    const line = stdout.trim().split(/\r?\n/)[0] ?? "";
    return line ? normalizeVersionToken(line) : null;
  } catch {
    return null;
  }
}
