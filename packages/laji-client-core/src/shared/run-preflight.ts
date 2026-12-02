import type { RunItem, RunView } from "./model";

/** UI 层仅一种 preflight 文案：「正在理解你的问题…」。内部分阶段仍由 daemon 事件驱动。 */
export type RunPreflightPhase = "understanding";

/** @deprecated 仅保留给旧测试 / 文档对照；UI 不再逐步展示。 */
export type RunPreflightInternalPhase =
  | "run_created"
  | "query_refine"
  | "context_bind"
  | "model_connect"
  | "plan_draft"
  | "thinking";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** 一旦出现这些 timeline 条目，Preflight 让位给 ActivityStreamFeed / 工作台。不含 `plan`（Plan 模式整理计划仍属「理解」阶段）。 */
function runHasVisibleOutput(items: RunItem[]): boolean {
  return items.some(
    (i) =>
      i.kind === "assistant" ||
      i.kind === "tool" ||
      i.kind === "subagent" ||
      i.kind === "questions" ||
      i.kind === "approval",
  );
}

/**
 * 是否展示「正在理解你的问题…」单行。
 * - `run_created` … `model_connect`（含 Plan 整理计划前）统一为 understanding
 * - 一旦出现 `reasoning` / 工具 / 正文 → 返回 null（改由流式「思考中…」+ 工作台展示）
 */
export function resolveRunPreflightPhase(run: RunView): RunPreflightPhase | null {
  if (TERMINAL.has(run.status)) return null;
  if (run.status === "awaiting") return null;
  if (runHasVisibleOutput(run.items)) return null;
  if (run.items.some((i) => i.kind === "reasoning")) return null;

  if (run.status === "created" || run.status === "executing") {
    return "understanding";
  }

  return null;
}

/** 内部分阶段推断（测试 / 诊断）；不影响 UI 文案。 */
export function resolveRunPreflightInternalPhase(run: RunView): RunPreflightInternalPhase | null {
  if (TERMINAL.has(run.status)) return null;
  if (run.status === "awaiting") return null;
  if (runHasVisibleOutput(run.items)) return null;
  if (run.items.some((i) => i.kind === "reasoning")) return "thinking";
  if (run.items.some((i) => i.kind === "plan")) return "plan_draft";

  if (run.mode === "plan" && run.contextBreakdown) return "plan_draft";
  if (run.contextBreakdown) return "model_connect";
  if (run.queryRefined) return "context_bind";
  if (run.status === "created") return "run_created";
  if (run.status === "executing") return "query_refine";
  return "run_created";
}
