// Resolve a Node binary for spawning tsx / scripts from Electron main or plain Node.
import fs from "node:fs";
import path from "node:path";

/**
 * @returns {{ bin: string, env: NodeJS.ProcessEnv }}
 */
export function resolveNodeBinary(baseEnv = process.env) {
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
        return { bin: candidate, env: { ...baseEnv } };
      }
    } catch {
      /* skip unreadable PATH entry */
    }
  }
  const env = { ...baseEnv };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return { bin: process.execPath, env };
}
