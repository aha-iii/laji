// Scheduled job execution helpers (main + renderer): workspace resolution and CreateRun options.

import type { SendOptions } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";
import { AUTO_MODEL_ID } from "@laji/client-core/shared/model";
import { composePrompt, partitionAttachmentPaths } from "@laji/client-core/shared/prompt";
import { UI_MEMORY_POLICIES, type UiMemoryPolicy, type UiSandboxScope } from "@laji/client-core/shared/run-policy";

export interface JobComposerPick {
  mode: UiMode;
  skills: string[];
  connectors: string[];
  expertIds: string[];
  /** 空 = 执行时用当前默认模型（与主 Composer 一致）。 */
  modelId: string;
  sandboxScope: UiSandboxScope;
  /** 输入条附件（图片走 mediaPaths、其余走 `@path`），与聊天框 Composer 同一套语义。 */
  attachmentPaths: string[];
  /**
   * 记忆档位。只存在任务行里：daemon 的 session.proto 尚无该字段
   * （见 run-policy.ts `UiMemoryPolicy`），触发时只作用到 main 的会话状态。
   */
  memoryPolicy: UiMemoryPolicy;
}

const SANDBOX_SCOPES: UiSandboxScope[] = ["workspace", "read_only", "unrestricted"];

const UI_MODES: UiMode[] = ["ask", "auto", "readonly", "plan", "debug"];

export function blankJobComposerPick(): JobComposerPick {
  return {
    mode: "auto",
    skills: [],
    connectors: [],
    expertIds: [],
    modelId: "",
    sandboxScope: "workspace",
    attachmentPaths: [],
    memoryPolicy: "inherit",
  };
}

export function resolveScheduledJobModelId(pick: JobComposerPick, fallbackModelId: string): string {
  const fromPick = pick.modelId.trim();
  if (fromPick) return fromPick;
  const fb = fallbackModelId.trim();
  return fb || AUTO_MODEL_ID;
}

export function normalizeJobPick(raw: unknown): JobComposerPick {
  const base = blankJobComposerPick();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return base;
  const o = raw as Record<string, unknown>;
  const mode = o.mode;
  const skills = Array.isArray(o.skills) ? o.skills.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
  const connectors = Array.isArray(o.connectors)
    ? o.connectors.filter((s): s is string => typeof s === "string" && s.trim() !== "")
    : [];
  const expertIds = Array.isArray(o.expertIds)
    ? o.expertIds.filter((s): s is string => typeof s === "string" && s.trim() !== "")
    : [];
  const modelId = typeof o.modelId === "string" ? o.modelId.trim() : "";
  const sandboxRaw = o.sandboxScope;
  const sandboxScope =
    typeof sandboxRaw === "string" && (SANDBOX_SCOPES as string[]).includes(sandboxRaw)
      ? (sandboxRaw as UiSandboxScope)
      : base.sandboxScope;
  const attachmentPaths = Array.isArray(o.attachmentPaths)
    ? o.attachmentPaths.filter((s): s is string => typeof s === "string" && s.trim() !== "")
    : [];
  const memoryRaw = o.memoryPolicy;
  const memoryPolicy =
    typeof memoryRaw === "string" && (UI_MEMORY_POLICIES as string[]).includes(memoryRaw)
      ? (memoryRaw as UiMemoryPolicy)
      : base.memoryPolicy;
  return {
    mode: typeof mode === "string" && (UI_MODES as string[]).includes(mode) ? (mode as UiMode) : base.mode,
    skills,
    connectors,
    expertIds,
    modelId,
    sandboxScope,
    attachmentPaths,
    memoryPolicy,
  };
}

/** 触发时的实际 prompt：非图片附件以 `@path` 追加，与 Composer `composePrompt` 一致。 */
export function scheduledJobPrompt(prompt: string, pick: JobComposerPick): string {
  return composePrompt(prompt, pick.attachmentPaths);
}

/** Empty job path → built-in Workbench; `fallbackWorkbenchPath` is always valid on desktop. */
export function resolveScheduledJobWorkspacePath(
  jobWorkspacePath: string,
  recent: ReadonlyArray<{ path: string; kind?: "workbench" | "folder" }>,
  fallbackWorkbenchPath: string,
): string {
  const trimmed = jobWorkspacePath.trim();
  if (trimmed) return trimmed;
  const workbench = recent.find((r) => r.kind === "workbench");
  if (workbench?.path.trim()) return workbench.path.trim();
  return fallbackWorkbenchPath.trim();
}

export function scheduledJobSendOptions(
  pick: JobComposerPick,
  scheduleJobId: string,
  scheduleFireId?: string,
): SendOptions {
  const options: SendOptions = {
    attachActiveFile: false,
    attachSelection: false,
    scheduleJobId,
    ...(scheduleFireId?.trim() ? { scheduleFireId: scheduleFireId.trim() } : {}),
  };
  const { mediaPaths } = partitionAttachmentPaths(pick.attachmentPaths);
  if (mediaPaths.length > 0) options.mediaPaths = mediaPaths;
  if (pick.skills.length > 0) options.skills = pick.skills.slice();
  if (pick.connectors.length > 0) options.connectors = pick.connectors.slice();
  // Per-job expert picks: present-but-empty wires "none" (no experts), non-empty
  // wires the full id list (agentd renders a delegation catalog for all of them).
  options.experts = pick.expertIds.slice();
  return options;
}
