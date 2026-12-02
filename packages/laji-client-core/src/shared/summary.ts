// Mapping of `RunSummary` fields added with the run-metadata revision
// (`approval_mode`, `model`, `kind`) onto UI values. Kept free of the VS Code API so the
// host controller and unit tests share one implementation.

import { AUTO_MODEL_ID, PROFILE_MODEL_ID_PREFIX } from "./model";
import type { UiMode, UiToolSurface } from "./model";
import type { ApprovalModeProto, ModelSpecProto, RunKindProto } from "./protocol";

/** `RunSummary.approval_mode` → composer mode; null for UNSPECIFIED / absent (older daemon). */
export function modeFromProto(m: ApprovalModeProto | number | undefined): UiMode | null {
  switch (m) {
    case "APPROVAL_MODE_ASK":
    case 1:
      return "ask";
    case "APPROVAL_MODE_AUTO":
    case 2:
      return "auto";
    case "APPROVAL_MODE_READ_ONLY":
    case 3:
      return "readonly";
    case "APPROVAL_MODE_PLAN":
    case 4:
      return "plan";
    case "APPROVAL_MODE_DEBUG":
    case 5:
      return "debug";
    default:
      return null;
  }
}

/** `RunSummary.model` → `provider/model_id` label; null when absent (older daemon). */
export function modelLabelFromProto(m: ModelSpecProto | null | undefined): string | null {
  if (!m || !m.model_id) return null;
  return m.provider ? `${m.provider}/${m.model_id}` : m.model_id;
}

/**
 * `RunSummary.model` → composer picker id (`auto` / `profile:<name>`), for restoring a session.
 *
 * The daemon resolves the request before recording it, so `profile` holds the profile that
 * actually ran (auto routing included). Falls back to the `provider/model_id` label — display
 * only, not a picker id — for runs recorded by daemons that predate the field.
 */
export function modelIdFromProto(m: ModelSpecProto | null | undefined): string | null {
  const profile = m?.profile?.trim() ?? "";
  if (profile === AUTO_MODEL_ID) return AUTO_MODEL_ID;
  if (profile !== "") return `${PROFILE_MODEL_ID_PREFIX}${profile}`;
  return modelLabelFromProto(m);
}

/** `RunSummary.kind` → is this a sub-agent run; absent (older daemon) = root. */
export function isSubagentKind(k: RunKindProto | number | undefined): boolean {
  return k === "RUN_KIND_SUBAGENT" || k === 1;
}

/** Composer `UiToolSurface` → CreateRun `tool_surface` proto（0=智能路由）。 */
/** Composer `UiToolSurface` → CreateRun `tool_surface` proto。
 *  0 = 未表态（老客户端兼容）；4 = 显式委托路由（用户选了「智能」）。
 *  发 4 而非 0，路由才知道「用户确实选了 auto」，而不是把显式 code 误当成未表态。
 */
export function toolSurfaceToProto(surface: UiToolSurface): number {
  switch (surface) {
    case "auto":
      return 4;
    case "code":
      return 1;
    case "chat":
      return 2;
  }
}

/**
 * CreateRun `tool_surface`：伙伴面（proto 5）。
 *
 * 它不是 Composer 上的一个选项（`UiToolSurface` 里没有 "companion"），因为「走不走
 * 伙伴面」由工作区决定（`userData/Pet`），不是用户每轮去挑的。词面与工具白名单都由
 * Rust 侧按这个取值选定，客户端只负责如实上报。
 *
 * 名字分层：面叫 companion（与 code/chat 同层的能力维度），目录仍叫 Pet（桌宠的存档地）。
 */
export const TOOL_SURFACE_COMPANION_PROTO = 5;
