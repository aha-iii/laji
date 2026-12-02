import * as fs from "node:fs";
import * as path from "node:path";

import {
  parseModelInteractionJsonl,
  sessionModelLogBasename,
  type ModelInteractionsLoadResult,
} from "@laji/client-core/shared/model-interaction-log";

import { lajiRoot } from "./laji-paths";

function modelInteractionsDir(): string {
  return path.join(lajiRoot(), "model-interactions");
}

/** Read dev diagnostic JSONL for Session Inspector TO MODEL cards (not on the event stream). */
export function readModelInteractions(
  sessionRootRunId: string,
  runId?: string,
): ModelInteractionsLoadResult {
  const trimmedSession = sessionRootRunId.trim();
  const filePath = path.join(modelInteractionsDir(), sessionModelLogBasename(trimmedSession));
  if (!fs.existsSync(filePath)) {
    return { available: false, path: filePath, records: [] };
  }
  const text = fs.readFileSync(filePath, "utf8");
  let records = parseModelInteractionJsonl(text);
  const filterRunId = runId?.trim();
  if (filterRunId) {
    records = records.filter((row) => row.run_id === filterRunId);
  }
  return { available: true, path: filePath, records };
}
