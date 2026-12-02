// Desktop ↔ laji-vscode session handoff. Agent writes
// `{dataRoot}/desktop-session-pending.json` when the user explicitly opens the editor;
// the VS Code extension reads it on activate and when the file updates.

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";

/** Ignore stale handoffs (e.g. VS Code opened manually long after Agent wrote the file). */
export const DESKTOP_SESSION_SYNC_TTL_MS = 120_000;

export interface DesktopSessionSync {
  workspaceRoot: string;
  sessionRootRunId: string;
  updatedAtMs: number;
}

export function desktopSessionSyncPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-session-pending.json");
}

export function parseDesktopSessionSync(raw: string): DesktopSessionSync | null {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const workspaceRoot = o.workspaceRoot;
    const sessionRootRunId = o.sessionRootRunId;
    const updatedAtMs = o.updatedAtMs;
    if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") return null;
    if (typeof sessionRootRunId !== "string" || sessionRootRunId.trim() === "") return null;
    return {
      workspaceRoot: workspaceRoot.trim(),
      sessionRootRunId: sessionRootRunId.trim(),
      updatedAtMs: typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    };
  } catch {
    return null;
  }
}

export function readDesktopSessionSync(env: NodeJS.ProcessEnv = process.env): DesktopSessionSync | null {
  try {
    return parseDesktopSessionSync(fs.readFileSync(desktopSessionSyncPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export function writeDesktopSessionSync(
  sync: Pick<DesktopSessionSync, "workspaceRoot" | "sessionRootRunId">,
  env: NodeJS.ProcessEnv = process.env,
): DesktopSessionSync {
  const file = desktopSessionSyncPath(env);
  const payload: DesktopSessionSync = {
    workspaceRoot: sync.workspaceRoot,
    sessionRootRunId: sync.sessionRootRunId,
    updatedAtMs: Date.now(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

export function desktopSessionSyncEnvVars(sync: DesktopSessionSync): Record<string, string> {
  return {
    NERVE_DESKTOP_SESSION_WORKSPACE: sync.workspaceRoot,
    NERVE_DESKTOP_SESSION_ROOT: sync.sessionRootRunId,
  };
}

export function sessionSyncFromEnv(env: NodeJS.ProcessEnv = process.env): DesktopSessionSync | null {
  const workspaceRoot = env.NERVE_DESKTOP_SESSION_WORKSPACE?.trim();
  const sessionRootRunId = env.NERVE_DESKTOP_SESSION_ROOT?.trim();
  if (!workspaceRoot || !sessionRootRunId) return null;
  return { workspaceRoot, sessionRootRunId, updatedAtMs: 0 };
}

export function isDesktopSessionSyncFresh(sync: DesktopSessionSync, nowMs = Date.now()): boolean {
  if (sync.updatedAtMs <= 0) return true;
  return nowMs - sync.updatedAtMs <= DESKTOP_SESSION_SYNC_TTL_MS;
}
