// 告示条的「来源标签 / 为什么 / 高危」映射是纯函数，最容易悄悄错位（标签串到别的闸门上、
// 高危判定放宽成所有 confirm）。这里把每条来源钉死，并锁住「未知来源不标注」的退化行为。
import { describe, expect, it } from "vitest";

import { approvalReasonMeta } from "@laji/ui/approval-reason-meta";
import { translate } from "@laji/ui/i18n";
import type { MessageKey } from "@laji/ui/i18n";

const label = (source: string | undefined, reason = "", risk?: "low" | "medium" | "high" | "critical") =>
  approvalReasonMeta(source, reason, risk).labelKey;
const why = (source: string, reason = "", risk?: "low" | "medium" | "high" | "critical") =>
  approvalReasonMeta(source, reason, risk).whyKey;

describe("approvalReasonMeta", () => {
  it("maps each security gate to its own label and why", () => {
    expect(label("security:shell_scope")).toBe("approval.src.outsideWorkspace");
    expect(label("security:egress")).toBe("approval.src.egress");
    expect(label("security:supply_chain")).toBe("approval.src.supplyChain");
    expect(label("security:system_ops")).toBe("approval.src.systemOps");
    expect(label("security:delete_budget")).toBe("approval.src.deleteBudget");
    expect(label("security:mcp_grant")).toBe("approval.src.mcpGrant");
    expect(why("security:egress")).toBe("approval.why.egress");
  });

  it("splits `policy:approval` by the reason itself", () => {
    expect(label("policy:approval", "sandbox:network")).toBe("approval.src.network");
    expect(label("policy:approval", "shell command not in allow list: rm -rf build")).toBe(
      "approval.src.allowList",
    );
    expect(label("policy:approval", "debug mode: confirm fix before writing")).toBe(
      "approval.src.debugWrite",
    );
    // 默认档位（`write tool … requires approval`）不给标签：那句原因本身就被前端屏蔽了。
    expect(label("policy:approval", "write tool builtin:write_file requires approval")).toBeUndefined();
  });

  it("marks only high / critical as severe", () => {
    const severe = (risk?: "low" | "medium" | "high" | "critical") =>
      approvalReasonMeta("security:egress", "", risk).severe;
    expect(severe("high")).toBe(true);
    expect(severe("critical")).toBe(true);
    expect(severe("medium")).toBe(false);
    expect(severe("low")).toBe(false);
    expect(severe(undefined)).toBe(false);
  });

  it("keeps unknown sources unlabelled instead of guessing", () => {
    expect(label(undefined)).toBeUndefined();
    expect(label("")).toBeUndefined();
    expect(label("preset:tools_allow")).toBeUndefined();
    // 非 policy 来源不拿原因去猜子来源。
    expect(label("security:shell_scope", "not in allow list")).toBe("approval.src.outsideWorkspace");
  });

  it("has a real zh-CN string for every key it can return", () => {
    const keys: MessageKey[] = [
      label("security:shell_scope")!,
      label("security:egress")!,
      label("security:supply_chain")!,
      label("security:system_ops")!,
      label("security:delete_budget")!,
      label("security:mcp_grant")!,
      label("policy:approval", "sandbox:network")!,
      label("policy:approval", "shell command not in allow list: x")!,
      label("policy:approval", "debug mode: confirm fix before writing")!,
      why("security:shell_scope")!,
      why("security:egress")!,
      why("security:supply_chain")!,
      why("security:system_ops")!,
      why("security:delete_budget")!,
      why("security:mcp_grant")!,
      why("policy:approval", "sandbox:network")!,
      why("policy:approval", "shell command not in allow list: x")!,
      why("policy:approval", "debug mode: confirm fix before writing")!,
      "approval.risk.high",
      "approval.timeoutHint",
    ];
    for (const key of keys) {
      const zh = translate("zh-CN", key, { minutes: 8 });
      const en = translate("en", key, { minutes: 8 });
      expect(zh, `missing zh-CN text for ${key}`).not.toBe("");
      expect(zh, `untranslated (falls back to English) for ${key}`).not.toBe(en);
      expect(zh).not.toContain("{minutes}");
    }
  });
});
