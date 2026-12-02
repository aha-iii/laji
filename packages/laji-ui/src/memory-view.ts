/** Workspace / global memory files shown in the chat edge dock. */
export interface MemoryFileSection {
  id: "project" | "global";
  path: string;
  text: string | null;
}

/**
 * 记忆面板用的一行操作记录（来自 `memory-ops/<session>.jsonl`）。
 *
 * 直接复用 client-core 的定义，避免主进程与渲染层各维护一份形状。
 */
import type { MemoryOpRow } from "@laji/client-core/shared/memory-ops-log";
export type { MemoryOpRow };

/** Injected summary for another chat session in the same workspace (state.db). */
export interface SessionMemoryRow {
  sessionRootRunId: string;
  title: string;
  status: string;
  outcomeExcerpt: string;
  turnCount: number;
  updatedAtMs: number;
  filesChanged: string[];
}

/** What the daemon injects into the next run (from config.toml [context] or defaults). */
export interface MemoryInjectionInfo {
  markdownMemoryTokens: number;
  sessionMemoryTokens: number;
  sessionMemoryMaxSessions: number;
}

export interface MemoryView {
  sections: MemoryFileSection[];
  sessionSummaries: SessionMemoryRow[];
  stateDbPath: string | null;
  injection: MemoryInjectionInfo;
  /** 当前 session 的记忆操作审计（为什么记住了 / 为什么被拒 / 注入了什么）。 */
  ops: MemoryOpRow[];
  /** 审计 JSONL 路径；`null` = 该 session 还没有记录。 */
  opsPath: string | null;
}
