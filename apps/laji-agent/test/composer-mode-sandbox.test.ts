import { describe, expect, it } from "vitest";

import { createRunFieldsFromComposer } from "@laji/client-core/shared/run-policy";
import { appReducer, initialState } from "@laji/ui/state";

/**
 * 回归：审批 mode 与沙箱 scope 是两条独立的轴。
 * plan / readonly 只读语义由「显示层派生 + CreateRun 强制」保证，
 * reducer 不得改写用户的沙箱选择 —— 否则 plan 退出（尤其批准后自动切回 auto）
 * 会永久停留在 View only。
 */
describe("composer mode vs sandbox scope", () => {
  it("entering plan keeps the user's sandbox pick (display derives read-only)", () => {
    let state = appReducer(initialState, { type: "setSandboxScope", sandboxScope: "workspace" });
    state = appReducer(state, { type: "setMode", mode: "plan" });
    expect(state.mode).toBe("plan");
    expect(state.runPolicy).toBe("plan");
    expect(state.sandboxScope).toBe("workspace");
  });

  it("auto switch-back from plan restores the pick instead of staying read-only", () => {
    let state = appReducer(initialState, { type: "setSandboxScope", sandboxScope: "workspace" });
    state = appReducer(state, { type: "setMode", mode: "plan" });
    state = appReducer(state, { type: "setMode", mode: "auto" });
    expect(state.mode).toBe("auto");
    expect(state.sandboxScope).toBe("workspace");
  });

  it("keeps a non-default pick (Full permissions) across plan", () => {
    let state = appReducer(initialState, { type: "setSandboxScope", sandboxScope: "unrestricted" });
    state = appReducer(state, { type: "setMode", mode: "plan" });
    expect(state.sandboxScope).toBe("unrestricted");
    state = appReducer(state, { type: "setMode", mode: "auto" });
    expect(state.sandboxScope).toBe("unrestricted");
  });

  it("leaving readonly does not drag read-only into the next mode either", () => {
    let state = appReducer(initialState, { type: "setSandboxScope", sandboxScope: "workspace" });
    state = appReducer(state, { type: "setMode", mode: "readonly" });
    expect(state.sandboxScope).toBe("workspace");
    state = appReducer(state, { type: "setMode", mode: "ask" });
    expect(state.sandboxScope).toBe("workspace");
  });

  it("still forces READ_ONLY at CreateRun time for plan / readonly", () => {
    expect(createRunFieldsFromComposer("plan", "workspace").sandbox_policy).toBe("SANDBOX_POLICY_READ_ONLY");
    expect(createRunFieldsFromComposer("plan", "unrestricted").sandbox_policy).toBe("SANDBOX_POLICY_READ_ONLY");
    expect(createRunFieldsFromComposer("plan", "workspace").approval_mode).toBe("APPROVAL_MODE_PLAN");
    expect(createRunFieldsFromComposer("readonly", "workspace").sandbox_policy).toBe("SANDBOX_POLICY_READ_ONLY");
    expect(createRunFieldsFromComposer("auto", "workspace").sandbox_policy).toBe("SANDBOX_POLICY_WORKSPACE_SCOPED");
    expect(createRunFieldsFromComposer("auto", "unrestricted").sandbox_policy).toBe("SANDBOX_POLICY_UNRESTRICTED");
  });
});
