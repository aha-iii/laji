import { describe, expect, it } from "vitest";

import { decodeHostMessage, decodeWebviewMessage, encodeMessage, parseEncoded } from "../src/shared/messages";
import type { HostToWebview, WebviewToHost } from "../src/shared/messages";
import { EMPTY_CONVERSATION } from "../src/shared/model";

describe("webview → host messages", () => {
  it("round-trips every valid message through JSON", () => {
    const samples: WebviewToHost[] = [
      { type: "ready" },
      { type: "send", text: "hello @src/a.ts", mode: "ask", modelId: "", options: { attachActiveFile: true, attachSelection: false } },
      { type: "beginTask", text: "new turn", mode: "auto", modelId: "m", options: { attachActiveFile: false, attachSelection: false } },
      { type: "cancelRun", runId: "r1" },
      { type: "cancelTool", runId: "r1", callId: "c1", mode: "kill" },
      { type: "cancelTool", runId: "r1", callId: "c1", mode: "background" },
      { type: "approve", runId: "r1", callId: "c1", choice: "allowAll" },
      { type: "approvePlan", runId: "r1", callId: "plan", choice: "approve", editedPlan: "" },
      { type: "approvePlan", runId: "r1", callId: "plan", choice: "edit", editedPlan: "## Plan\n1. only tests" },
      { type: "setMode", mode: "readonly" },
      { type: "newSession" },
      { type: "continueFrom", runId: "r2" },
      { type: "resumeRun", runId: "r2" },
      { type: "resumeRun", runId: "r2", followUpText: "见图", mediaPaths: [".laji/paste/image-373.png"] },
      { type: "resumeBudget", runId: "r2", mediaPaths: [".laji/paste/image-373.png"] },
      { type: "requestHistory" },
      { type: "requestCheckpoints", runId: "r3" },
      { type: "replayRun", runId: "r3" },
      { type: "openSubagentRun", runId: "child-1" },
      { type: "closeSubagentRun" },
      { type: "openDiff", toolName: "builtin:write_file", argumentsJson: "{}", preview: "", callId: "c2" },
      { type: "openFile", path: "src/a.ts" },
      { type: "openFile", path: "src/b.ts", line: 80, endLine: 159 },
      { type: "openFile", path: "src/Demo.java", line: 149, endLine: 153, openMode: "file" },
      { type: "openRunReview", runId: "r1", checkpointId: "cp-1", paths: ["src/a.ts", "src/b.ts"] },
      { type: "restoreCheckpoint", runId: "r1", checkpointId: "cp-1" },
      { type: "restartDaemon" },
      { type: "reconnect" },
      { type: "setMode", mode: "plan" },
      { type: "setModel", modelId: "anthropic/claude-sonnet-4-5" },
      { type: "openSettings" },
      { type: "pickFile" },
      { type: "searchFiles", requestId: 1, query: "src", limit: 20 },
      { type: "readAttachmentPreview", requestId: 2, path: ".laji/paste/image-1.png" },
      { type: "log", level: "warn", message: "x" },
    ];
    for (const s of samples) {
      expect(decodeWebviewMessage(parseEncoded(encodeMessage(s)))).toEqual(s);
    }
  });

  it("allows empty text when media, attach flags, or tools are present", () => {
    const base = { type: "send" as const, text: "   ", mode: "ask" as const, modelId: "" };
    const emptyAttach = { attachActiveFile: false, attachSelection: false };
    expect(
      decodeWebviewMessage({
        ...base,
        options: { ...emptyAttach, mediaPaths: [".laji/paste/image-1.png"] },
      }),
    ).toEqual({
      ...base,
      options: { ...emptyAttach, mediaPaths: [".laji/paste/image-1.png"] },
    });
    expect(decodeWebviewMessage({ ...base, options: { attachActiveFile: true, attachSelection: false } })).toEqual({
      ...base,
      options: { attachActiveFile: true, attachSelection: false },
    });
    expect(decodeWebviewMessage({ ...base, options: { attachActiveFile: false, attachSelection: true } })).toEqual({
      ...base,
      options: { attachActiveFile: false, attachSelection: true },
    });
    expect(
      decodeWebviewMessage({
        ...base,
        options: { ...emptyAttach, skills: ["review"] },
      }),
    ).toEqual({
      ...base,
      options: { ...emptyAttach, skills: ["review"] },
    });
  });

  it("rejects unknown types, missing fields and bad enum values", () => {
    const options = { attachActiveFile: true, attachSelection: true };
    expect(decodeWebviewMessage(null)).toBeNull();
    expect(decodeWebviewMessage("send")).toBeNull();
    expect(decodeWebviewMessage({ type: "nope" })).toBeNull();
    expect(decodeWebviewMessage({ type: "send", text: "x" })).toBeNull();
    expect(decodeWebviewMessage({ type: "send", text: "x", mode: "yolo", modelId: "", options })).toBeNull();
    expect(
      decodeWebviewMessage({
        type: "send",
        text: "   ",
        mode: "ask",
        modelId: "",
        options: { attachActiveFile: false, attachSelection: false },
      }),
    ).toBeNull();
    expect(decodeWebviewMessage({ type: "send", text: "x", mode: "ask", modelId: "", options: { attachActiveFile: "yes" } })).toBeNull();
    expect(decodeWebviewMessage({ type: "send", text: "x", mode: "ask", options })).toBeNull();
    expect(decodeWebviewMessage({ type: "approve", runId: "r", callId: "c", choice: "maybe" })).toBeNull();
    expect(decodeWebviewMessage({ type: "approvePlan", runId: "r", callId: "plan", choice: "later", editedPlan: "" })).toBeNull();
    // edit without text is rejected client-side: the daemon would run the original plan.
    expect(decodeWebviewMessage({ type: "approvePlan", runId: "r", callId: "plan", choice: "edit", editedPlan: "  " })).toBeNull();
    expect(decodeWebviewMessage({ type: "cancelRun", runId: 42 })).toBeNull();
    expect(decodeWebviewMessage({ type: "cancelTool", runId: "r", callId: "c", mode: "detach" })).toBeNull();
    expect(decodeWebviewMessage({ type: "cancelTool", runId: "r", callId: "c" })).toBeNull();
    // 附件路径必须是字符串数组：`array` 单靠自己是数组就收，嵌套对象会直接进 mediaPaths。
    expect(decodeWebviewMessage({ type: "resumeRun", runId: "r", mediaPaths: [{ path: "x" }] })).toBeNull();
    expect(decodeWebviewMessage({ type: "resumeRun", runId: "r", mediaPaths: "x" })).toBeNull();
    // prototype keys must not be accepted as message types
    expect(decodeWebviewMessage({ type: "constructor" })).toBeNull();
    expect(decodeWebviewMessage({ type: "__proto__" })).toBeNull();
  });
});

describe("host → webview messages", () => {
  it("round-trips valid messages", () => {
    const samples: HostToWebview[] = [
      {
        type: "init",
        config: {
          workspaceName: "waf",
          workspaceRoot: "/w",
          models: [{ id: "", label: "daemon default", provider: "", modelId: "", baseUrl: "" }],
          defaultMode: "ask",
          defaultToolSurface: "auto",
          defaultModelId: "",
        },
        connection: { status: "connected", version: "0.1.0", socketPath: "/tmp/s", detail: null },
        conversation: EMPTY_CONVERSATION,
        parentRunId: null,
        mode: "auto",
        modelId: "",
        editor: { path: "src/a.ts", languageId: "typescript", selection: { startLine: 1, endLine: 2, text: "x\ny" } },
      },
      { type: "connection", connection: { status: "disconnected", version: null, socketPath: "/tmp/s", detail: "refused" } },
      { type: "editorContext", editor: { path: null, languageId: "", selection: null } },
      { type: "modelSelected", modelId: "openai_compatible/gpt-4o-mini" },
      { type: "filePicked", path: "src/b.ts" },
      { type: "filePicked", path: null },
      { type: "fileSearchResults", requestId: 1, paths: ["src/a.ts"], error: null },
      { type: "attachmentPreviewResult", requestId: 2, dataUrl: "data:image/png;base64,abc", error: null },
      { type: "runEvent", runId: "r1", event: { seq: 1, timestampMs: 0, kind: "delta", text: "hi" } },
      {
        type: "runEventBatch",
        runId: "r1",
        events: [
          { seq: 1, timestampMs: 0, kind: "delta", text: "hi" },
          { seq: 2, timestampMs: 0, kind: "reasoning", text: "hmm" },
        ],
      },
      { type: "streamEnded", runId: "r1", error: null },
      { type: "approvalDecided", runId: "r1", callId: "c1", decision: "allowed", source: "panel" },
      { type: "session", parentRunId: "r1" },
      { type: "history", runs: [{ runId: "r1", prompt: "p", status: "completed", createdAtMs: 1, parentRunId: null, mode: "auto", modelId: "anthropic/claude-sonnet-4-5", subagent: false }] },
      { type: "planDecided", runId: "r1", callId: "plan", decision: "edited" },
      { type: "checkpoints", runId: "r1", checkpoints: [{ checkpointId: "cp", label: "p", createdAtMs: 1, fileCount: 2 }], error: null },
      { type: "checkpoints", runId: "r1", checkpoints: [], error: "unimplemented" },
      {
        type: "runEvent",
        runId: "r1",
        event: { seq: 0, timestampMs: 0, kind: "checkpointRestored", checkpointId: "cp", undoCheckpointId: "u", restored: 1, deleted: 0, skipped: 0, failed: 0 },
      },
      { type: "runEvent", runId: "r1", event: { seq: 2, timestampMs: 0, kind: "reasoning", text: "hmm" } },
      { type: "notice", level: "error", message: "boom" },
      { type: "sending", active: true },
      { type: "subagentDetail", open: true, runId: "child-1", conversation: EMPTY_CONVERSATION, error: null },
    ];
    for (const s of samples) {
      expect(decodeHostMessage(parseEncoded(encodeMessage(s)))).toEqual(s);
    }
  });

  it("rejects malformed host messages", () => {
    expect(decodeHostMessage({ type: "runEvent", runId: "r1" })).toBeNull();
    expect(decodeHostMessage({ type: "runEventBatch", runId: "r1" })).toBeNull();
    expect(decodeHostMessage({ type: "runEventBatch", runId: "r1", events: "nope" })).toBeNull();
    expect(decodeHostMessage({ type: "approvalDecided", runId: "r", callId: "c", decision: "pending", source: "panel" })).toBeNull();
    expect(decodeHostMessage({ type: "planDecided", runId: "r", callId: "plan", decision: "pending" })).toBeNull();
    expect(decodeHostMessage({ type: "history", runs: "nope" })).toBeNull();
    expect(decodeHostMessage({ type: "checkpoints", runId: "r", checkpoints: [] })).toBeNull();
    expect(decodeWebviewMessage({ type: "requestCheckpoints" })).toBeNull();
    expect(decodeWebviewMessage({ type: "openRunReview", runId: "", checkpointId: "cp", paths: ["a.ts"] })).toBeNull();
    expect(decodeWebviewMessage({ type: "openRunReview", runId: "r", checkpointId: "cp", paths: [""] })).toBeNull();
    expect(decodeHostMessage({ type: "sending", active: "yes" })).toBeNull();
    expect(decodeHostMessage({ type: "filePicked" })).toBeNull();
    expect(decodeHostMessage({ type: "modelSelected", modelId: 3 })).toBeNull();
    expect(parseEncoded("{not json")).toBeNull();
  });
});
