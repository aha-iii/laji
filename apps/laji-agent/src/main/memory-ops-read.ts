import * as fs from "node:fs";
import * as path from "node:path";

import {
  parseMemoryOpsJsonl,
  type MemoryOpsLoadResult,
} from "@laji/client-core/shared/memory-ops-log";
import { sessionModelLogBasename } from "@laji/client-core/shared/model-interaction-log";

import { lajiRoot } from "./laji-paths";

function memoryOpsDir(): string {
  return path.join(lajiRoot(), "memory-ops");
}

/** Read mens0 audit JSONL for Session Inspector storage tab / replay. */
export function readMemoryOps(
  sessionRootRunId: string,
  runId?: string,
): MemoryOpsLoadResult {
  const trimmedSession = sessionRootRunId.trim();
  const filePath = path.join(memoryOpsDir(), sessionModelLogBasename(trimmedSession));
  if (!fs.existsSync(filePath)) {
    return { available: false, path: filePath, records: [] };
  }
  const text = fs.readFileSync(filePath, "utf8");
  let records = parseMemoryOpsJsonl(text);
  const filterRunId = runId?.trim();
  if (filterRunId) {
    records = records.filter((row) => row.run_id === filterRunId);
  }
  return { available: true, path: filePath, records };
}
