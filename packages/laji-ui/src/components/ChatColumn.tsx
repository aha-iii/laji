import { type ReactNode } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import type { MemoryOpsLoadResult } from "@laji/client-core/shared/memory-ops-log";
import type { ModelInteractionsLoadResult } from "../model-interaction-log";
import type { MemoryView } from "../memory-view";
import { runHasContextDebug } from "../run-context-debug";
import { ChatFloatToolRail } from "./ChatFloatToolRail";

/** Chat scroll + composer column; hosts the right-edge floating tool rail. */
export function ChatColumn({
  contextDebugRun,
  inspectorRun = null,
  sessionRuns = [],
  contextSessionKey = null,
  sessionRootRunId = null,
  showFloatToolRail = true,
  loadMemory,
  onOpenMemoryFile,
  loadModelInteractions,
  loadMemoryOps,
  onRequestHide,
  children,
}: {
  contextDebugRun: RunView | null;
  /** Active turn for Session Inspector. */
  inspectorRun?: RunView | null;
  /** All runs in the sidebar session. */
  sessionRuns?: readonly RunView[];
  /** Sidebar session id — float panel content tracks this selection. */
  contextSessionKey?: string | null;
  /** Session root run id for Session Inspector / model-interactions JSONL. */
  sessionRootRunId?: string | null;
  /** View → Floating Tools; when false the edge dock is hidden. */
  showFloatToolRail?: boolean;
  /** When set, the edge dock exposes a memory viewer (desktop IPC). */
  loadMemory?: () => Promise<MemoryView>;
  onOpenMemoryFile?: (path: string) => void;
  loadModelInteractions?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<ModelInteractionsLoadResult>;
  loadMemoryOps?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<MemoryOpsLoadResult>;
  /** ⋯ → 隐藏工具条；未传则不显示 ⋯。 */
  onRequestHide?: () => void;
  children: ReactNode;
}) {
  const hasContext = contextDebugRun != null && runHasContextDebug(contextDebugRun);
  const hasMemory = loadMemory != null;
  const hasSession = Boolean(contextSessionKey || contextDebugRun?.runId);
  const rail = showFloatToolRail && (hasContext || hasMemory || hasSession);
  return (
    <div className={`chat-column${rail ? " chat-column-has-rail" : ""}`}>
      {children}
      {showFloatToolRail ? (
        <ChatFloatToolRail
          run={contextDebugRun}
          inspectorRun={inspectorRun}
          sessionRuns={sessionRuns}
          sessionKey={contextSessionKey}
          sessionRootRunId={sessionRootRunId}
          loadMemory={loadMemory}
          onOpenMemoryFile={onOpenMemoryFile}
          loadModelInteractions={loadModelInteractions}
          loadMemoryOps={loadMemoryOps}
          onRequestHide={onRequestHide}
        />
      ) : null}
    </div>
  );
}
