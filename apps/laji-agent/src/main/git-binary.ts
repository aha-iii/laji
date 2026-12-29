/**
 * Resolve the *real* git executable once, for the whole main process.
 *
 * Git for Windows ships two layers: `cmd\git.exe` (and `bin\git.exe`) is a launcher
 * that locates the installation, fixes up the MSYS environment and then starts
 * `mingw64\bin\git.exe`. On a machine where endpoint security taxes every process
 * creation (0.3-1.4 s here — see the probeRepo comment in git-diff.ts) that wrapper
 * charges twice for every single git call. Measured on this box:
 *
 *   cmd\git.exe --version            1030 ms      ← what `git` on PATH resolves to
 *   mingw64\bin\git.exe --version     370 ms
 *   cmd\git.exe status -z             660 ms
 *   mingw64\bin\git.exe status -z     347 ms
 *
 * A panel fans out to several git calls per open, so skipping the launcher is
 * roughly a 2x cut on every one of them — bigger than any caching win on a cold
 * open. The trade-off is that the launcher also prepares PATH; `applyGitPath`
 * reproduces exactly that part for spawned children.
 *
 * Resolution order (Windows):
 *   1. `LAJI_GIT_BINARY` when set — escape hatch for non-standard installs.
 *   2. First `git.exe` on PATH; when it lives in `<root>\cmd` or `<root>\bin` and
 *      `<root>\mingw64\bin\git.exe` exists, use the latter.
 *   3. `git` unchanged, letting the OS resolve it as before.
 * Non-Windows keeps plain `git` (no launcher layer there).
 */

import * as fs from "node:fs";
import * as path from "node:path";

function isFileSync(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Launcher directories that must never be trusted as the real binary when the
 *  real one is available next to them. */
const LAUNCHER_DIRS = new Set(["cmd", "bin"]);

/** True for a git that belongs to the *host* application rather than the user.
 *  The apps that embed this agent ship a private PortableGit under
 *  `resources\vendor`, and a process launched from one of them inherits that
 *  directory at the FRONT of PATH. Picking it would silently switch the user's git
 *  installation (different system config, credential helper, bundled ssh) — skip
 *  those directories so the user's own git wins. */
function isHostPrivateDir(dir: string): boolean {
  if (/[\\/]resources[\\/]vendor([\\/]|$)/i.test(dir)) return true;
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  return resources !== undefined && dir.toLowerCase().startsWith(resources.toLowerCase());
}

export interface ResolveGitOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** PATH to scan; defaults to the process PATH (Windows exposes both spellings). */
  pathValue?: string;
  isFile?: (p: string) => boolean;
  /** Directory predicate for "not the user's git"; defaults to {@link isHostPrivateDir}. */
  isForeignDir?: (dir: string) => boolean;
}

/** Pure resolver: same rules the running app uses, with the machine injected so the
 *  mapping can be tested without a Git installation. */
export function resolveGitBinary(opts: ResolveGitOptions = {}): string {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const isFile = opts.isFile ?? isFileSync;
  const isForeign = opts.isForeignDir ?? isHostPrivateDir;

  const override = env.LAJI_GIT_BINARY?.trim();
  if (override !== undefined && override !== "") return override;
  if (platform !== "win32") return "git";

  const pathValue = opts.pathValue ?? env.PATH ?? env.Path ?? "";
  for (const rawDir of pathValue.split(path.win32.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (dir === "" || isForeign(dir)) continue;
    const candidate = path.win32.join(dir, "git.exe");
    if (!isFile(candidate)) continue;
    // `<root>\cmd\git.exe` / `<root>\bin\git.exe` are launchers; the binary they
    // eventually run sits in `<root>\mingw64\bin`. A standalone build (scoop,
    // chocolatey) has no mingw64 tree, so its git.exe is used as-is.
    const root = path.win32.dirname(path.win32.dirname(candidate));
    if (LAUNCHER_DIRS.has(path.win32.basename(path.win32.dirname(candidate)).toLowerCase())) {
      const real = path.win32.join(root, "mingw64", "bin", "git.exe");
      if (isFile(real)) return real;
    }
    return candidate;
  }
  return "git";
}

/** Directories the Git launcher would have put on PATH before running the real
 *  binary (credential helper, bundled ssh, subcommands). */
export function gitPathDirs(bin: string): string[] {
  const dir = path.dirname(bin);
  // Only meaningful for a Git for Windows layout: <root>\mingw64\bin\git.exe.
  if (path.basename(path.dirname(dir)).toLowerCase() !== "mingw64") return [];
  const root = path.dirname(path.dirname(dir));
  const dirs = [dir, path.join(root, "usr", "bin"), path.join(root, "mingw64", "bin")];
  return [...new Set(dirs)].filter(isFileSync);
}

/** Prepend the resolved binary's support directories to this process's PATH so the
 *  children it spawns (credential manager, ssh, git-lfs) resolve like they would
 *  under the launcher. Runs once, and is a no-op for a plain `git`. */
export function applyGitPath(bin: string, env: NodeJS.ProcessEnv = process.env): void {
  const dirs = gitPathDirs(bin);
  if (dirs.length === 0) return;
  const key = env.Path !== undefined && env.PATH === undefined ? "Path" : "PATH";
  const current = (env[key] ?? "").split(path.delimiter);
  const missing = dirs.filter((d) => !current.includes(d));
  if (missing.length === 0) return;
  env[key] = [...missing, ...current].join(path.delimiter);
}

let cached: string | null = null;

/** The executable every git spawn in the main process should use (memoized). */
export function gitBinary(): string {
  if (cached === null) {
    cached = resolveGitBinary();
    applyGitPath(cached);
  }
  return cached;
}

/** Test hook: forget the memoized binary. */
export function resetGitBinaryForTest(): void {
  cached = null;
}
