import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { createRunView } from "@laji/client-core/shared/reducer";
import { appReducer, initialState } from "@laji/ui/state";

const META = {
  runId: "run-1",
  prompt: "hello",
  parentRunId: null,
  mode: "auto" as const,
  modelId: "anthropic/claude-sonnet-4-5",
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 1,
  replay: false,
};

describe("webview appReducer", () => {
  it("strips sparse undefined runs from init and snapshot conversations", () => {
    const sparse = { runs: [] as ReturnType<typeof createRunView>[] };
    sparse.runs[1] = createRunView(META);

    const afterInit = appReducer(initialState, {
      type: "host",
      msg: {
        type: "init",
        config: { workspaceName: "w", workspaceRoot: "/w", models: [], defaultMode: "auto", defaultModelId: "m" },
        connection: { status: "connected", detail: null },
        conversation: sparse,
        parentRunId: null,
        mode: "auto",
        modelId: "m",
        editor: { path: null, languageId: "", selection: null },
      },
    });
    expect(afterInit.conversation.runs).toHaveLength(1);
    expect(afterInit.conversation.runs[0]?.runId).toBe("run-1");

    const afterSnapshot = appReducer(afterInit, {
      type: "host",
      msg: { type: "snapshot", conversation: sparse, parentRunId: null },
    });
    expect(afterSnapshot.conversation.runs).toHaveLength(1);
  });

  it("takes a snapshot that carries a session frame as-is, without merging the previous one", () => {
    const sessionA = { runs: [createRunView({ ...META, runId: "run-a" })] };
    const sessionB = { runs: [createRunView({ ...META, runId: "run-b" })] };
    const frameFor = (runId: string) => ({
      phase: "ready" as const,
      sessionRootRunId: runId,
      draftId: null,
      title: null,
      runIds: [runId],
      error: null,
      origin: "daemon" as const,
    });

    const onB = appReducer(initialState, {
      type: "host",
      msg: { type: "snapshot", conversation: sessionB, parentRunId: null, sessionView: frameFor("run-b") },
    });
    expect(onB.conversation.runs.map((r) => r.runId)).toEqual(["run-b"]);

    // Switching to another session replaces the timeline outright. Which frame wins is decided in
    // the host, which owns focus; the renderer no longer second-guesses it with a sequence number.
    const onA = appReducer(onB, {
      type: "host",
      msg: { type: "snapshot", conversation: sessionA, parentRunId: null, sessionView: frameFor("run-a") },
    });
    expect(onA.conversation.runs.map((r) => r.runId)).toEqual(["run-a"]);
  });

  it("keeps the defensive merge for a host that sends no session frame", () => {
    const withItems = { runs: [createRunView({ ...META, runId: "run-a" })] };

    const seeded = appReducer(initialState, {
      type: "host",
      msg: { type: "snapshot", conversation: withItems, parentRunId: null },
    });
    expect(seeded.conversation.runs.map((r) => r.runId)).toEqual(["run-a"]);

    // The VS Code host still posts bare snapshots; an empty one there means "nothing to say",
    // not "the session is empty", so it must not blank a timeline that has rows.
    const blanked = appReducer(seeded, {
      type: "host",
      msg: { type: "snapshot", conversation: EMPTY_CONVERSATION, parentRunId: null },
    });
    expect(blanked.conversation.runs.map((r) => r.runId)).toEqual(["run-a"]);
  });

  it("leaves a clean conversation unchanged", () => {
    const clean = { runs: [createRunView(META)] };
    const next = appReducer(initialState, {
      type: "host",
      msg: {
        type: "init",
        config: { workspaceName: "w", workspaceRoot: "/w", models: [], defaultMode: "auto", defaultModelId: "m" },
        connection: { status: "connected", detail: null },
        conversation: clean,
        parentRunId: null,
        mode: "auto",
        modelId: "m",
        editor: { path: null, languageId: "", selection: null },
      },
    });
    expect(next.conversation).toEqual(clean);
    expect(next.conversation).not.toBe(EMPTY_CONVERSATION);
  });

  it("ignores empty init without resetSession while the webview already has runs", () => {
    const live = {
      runs: [{ ...createRunView(META), status: "executing" as const, items: [], lastSeq: 0 }],
    };
    const seeded = appReducer(initialState, {
      type: "host",
      msg: { type: "runCreated", run: META },
    });
    const next = appReducer(
      { ...seeded, conversation: live },
      {
        type: "host",
        msg: {
          type: "init",
          config: { workspaceName: "w", workspaceRoot: "/w", models: [], defaultMode: "auto", defaultModelId: "m" },
          connection: { status: "connected", detail: null },
          conversation: EMPTY_CONVERSATION,
          parentRunId: null,
          mode: "auto",
          modelId: "m",
          editor: { path: null, languageId: "", selection: null },
        },
      },
    );
    expect(next.conversation.runs).toHaveLength(1);
    expect(next.conversation.runs[0]?.runId).toBe("run-1");
  });

  it("ignores init resetSession while a run is still active", () => {
    const live = {
      runs: [{ ...createRunView(META), status: "executing" as const, items: [], lastSeq: 0 }],
    };
    const next = appReducer(
      { ...initialState, conversation: live },
      {
        type: "host",
        msg: {
          type: "init",
          config: { workspaceName: "w", workspaceRoot: "/w", models: [], defaultMode: "auto", defaultModelId: "m" },
          connection: { status: "connected", detail: null },
          conversation: EMPTY_CONVERSATION,
          parentRunId: null,
          mode: "auto",
          modelId: "m",
          editor: { path: null, languageId: "", selection: null },
          resetSession: true,
        },
      },
    );
    expect(next.conversation.runs).toHaveLength(1);
  });

  it("ignores empty snapshot resetSession while a run is still active", () => {
    const live = {
      runs: [{ ...createRunView(META), status: "executing" as const, items: [], lastSeq: 0 }],
    };
    const next = appReducer(
      { ...initialState, conversation: live },
      {
        type: "host",
        msg: {
          type: "snapshot",
          conversation: EMPTY_CONVERSATION,
          parentRunId: null,
          resetSession: true,
        },
      },
    );
    expect(next.conversation.runs).toHaveLength(1);
  });

  it("keeps a completed run when the host sends an empty snapshot without forceSessionReset", () => {
    const done = { runs: [{ ...createRunView(META), status: "completed" as const, items: [], lastSeq: 0 }] };
    const next = appReducer(
      { ...initialState, conversation: done },
      {
        type: "host",
        msg: {
          type: "snapshot",
          conversation: EMPTY_CONVERSATION,
          parentRunId: null,
          resetSession: true,
        },
      },
    );
    expect(next.conversation.runs).toHaveLength(1);
  });

  it("applies empty snapshot when the host explicitly force-resets the session", () => {
    const live = { runs: [createRunView(META)] };
    const seeded = appReducer(
      { ...initialState, conversation: live },
      {
        type: "host",
        msg: {
          type: "snapshot",
          conversation: EMPTY_CONVERSATION,
          parentRunId: null,
          resetSession: true,
          forceSessionReset: true,
        },
      },
    );
    expect(seeded.conversation.runs).toHaveLength(0);
  });

  it("replaces the timeline when snapshot run ids belong to a different sidebar session", () => {
    const sessionA = { runs: [createRunView({ ...META, runId: "run-a", prompt: "1+1=?" })] };
    const sessionB = { runs: [createRunView({ ...META, runId: "run-b", prompt: "请按顺序执行" })] };
    const next = appReducer(
      { ...initialState, conversation: sessionA },
      { type: "host", msg: { type: "snapshot", conversation: sessionB, parentRunId: null } },
    );
    expect(next.conversation.runs).toHaveLength(1);
    expect(next.conversation.runs[0]?.runId).toBe("run-b");
    expect(next.conversation.runs[0]?.prompt).toBe("请按顺序执行");
  });

  it("bootstrap snapshot with forceSessionReset keeps cached items when host row is sparse", () => {
    const rich = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [
            {
              kind: "tool" as const,
              id: "t1",
              callId: "t1",
              toolName: "builtin:grep",
              argumentsJson: "{}",
              state: "ok" as const,
              output: "hits",
              outputBytes: 4,
              durationMs: 1,
              startedAtMs: 1,
            },
          ],
          lastSeq: 3,
        },
      ],
    };
    const stale = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [],
          lastSeq: 4,
        },
      ],
    };
    const next = appReducer(
      { ...initialState, conversation: rich },
      {
        type: "host",
        msg: {
          type: "snapshot",
          conversation: stale,
          parentRunId: null,
          forceSessionReset: true,
        },
      },
    );
    expect(next.conversation.runs[0]!.items).toHaveLength(1);
    expect(next.conversation.runs[0]!.items[0]?.kind).toBe("tool");
  });

  it("bootstrap snapshot keeps richer cached items when host snapshot is sparse", () => {
    const rich = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [
            { kind: "reasoning" as const, id: "r1", text: "plan", startedAtMs: 0 },
            {
              kind: "tool" as const,
              id: "t1",
              callId: "t1",
              toolName: "builtin:read_file",
              argumentsJson: "{}",
              state: "ok" as const,
              output: "",
              outputBytes: 0,
              durationMs: 1,
              startedAtMs: 1,
            },
          ],
          lastSeq: 3,
        },
      ],
    };
    const stale = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [{ kind: "assistant" as const, id: "a1", text: "第 1 步完成。" }],
          lastSeq: 4,
        },
      ],
    };
    const next = appReducer(
      { ...initialState, conversation: rich },
      { type: "host", msg: { type: "snapshot", conversation: stale, parentRunId: null } },
    );
    expect(next.conversation.runs[0]!.items).toHaveLength(2);
    expect(next.conversation.runs[0]!.items[0]?.kind).toBe("reasoning");
    expect(next.conversation.runs[0]!.items[1]?.kind).toBe("tool");
  });

  it("bootstrap snapshot keeps local tools when host snapshot drops mid-run tools", () => {
    const tool = (callId: string, startedAtMs: number) => ({
      kind: "tool" as const,
      id: callId,
      callId,
      toolName: "builtin:read_file",
      argumentsJson: "{}",
      state: "ok" as const,
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs,
    });
    const live = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [
            { kind: "reasoning" as const, id: "r1", text: "step 1", startedAtMs: 0 },
            tool("t1", 1),
            tool("t2", 2),
            tool("t3", 3),
          ],
          lastSeq: 8,
        },
      ],
    };
    const staleLong = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [
            { kind: "reasoning" as const, id: "r1", text: "step 1", startedAtMs: 0 },
            tool("t1", 1),
            { kind: "assistant" as const, id: "a-mid", text: "第 4 步通过。" },
            tool("t4", 40),
            tool("t5", 41),
          ],
          lastSeq: 12,
        },
      ],
    };
    const next = appReducer(
      { ...initialState, conversation: live },
      { type: "host", msg: { type: "snapshot", conversation: staleLong, parentRunId: null } },
    );
    const toolIds = next.conversation.runs[0]!.items
      .filter((i) => i.kind === "tool")
      .map((i) => (i as { callId: string }).callId);
    expect(toolIds).toEqual(["t1", "t2", "t3"]);
  });

  it("splices timeline pages from the snapshot base without duplicating earlier pages", () => {
    const assistant = (id: string) => ({ kind: "assistant" as const, id, text: id });
    const head = Array.from({ length: 100 }, (_, i) => assistant(`h${i}`));
    const tail = Array.from({ length: 100 }, (_, i) => assistant(`t${i}`));
    const page0 = [assistant("m0-0"), assistant("m0-1")];
    const page1 = [assistant("m1-0"), assistant("m1-1")];
    const frame = {
      phase: "ready" as const,
      sessionRootRunId: "run-1",
      draftId: null,
      title: null,
      runIds: ["run-1"],
      error: null,
      origin: "daemon" as const,
    };
    const seeded = appReducer(initialState, {
      type: "host",
      msg: {
        type: "snapshot",
        conversation: { runs: [{ ...createRunView(META), items: [...head, ...tail] }] },
        parentRunId: null,
        sessionView: frame,
      },
    });
    const afterPage0 = appReducer(seeded, {
      type: "host",
      msg: {
        type: "timelineRunPage",
        runId: "run-1",
        pageIndex: 0,
        totalPages: 2,
        items: page0,
        omittedMiddle: true,
      },
    });
    const live = appReducer(afterPage0, {
      type: "host",
      msg: {
        type: "runEvent",
        runId: "run-1",
        event: {
          seq: 1,
          timestampMs: 1,
          kind: "toolStarted",
          callId: "live",
          toolName: "builtin:read_file",
          argumentsJson: "{}",
          preview: "",
        },
      },
    });
    const next = appReducer(live, {
      type: "host",
      msg: {
        type: "timelineRunPage",
        runId: "run-1",
        pageIndex: 1,
        totalPages: 2,
        items: page1,
        omittedMiddle: true,
      },
    });
    const ids = next.conversation.runs[0]!.items.map((item) => item.id);
    expect(ids.filter((id) => id === "m0-0")).toHaveLength(1);
    expect(ids.slice(0, 100).every((id, i) => id === `h${i}`)).toBe(true);
    expect(ids.slice(100, 104)).toEqual(["m0-0", "m0-1", "m1-0", "m1-1"]);
    expect(ids.slice(104, 204).every((id, i) => id === `t${i}`)).toBe(true);
    expect(ids.at(-1)).toBe("tool-live");
    expect(ids).toHaveLength(205);
  });
});
