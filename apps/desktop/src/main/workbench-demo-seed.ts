// Enable Workbench UI demo fixtures: marker file, sample workspace files, optional session selection.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  WORKBENCH_DEMO_FILES,
  WORKBENCH_DEMO_IDS,
  WORKBENCH_DEMO_MARKER,
} from "../shared/workbench-demo";
import type { PersistedState } from "../shared/state";
import { parsePersistedState, serializeState } from "../shared/state";

export interface SeedWorkbenchDemoResult {
  workbenchPath: string;
  markerPath: string;
  filesWritten: string[];
  selectedSessionRootRunId: string;
}

export function workbenchDemoMarkerFile(workbenchPath: string): string {
  return path.join(workbenchPath, WORKBENCH_DEMO_MARKER);
}

export function isWorkbenchDemoEnabled(workbenchPath: string): boolean {
  try {
    return fs.existsSync(workbenchDemoMarkerFile(workbenchPath));
  } catch {
    return false;
  }
}

/** Write demo marker + sample files under the workbench workspace. */
export function writeWorkbenchDemoAssets(workbenchPath: string): string[] {
  fs.mkdirSync(workbenchPath, { recursive: true });
  const markerPath = workbenchDemoMarkerFile(workbenchPath);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ version: 1, enabled: true, seededAt: new Date().toISOString() }, null, 2),
    { mode: 0o600 },
  );
  const written: string[] = [WORKBENCH_DEMO_MARKER];
  for (const file of WORKBENCH_DEMO_FILES) {
    const abs = path.join(workbenchPath, file.rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.content, { encoding: "utf8", mode: 0o644 });
    written.push(file.rel.replace(/\\/g, "/"));
  }
  return written;
}

/** Pin the first demo task in state.json so reopening Laji lands on a rich timeline. */
export function selectDemoSessionInState(stateFile: string, workbenchPath: string): void {
  const raw = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
  const state: PersistedState = parsePersistedState(raw);
  const session = state.sessions[workbenchPath] ?? {
    mode: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
  };
  state.sessions[workbenchPath] = {
    ...session,
    selectedSessionRootRunId: WORKBENCH_DEMO_IDS.editFiles,
  };
  if (state.currentWorkspace === null) {
    state.currentWorkspace = workbenchPath;
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, serializeState(state), { mode: 0o600 });
}

export function seedWorkbenchDemo(workbenchPath: string, stateFile: string): SeedWorkbenchDemoResult {
  const filesWritten = writeWorkbenchDemoAssets(workbenchPath);
  selectDemoSessionInState(stateFile, workbenchPath);
  return {
    workbenchPath,
    markerPath: workbenchDemoMarkerFile(workbenchPath),
    filesWritten,
    selectedSessionRootRunId: WORKBENCH_DEMO_IDS.editFiles,
  };
}

export function maybeAutoSeedWorkbenchDemo(
  workbenchPath: string,
  stateFile: string,
  log: Logger,
  enabled: boolean,
): SeedWorkbenchDemoResult | null {
  if (!enabled) return null;
  if (isWorkbenchDemoEnabled(workbenchPath)) {
    log.info("workbench UI demo already enabled");
    return null;
  }
  const result = seedWorkbenchDemo(workbenchPath, stateFile);
  log.info(`workbench UI demo seeded (${result.filesWritten.length} paths)`);
  return result;
}
