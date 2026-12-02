// Enable Workbench UI demo fixtures: marker file, sample workspace files, optional session selection.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  WORKBENCH_DEMO_FILES,
  WORKBENCH_DEMO_IDS,
  WORKBENCH_DEMO_MARKER,
} from "../shared/workbench-demo";
import {
  parseUserSettingsDocument,
  serializeUserSettingsDocument,
} from "../shared/settings-file";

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

/** Pin the first demo task in User/settings.json `session`. */
export function selectDemoSessionInSettings(settingsFile: string, workbenchPath: string): void {
  const raw = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8") : null;
  const doc = parseUserSettingsDocument(raw);
  const session = doc.session.sessions[workbenchPath] ?? {
    mode: null,
    toolSurface: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
  };
  doc.session.sessions[workbenchPath] = {
    ...session,
    selectedSessionRootRunId: WORKBENCH_DEMO_IDS.editFiles,
  };
  if (doc.session.currentWorkspace === null) {
    doc.session.currentWorkspace = workbenchPath;
  }
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, serializeUserSettingsDocument(doc), { mode: 0o600 });
}

export function seedWorkbenchDemo(workbenchPath: string, settingsFile: string): SeedWorkbenchDemoResult {
  const filesWritten = writeWorkbenchDemoAssets(workbenchPath);
  selectDemoSessionInSettings(settingsFile, workbenchPath);
  return {
    workbenchPath,
    markerPath: workbenchDemoMarkerFile(workbenchPath),
    filesWritten,
    selectedSessionRootRunId: WORKBENCH_DEMO_IDS.editFiles,
  };
}

export function maybeAutoSeedWorkbenchDemo(
  workbenchPath: string,
  settingsFile: string,
  log: Logger,
  enabled: boolean,
): SeedWorkbenchDemoResult | null {
  if (!enabled) return null;
  if (isWorkbenchDemoEnabled(workbenchPath)) {
    log.info("workbench UI demo already enabled");
    return null;
  }
  const result = seedWorkbenchDemo(workbenchPath, settingsFile);
  log.info(`workbench UI demo seeded (${result.filesWritten.length} paths)`);
  return result;
}
