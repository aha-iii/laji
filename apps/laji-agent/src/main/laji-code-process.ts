// Detect whether Laji Code (external workbench) is still running so Agent quit can
// leave the shared engine up for Code / the VS Code extension.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

const execFileAsync = promisify(execFile);

/** PIDs from Agent-spawned Code launches (best-effort; Code may reuse an existing instance). */
const trackedPids = new Set<number>();

const IMAGE_NAMES = ["Laji Code.exe", "Laji Code", "Code.exe", "Code - OSS.exe", "Code - OSS"];

export function trackLajiCodePid(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  trackedPids.add(pid);
}

function pruneTrackedPids(): boolean {
  let anyAlive = false;
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) anyAlive = true;
    else trackedPids.delete(pid);
  }
  return anyAlive;
}

/** True when the PID still exists (signal 0 probe). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return err.code === "EPERM";
  }
}

async function scanWindows(log?: Logger): Promise<boolean> {
  for (const image of IMAGE_NAMES) {
    try {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `IMAGENAME eq ${image}`, "/NH"],
        { windowsHide: true, timeout: 5_000 },
      );
      const text = stdout.trim();
      if (text === "") continue;
      if (/no tasks are running/i.test(text)) continue;
      if (text.toLowerCase().includes(image.toLowerCase())) return true;
    } catch (e) {
      log?.warn(`tasklist probe for ${image} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return false;
}

async function scanUnix(log?: Logger): Promise<boolean> {
  const patterns = ["Laji Code", "laji-code", "Code - OSS", "code-oss"];
  for (const pattern of patterns) {
    try {
      const { stdout } = await execFileAsync("pgrep", ["-fl", pattern], { timeout: 5_000 });
      if (stdout.trim() !== "") return true;
    } catch (e) {
      const err = e as Error & { code?: number | string };
      if (err.code === 1) continue;
      log?.warn(`pgrep probe for ${pattern} failed: ${err.message}`);
    }
  }
  return false;
}

/** Whether an external Laji Code / Code-OSS workbench process is still alive. */
export async function isLajiCodeProcessRunning(log?: Logger): Promise<boolean> {
  if (pruneTrackedPids()) return true;
  if (process.platform === "win32") return scanWindows(log);
  return scanUnix(log);
}
