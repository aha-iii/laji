import type { ModelInteractionsLoadResult } from "@laji/ui/model-interaction-log";

import { onHostMessage, post } from "./vscode";

let seq = 0;
const pending = new Map<number, { resolve: (v: ModelInteractionsLoadResult) => void; reject: (e: Error) => void }>();

onHostMessage((msg) => {
  if (msg.type !== "modelInteractionsResult") return;
  const slot = pending.get(msg.requestId);
  if (!slot) return;
  pending.delete(msg.requestId);
  if (msg.error) {
    slot.reject(new Error(msg.error));
    return;
  }
  slot.resolve({
    available: msg.available,
    path: msg.path,
    records: msg.records as ModelInteractionsLoadResult["records"],
  });
});

export function loadModelInteractions(
  sessionRootRunId: string,
  runId: string,
): Promise<ModelInteractionsLoadResult> {
  const requestId = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    post({ type: "loadModelInteractions", requestId, sessionRootRunId, runId });
    window.setTimeout(() => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      reject(new Error("loadModelInteractions timed out"));
    }, 15_000);
  });
}
