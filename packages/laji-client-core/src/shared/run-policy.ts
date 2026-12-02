import type { ApprovalModeProto, MemoryPolicyProto, SandboxPolicyProto } from "./protocol";
import type { UiMode } from "./model";

/** Composer「运行策略」预设 id；映射 sandbox_policy × approval_mode。 */
export type UiRunPolicyId = "standard" | "auto" | "readonly" | "plan" | "debug" | "full";

export interface RunPolicyCreateRunFields {
  approval_mode: ApprovalModeProto;
  sandbox_policy: SandboxPolicyProto;
}

const POLICY_TABLE: Record<
  UiRunPolicyId,
  { mode: UiMode; sandbox: SandboxPolicyProto; approval: ApprovalModeProto }
> = {
  standard: {
    mode: "ask",
    sandbox: "SANDBOX_POLICY_WORKSPACE_SCOPED",
    approval: "APPROVAL_MODE_ASK",
  },
  auto: {
    mode: "auto",
    sandbox: "SANDBOX_POLICY_WORKSPACE_SCOPED",
    approval: "APPROVAL_MODE_AUTO",
  },
  readonly: {
    mode: "readonly",
    sandbox: "SANDBOX_POLICY_READ_ONLY",
    approval: "APPROVAL_MODE_READ_ONLY",
  },
  plan: {
    mode: "plan",
    sandbox: "SANDBOX_POLICY_READ_ONLY",
    approval: "APPROVAL_MODE_PLAN",
  },
  debug: {
    mode: "debug",
    sandbox: "SANDBOX_POLICY_WORKSPACE_SCOPED",
    approval: "APPROVAL_MODE_DEBUG",
  },
  full: {
    mode: "auto",
    sandbox: "SANDBOX_POLICY_UNRESTRICTED",
    approval: "APPROVAL_MODE_AUTO",
  },
};

export function runPolicyToCreateRun(id: UiRunPolicyId): RunPolicyCreateRunFields {
  const row = POLICY_TABLE[id] ?? POLICY_TABLE.standard;
  return { approval_mode: row.approval, sandbox_policy: row.sandbox };
}

/** CreateRun 双字段：由 Composer「+」菜单的 UiMode 推导（沙箱默认随 mode 联动）。 */
export function createRunFieldsFromUiMode(mode: UiMode): RunPolicyCreateRunFields {
  return runPolicyToCreateRun(runPolicyFromUiMode(mode));
}

/** Composer 沙箱快捷项（与 Ask/Auto/Plan/Debug 审批模式正交）。 */
export type UiSandboxScope = "workspace" | "read_only" | "unrestricted";

export const UI_SANDBOX_SCOPES: readonly UiSandboxScope[] = [
  "workspace",
  "read_only",
  "unrestricted",
] as const;

function approvalModeFromUiMode(mode: UiMode): ApprovalModeProto {
  switch (mode) {
    case "auto":
      return "APPROVAL_MODE_AUTO";
    case "plan":
      return "APPROVAL_MODE_PLAN";
    case "debug":
      return "APPROVAL_MODE_DEBUG";
    case "readonly":
      return "APPROVAL_MODE_READ_ONLY";
    case "ask":
    default:
      return "APPROVAL_MODE_ASK";
  }
}

function sandboxPolicyFromScope(scope: UiSandboxScope): SandboxPolicyProto {
  switch (scope) {
    case "read_only":
      return "SANDBOX_POLICY_READ_ONLY";
    case "unrestricted":
      return "SANDBOX_POLICY_UNRESTRICTED";
    default:
      return "SANDBOX_POLICY_WORKSPACE_SCOPED";
  }
}

/** + 菜单审批 mode × 工具栏沙箱 scope → CreateRun。 */
export function createRunFieldsFromComposer(mode: UiMode, sandbox: UiSandboxScope): RunPolicyCreateRunFields {
  if (mode === "readonly") {
    return {
      approval_mode: "APPROVAL_MODE_READ_ONLY",
      sandbox_policy: "SANDBOX_POLICY_READ_ONLY",
    };
  }
  let sandbox_policy = sandboxPolicyFromScope(sandbox);
  if (mode === "plan") {
    sandbox_policy = "SANDBOX_POLICY_READ_ONLY";
  }
  return {
    approval_mode: approvalModeFromUiMode(mode),
    sandbox_policy,
  };
}

export function uiModeFromRunPolicy(id: UiRunPolicyId): UiMode {
  return (POLICY_TABLE[id] ?? POLICY_TABLE.standard).mode;
}

/** 从旧版仅 mode 的设置迁移到运行策略 id。 */
export function runPolicyFromUiMode(mode: UiMode): UiRunPolicyId {
  switch (mode) {
    case "auto":
      return "auto";
    case "readonly":
      return "readonly";
    case "plan":
      return "plan";
    case "debug":
      return "debug";
    case "ask":
    default:
      return "standard";
  }
}

export function isDefaultRunPolicy(id: UiRunPolicyId): boolean {
  return id === "standard" || id === "auto";
}

/** 从旧 runPolicy 或缺省迁移沙箱 scope（与审批 mode 分离后的 UI 状态）。 */
export function sandboxScopeFromRunPolicy(id: UiRunPolicyId): UiSandboxScope {
  if (id === "full") return "unrestricted";
  if (id === "readonly" || id === "plan") return "read_only";
  return "workspace";
}

/**
 * Composer 记忆档位：读（注入 system prompt 的 # Memory 段）× 写（remember 落库 + Run 结束 digest）
 * 的组合，与沙箱 / 审批模式正交。
 * - inherit：跟随全局配置（config.toml [memory]），现状行为
 * - write_only：不注入旧记忆，但本次会话仍然 remember / digest
 * - off：不读不写（remember 工具必须明确返回「本次会话记忆已关闭」）
 *
 * daemon 侧 session.proto 尚无 MemoryPolicy 字段：该档位先在会话层持久化并随 UI 生效，
 * proto 落地前不映射进 CreateRun（proto-loader 会丢弃未知字段）。
 */
export type UiMemoryPolicy = "inherit" | "write_only" | "off";

export const UI_MEMORY_POLICIES: readonly UiMemoryPolicy[] = [
  "inherit",
  "write_only",
  "off",
] as const;

/** Composer 记忆档位 → proto `MemoryPolicy`（`create_run` 与运行中 `SetRunPolicy` 共用）。 */
export function memoryPolicyProtoFromUi(policy: UiMemoryPolicy): MemoryPolicyProto {
  switch (policy) {
    case "write_only":
      return "MEMORY_POLICY_WRITE_ONLY";
    case "off":
      return "MEMORY_POLICY_OFF";
    default:
      return "MEMORY_POLICY_INHERIT";
  }
}

export const RUN_POLICY_IDS: readonly UiRunPolicyId[] = [
  "standard",
  "auto",
  "readonly",
  "plan",
  "debug",
  "full",
] as const;
