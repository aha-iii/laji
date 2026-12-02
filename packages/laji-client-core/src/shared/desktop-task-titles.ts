// Agent ↔ Laji Code: custom session tab titles (sidebar rename) shared via data root.

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";
import { sameWorkspace, workspaceKey, type RunListEntry } from "./run-list";

export interface DesktopTaskTitlesFile {
  version: 1;
  /** Normalized workspace root → session root run id → custom title. */
  byWorkspace: Record<string, Record<string, string>>;
}

const EMPTY: DesktopTaskTitlesFile = { version: 1, byWorkspace: {} };

export function desktopTaskTitlesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-task-titles.json");
}

export function parseDesktopTaskTitles(raw: string): DesktopTaskTitlesFile {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (o.version !== 1 || typeof o.byWorkspace !== "object" || o.byWorkspace === null) return { ...EMPTY };
    const byWorkspace: Record<string, Record<string, string>> = {};
    for (const [root, map] of Object.entries(o.byWorkspace as Record<string, unknown>)) {
      if (typeof map !== "object" || map === null) continue;
      const titles: Record<string, string> = {};
      for (const [runId, title] of Object.entries(map as Record<string, unknown>)) {
        if (typeof runId !== "string" || typeof title !== "string") continue;
        const trimmed = title.trim();
        if (trimmed !== "") titles[runId] = trimmed;
      }
      if (Object.keys(titles).length > 0) byWorkspace[workspaceKey(root)] = titles;
    }
    return { version: 1, byWorkspace };
  } catch {
    return { ...EMPTY };
  }
}

export function readDesktopTaskTitles(env: NodeJS.ProcessEnv = process.env): DesktopTaskTitlesFile {
  try {
    return parseDesktopTaskTitles(fs.readFileSync(desktopTaskTitlesPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY };
    throw e;
  }
}

export function writeDesktopTaskTitle(
  workspaceRoot: string,
  sessionRootRunId: string,
  title: string,
  env: NodeJS.ProcessEnv = process.env,
): DesktopTaskTitlesFile {
  const file = desktopTaskTitlesPath(env);
  const current = readDesktopTaskTitles(env);
  const rootKey = workspaceKey(workspaceRoot);
  const trimmed = title.trim();
  const next: DesktopTaskTitlesFile = {
    version: 1,
    byWorkspace: { ...current.byWorkspace },
  };
  const map = { ...(next.byWorkspace[rootKey] ?? {}) };
  if (trimmed === "") delete map[sessionRootRunId];
  else map[sessionRootRunId] = trimmed;
  if (Object.keys(map).length === 0) delete next.byWorkspace[rootKey];
  else next.byWorkspace[rootKey] = map;

  writeDesktopTaskTitlesFile(next, env);
  return next;
}

function writeDesktopTaskTitlesFile(payload: DesktopTaskTitlesFile, env: NodeJS.ProcessEnv = process.env): void {
  const file = desktopTaskTitlesPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Replace all custom titles for one workspace (Agent store → Laji Code session tabs). */
export function replaceWorkspaceTaskTitlesInFile(
  workspaceRoot: string,
  taskTitles: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DesktopTaskTitlesFile {
  const current = readDesktopTaskTitles(env);
  const rootKey = workspaceKey(workspaceRoot);
  const next: DesktopTaskTitlesFile = {
    version: 1,
    byWorkspace: { ...current.byWorkspace },
  };
  const map: Record<string, string> = {};
  if (taskTitles) {
    for (const [runId, title] of Object.entries(taskTitles)) {
      const trimmed = title.trim();
      if (trimmed !== "") map[runId] = trimmed;
    }
  }
  if (Object.keys(map).length === 0) delete next.byWorkspace[rootKey];
  else next.byWorkspace[rootKey] = map;
  writeDesktopTaskTitlesFile(next, env);
  return next;
}

/** Apply Agent sidebar renames to session tab rows (SessionStrip uses `title`). */
export function applyCustomTaskTitles(
  runs: readonly RunListEntry[],
  file: DesktopTaskTitlesFile,
): RunListEntry[] {
  if (Object.keys(file.byWorkspace).length === 0) return [...runs];
  return runs.map((run) => {
    for (const [root, titles] of Object.entries(file.byWorkspace)) {
      if (!sameWorkspace(root, run.workspaceRoot)) continue;
      const custom = titles[run.runId]?.trim();
      if (custom) return { ...run, title: custom, prompt: custom };
      break;
    }
    return run;
  });
}

export function taskTitlesByPathFromFile(file: DesktopTaskTitlesFile): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [root, titles] of Object.entries(file.byWorkspace)) {
    out[root] = { ...titles };
  }
  return out;
}
