// Spawn Node child processes from Electron main (ELECTRON_RUN_AS_NODE) or plain Node.

import * as fs from "node:fs";
import * as path from "node:path";

/** Node executable + env for spawning scripts (tsx, start.mjs) from the desktop main process. */
export function resolveNodeBinary(baseEnv: NodeJS.ProcessEnv = process.env): { execPath: string; env: NodeJS.ProcessEnv } {
  const pathKey = process.platform === "win32" ? "Path" : "PATH";
  const pathEnv = baseEnv[pathKey] ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (trimmed === "") continue;
    const candidate = path.join(trimmed, nodeName);
    try {
      if (fs.existsSync(candidate)) {
        return { execPath: candidate, env: { ...baseEnv } };
      }
    } catch {
      /* skip unreadable PATH entry */
    }
  }
  const env = { ...baseEnv };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return { execPath: process.execPath, env };
}
