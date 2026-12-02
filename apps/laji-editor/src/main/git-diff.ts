// Git fallback when run checkpoint base is unavailable: compare HEAD (or empty for new files)
// against the working tree so edits are visible like in Cursor / VS Code.

import { execFile } from "node:child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/** Read `git show HEAD:path` for a workspace-relative path; null when not a git repo or path invalid. */
export async function gitHeadFileText(
  repoRoot: string,
  relPath: string,
  maxBytes: number,
): Promise<string | null> {
  const gitPath = relPath.replace(/\\/g, "/");
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "show", `HEAD:${gitPath}`], {
      maxBuffer: maxBytes,
      encoding: "utf8",
    });
    return stdout;
  } catch {
    return null;
  }
}

/** True when `repoRoot` is inside a git work tree. */
export async function isGitRepo(repoRoot: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", repoRoot, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/** One-line summary for the FilesChanged footer, e.g. `M path/to/file.rs`. */
export async function gitStatusShort(repoRoot: string, relPath: string): Promise<string | null> {
  const gitPath = relPath.replace(/\\/g, "/");
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "status", "--short", "--", gitPath], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    const line = stdout.trim().split(/\r?\n/)[0]?.trim();
    return line || null;
  } catch {
    return null;
  }
}
