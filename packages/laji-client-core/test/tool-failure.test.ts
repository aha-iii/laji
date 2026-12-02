import { describe, expect, it } from "vitest";

import {
  parsePatchRejectedFromFailure,
  parsePolicyDenyFromFailure,
  parseRunTerminatedBeforeToolFinished,
  parseUnknownToolFromFailure,
  parseUserDeclinedApprovalFromFailure,
  parseWriteGateRejectedFromFailure,
  stripToolFailureNoise,
} from "../src/shared/tool-failure";

describe("tool-failure", () => {
  it("detects user-declined approval tool results", () => {
    const raw =
      "the user declined to approve this call (write tool builtin:apply_patch requires approval). Do not retry the same call; explain what you intended or choose another approach.";
    expect(parseUserDeclinedApprovalFromFailure(raw)).toBe(true);
  });

  it("detects synthetic run-terminated-before-tool output", () => {
    expect(parseRunTerminatedBeforeToolFinished("run cancelled before the tool finished")).toBe("cancelled");
    expect(parseRunTerminatedBeforeToolFinished("run failed before the tool finished")).toBe("failed");
    expect(parseRunTerminatedBeforeToolFinished("tool error")).toBe(null);
  });

  it("parses governance policy deny tool results", () => {
    const raw =
      "denied by policy:deny: sandbox is read-only; write/execute tools are disabled";
    expect(parsePolicyDenyFromFailure(raw)).toEqual({
      kind: "sandbox_read_only",
      reason: "sandbox is read-only; write/execute tools are disabled",
    });
    expect(
      parsePolicyDenyFromFailure(
        "denied by policy:deny: run is in read-only mode; write/execute tools are disabled",
      )?.kind,
    ).toBe("run_read_only_toolset");
  });

  it("parses unknown tool wire names and strips catalog noise", () => {
    const raw =
      "unknown tool: builtin__repomap. Available: builtin:update_todos, builtin:switch_mode, builtin:ask_questions";
    expect(parseUnknownToolFromFailure(raw)).toBe("builtin__repomap");
    expect(stripToolFailureNoise(raw)).toBe("unknown tool: builtin__repomap");
  });

  it("detects a rejected patch (validate pass failed, no file was written)", () => {
    const raw =
      "patch rejected; no files were changed:\n" +
      "  op 0 (docs/prototypes/harness-approval-countdown-preview.js): hunk 5: old text not found " +
      "(closest window similarity 0.83, below 0.9). Re-read the file and copy the exact text.";
    expect(parsePatchRejectedFromFailure(raw)).toBe(true);
    expect(parsePatchRejectedFromFailure("  PATCH REJECTED; no files were changed: op 0 (a.md)")).toBe(true);
    expect(parsePatchRejectedFromFailure("cannot write file: EACCES")).toBe(false);
    expect(parsePatchRejectedFromFailure("patched a.md (1 hunks, +1 -1 lines)")).toBe(false);
  });

  it("detects write-gate rejections (oversize call / root verification artifact)", () => {
    const oversize =
      "rejected: this call's new content (1 op(s), largest " +
      "`docs/prototypes/harness-process-collapse-settings-preview.html`) is 18000 bytes (~4500 tokens), " +
      "above the 12288-byte single-call limit.";
    expect(parseWriteGateRejectedFromFailure(oversize)).toBe(true);
    expect(
      parseWriteGateRejectedFromFailure("rejected: `probe-x.log` looks like a verification artifact (probe/log/temp)."),
    ).toBe(true);
    // Apply 失败（磁盘层）不在其列：那一条没有 preview 复述，块外那行是唯一说明。
    expect(parseWriteGateRejectedFromFailure("write failed: permission denied (os error 5)")).toBe(false);
    expect(parseWriteGateRejectedFromFailure("patch rejected; no files were changed: op 0 (a.md)")).toBe(false);
  });
});
