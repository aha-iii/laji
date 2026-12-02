// Session controller behaviour that the desktop adds on top of the upstream
// chat logic: workspace switching with per-workspace memory, CreateRun payload
// assembly from the Monaco editor context, and approval notifications.

import { describe, expect, it, vi } from "vitest";

import type { DaemonClient, RunStreamHandlers } from "@laji/client-core/daemon/client";
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConnectionState } from "@laji/client-core/shared/model";
import type { CreateRunRequestProto, GetCheckpointFileResponseProto, RunEventProto, RunSummaryProto } from "@laji/client-core/shared/protocol";

import type { DesktopEvent } from "../src/shared/desktop-messages";
import type { WorkspaceSession } from "../src/shared/state";
import type { UsageEntry } from "../src/shared/usage";
import { sessionViewMatchesConversation } from "../src/shared/session-view";
import { DesktopSessionController } from "../src/main/session";
import type { SessionDaemon, SessionHost, SessionSettings } from "../src/main/session";
import type { TimelineController } from "../src/main/timeline/timeline-controller";
import type { SessionEntry } from "../src/main/timeline/session-registry";

/** Reach the timeline module the controller delegates to; tests assert on registry state. */
function timelineOf(controller: DesktopSessionController): TimelineController {
  return (controller as unknown as { timeline: TimelineController }).timeline;
}

/** Every session the controller currently holds in memory, keyed by session root run id. */
function entriesOf(controller: DesktopSessionController): Map<string, SessionEntry> {
  const registry = (timelineOf(controller) as unknown as {
    registry: { all(): SessionEntry[] };
  }).registry;
  return new Map(registry.all().map((e) => [e.sessionRootRunId, e]));
}

/** Simulate losing run→session ownership, the way a restart does. */
function forgetRunOwnership(controller: DesktopSessionController): void {
  const registry = (timelineOf(controller) as unknown as {
    registry: { runToSession: Map<string, string> };
  }).registry;
  registry.runToSession.clear();
}

const CONNECTED: ConnectionState = { status: "connected", version: "0.1.0", socketPath: "unix:/tmp/s", detail: null };

function runSummary(over: Partial<RunSummaryProto>): RunSummaryProto {
  return {
    run_id: "run-1",
    workspace_root: "/w/one",
    mode: "RUN_MODE_AGENT",
    status: "RUN_STATUS_COMPLETED",
    created_at_ms: "1000",
    updated_at_ms: "1000",
    user_prompt: "task",
    parent_run_id: "",
    ...over,
  };
}

function harness(
  over: {
    createRun?: (req: CreateRunRequestProto) => Promise<{ run_id: string; status: "RUN_STATUS_CREATED" }>;
    checkpointFile?: (checkpointId: string, path: string, maxBytes?: number) => Promise<GetCheckpointFileResponseProto>;
    listRuns?: () => Promise<RunSummaryProto[]>;
  } = {},
) {
  const posted: HostToWebview[] = [];
  const desktop: DesktopEvent[] = [];
  const notifications: Array<{ title: string; body: string }> = [];
  const sessions = new Map<string, WorkspaceSession>();
  const requests: CreateRunRequestProto[] = [];
  const approvals: Array<{ runId: string; callId: string; approved: boolean; editedPlan: string }> = [];
  const streams: Array<{ runId: string; handlers: RunStreamHandlers }> = [];
  const checkpointFileCalls: Array<{ checkpointId: string; path: string; maxBytes?: number }> = [];
  const usage: UsageEntry[] = [];
  /** Daemon ListRuns mirror for Codex replay tests (populated by default createRun). */
  const listedRuns: RunSummaryProto[] = [];

  const client = {
    createRun: vi.fn(async (req: CreateRunRequestProto) => {
      requests.push(req);
      const res = over.createRun
        ? await over.createRun(req)
        : { run_id: "run-1", status: "RUN_STATUS_CREATED" as const };
      if (!listedRuns.some((r) => r.run_id === res.run_id)) {
        listedRuns.push(
          runSummary({
            run_id: res.run_id,
            user_prompt: req.user_prompt ?? "task",
            status: res.status,
            parent_run_id: req.parent_run_id ?? "",
          }),
        );
      }
      return res;
    }),
    approveTool: vi.fn(async (runId: string, callId: string, approved: boolean, editedPlan = "") => {
      approvals.push({ runId, callId, approved, editedPlan });
      return "RUN_STATUS_EXECUTING" as const;
    }),
    streamRun: vi.fn((runId: string, _afterSeq: number, handlers: RunStreamHandlers) => {
      // The daemon persists a run's status before emitting the event, so a later ListRuns reports
      // it. Mirror that here, or a rebuilt timeline would claim a finished run is still going.
      const wrapped: RunStreamHandlers = {
        ...handlers,
        onEvent: (ev) => {
          const status = (ev as { status_changed?: { status?: string } }).status_changed?.status;
          if (status !== undefined) {
            const row = listedRuns.find((r) => r.run_id === runId);
            if (row) row.status = status;
          }
          handlers.onEvent(ev);
        },
      };
      streams.push({ runId, handlers: wrapped });
      return { cancel: () => undefined };
    }),
    cancelRun: vi.fn(async (runId: string) => {
      // The real daemon persists the new status, so a later ListRuns/replay reports it as
      // cancelled. Without this the mirror would keep claiming the run is still created.
      const row = listedRuns.find((r) => r.run_id === runId);
      if (row) row.status = "RUN_STATUS_CANCELLED";
      return "RUN_STATUS_CANCELLED" as const;
    }),
    getRun: vi.fn(async () => null),
    listRuns: vi.fn(async () => (over.listRuns ? await over.listRuns() : listedRuns)),
    getCheckpointFile: vi.fn(async (checkpointId: string, path: string, maxBytes?: number) => {
      checkpointFileCalls.push({ checkpointId, path, maxBytes });
      if (over.checkpointFile) return over.checkpointFile(checkpointId, path, maxBytes);
      return { exists_before: true, content: new TextEncoder().encode("before the run\n"), truncated: false, too_large: false };
    }),
  } as unknown as DaemonClient;

  const daemon: SessionDaemon = {
    connection: CONNECTED,
    ensureClient: async () => client,
    reconnect: async () => true,
    restart: async () => undefined,
  };
  const host: SessionHost = {
    post: (m) => posted.push(m),
    pushDesktop: (e) => desktop.push(e),
    notify: (title, body) => notifications.push({ title, body }),
    confirm: async () => true,
    readWorkspaceFile: async () => "current content\n",
    searchWorkspaceFiles: async () => ["src/a.ts"],
    recordUsage: (entry) => usage.push(entry),
  };
  const memory = {
    session: (ws: string) => sessions.get(ws) ?? null,
    setSession: (ws: string, patch: Partial<WorkspaceSession>) => {
      sessions.set(ws, { mode: null, modelId: null, parentRunId: null, selectedSessionRootRunId: null, ...(sessions.get(ws) ?? {}), ...patch });
    },
  };
  const settings: SessionSettings = {
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "https://gw.local", presets: [] },
    defaultMode: "ask",
    historyLimit: 50,
    telemetry: false,
    locale: "zh-CN",
  };
  /** Controller diagnostics. `error` here means an invariant broke, so tests can assert on it. */
  const logs: Array<{ level: "info" | "warn" | "error"; message: string }> = [];
  const log = {
    info: () => undefined,
    warn: (message: string) => logs.push({ level: "warn", message }),
    error: (message: string) => logs.push({ level: "error", message }),
  };
  const controller = new DesktopSessionController(daemon, memory, host, log, settings);
  return { controller, posted, desktop, notifications, sessions, requests, approvals, client, streams, checkpointFileCalls, usage, logs, listedRuns };
}

/** Feed an event into the run's open stream, the way the daemon would. */
function emit(stream: { handlers: RunStreamHandlers }, event: RunEventProto): void {
  stream.handlers.onEvent(event);
}

/** `StatusChanged` event: how a replayed run learns it already finished. */
function statusChanged(seq: number, status: string): RunEventProto {
  return {
    event_seq: seq,
    timestamp_ms: 1,
    payload: "status_changed",
    status_changed: { status },
  } as unknown as RunEventProto;
}

/** End-of-run `FilesChanged` summary: the card the user clicks to review a changed file. */
function filesChangedSummary(seq: number, checkpointId: string, paths: string[]): RunEventProto {
  return {
    event_seq: seq,
    timestamp_ms: 1,
    payload: "files_changed",
    files_changed: {
      checkpoint_id: checkpointId,
      is_summary: true,
      files: paths.map((p) => ({ path: p, kind: "FILE_CHANGE_KIND_MODIFIED", added_lines: 1, removed_lines: 1, previous_path: "" })),
    },
  } as unknown as RunEventProto;
}

describe("cancelRun", () => {
  it("marks the run cancelled locally when CancelRun succeeds without stream events", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("stuck task", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.cancel("run-1");
    expect(h.client.cancelRun).toHaveBeenCalledWith("run-1");
    const terminal = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "runEvent" }> =>
        m.type === "runEvent" && m.runId === "run-1" && m.event.kind === "status" && m.event.status === "cancelled",
    );
    expect(terminal).toBeDefined();
  });

  it("marks the run cancelled locally when the daemon is unreachable", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("stuck task", "ask", "", { attachActiveFile: false, attachSelection: false });
    vi.mocked(h.client.cancelRun).mockRejectedValueOnce(new Error("daemon not running"));
    await h.controller.cancel("run-1");
    const terminal = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "runEvent" }> =>
        m.type === "runEvent" && m.runId === "run-1" && m.event.kind === "status" && m.event.status === "cancelled",
    );
    expect(terminal).toBeDefined();
  });

  it("marks the run cancelled when run→session mapping was lost (app restart)", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("stuck task", "ask", "", { attachActiveFile: false, attachSelection: false });
    forgetRunOwnership(h.controller);
    await h.controller.cancel("run-1");
    const terminal = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "runEvent" }> =>
        m.type === "runEvent" && m.runId === "run-1" && m.event.kind === "status" && m.event.status === "cancelled",
    );
    expect(terminal).toBeDefined();
  });
});

describe("daemon events this build has no card for", () => {
  /**
   * `tool_result_pruned` (tag 30) and `query_clarification_requested` (tag 33) are decoded by
   * `normalizeRunEvent` but have no timeline card. The reducer used to fall out of its switch on
   * them and return `undefined`, which landed in `conversation.runs` as a hole; the next lookup
   * by `runId` then threw and took down whatever was running — closing out the run, in practice.
   */
  it("keeps the run on the timeline and still closes it out", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("写个接口", "ask", "", { attachActiveFile: false, attachSelection: false });
    const stream = h.streams[0]!;

    emit(stream, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "tool_result_pruned",
      tool_result_pruned: { call_id: "c1", chars_before: 9000, chars_after: 800, original_hash: "h" },
    } as unknown as RunEventProto);
    emit(stream, {
      event_seq: 2,
      timestamp_ms: 20,
      payload: "query_clarification_requested",
      query_clarification_requested: { question: "改哪个文件？" },
    } as unknown as RunEventProto);

    const runs = timelineOf(h.controller).conversation.runs;
    expect(runs.map((r) => r?.runId)).toEqual(["run-1"]);
    expect(runs[0]!.lastSeq).toBe(2);

    stream.handlers.onEnd?.();
    await Promise.resolve();

    expect(h.logs.filter((l) => l.level === "error")).toEqual([]);
    // The stream closed before a terminal status, so the run must not be left spinning.
    expect(timelineOf(h.controller).conversation.runs[0]!.status).toBe("failed");
  });
});

describe("opening a session whose runs the daemon still reports as live", () => {
  /**
   * Cold start on a session the daemon left non-terminal (previous app exit mid-turn). Every run
   * in the chain gets a `StreamRun`, and each of those closes — with an error when the daemon is
   * unhappy. Closing out a run must not throw: an exception there leaves the run non-terminal
   * forever and the pane stuck on its loading frame.
   */
  it("closes out every run without an internal error when the streams fail", async () => {
    const h = harness();
    h.listedRuns.push(
      runSummary({ run_id: "root-1", status: "RUN_STATUS_EXECUTING", user_prompt: "写个接口" }),
      runSummary({ run_id: "turn-2", status: "RUN_STATUS_EXECUTING", parent_run_id: "root-1" }),
      runSummary({ run_id: "turn-3", status: "RUN_STATUS_EXECUTING", parent_run_id: "turn-2" }),
    );
    h.sessions.set("/w/one", {
      mode: "ask",
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: "root-1",
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "ready" });

    const opened = h.streams.map((s) => s.runId);
    expect(opened).toEqual(["root-1", "turn-2", "turn-3"]);

    for (const stream of h.streams) {
      stream.handlers.onError?.(new Error("stream closed by the daemon"));
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(h.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});

describe("task session sync", () => {
  it("keeps a failed run on the timeline across a renderer reload", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("network task", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "error",
      error: { code: "model_error", message: "provider error mid-stream: Network request failed" },
    } as unknown as RunEventProto);
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 20,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_FAILED" },
    } as unknown as RunEventProto);
    h.streams[0]!.handlers.onEnd();
    await new Promise((r) => setTimeout(r, 0));

    expect(entriesOf(h.controller).get("run-1")?.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
    h.posted.length = 0;
    h.controller.restoreAfterRendererLoad("/w/one", "one");
    expect(h.posted.some((m) => m.type === "init")).toBe(false);
    await h.controller.handle({ type: "ready" });
    const init = h.posted.find((m): m is Extract<HostToWebview, { type: "init" }> => m.type === "init");
    expect(init?.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
  });
});

describe("stream recovery", () => {
  it("marks the run failed locally when the stream ends with an error and mapping was lost", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("stuck task", "ask", "", { attachActiveFile: false, attachSelection: false });
    forgetRunOwnership(h.controller);
    h.streams[0]!.handlers.onError("stream payload too large");
    await new Promise((r) => setTimeout(r, 0));
    const ended = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "streamEnded" }> =>
        m.type === "streamEnded" && m.runId === "run-1" && m.error !== null,
    );
    expect(ended).toBeDefined();
  });

  it("replays persisted events when loading a terminal run from history", async () => {
    const h = harness();
    vi.mocked(h.client.listRuns).mockResolvedValue([
      {
        run_id: "run-dead",
        user_prompt: "stale task",
        status: "RUN_STATUS_FAILED",
        created_at_ms: 1,
        parent_run_id: "",
        workspace_root: "/w/one",
        approval_mode: "APPROVAL_MODE_ASK",
        model: { provider: "", model_id: "", base_url: "", profile: "" },
        kind: "RUN_KIND_AGENT",
      },
    ] as never);
    vi.mocked(h.client.getRun).mockResolvedValue({
      run_id: "run-dead",
      user_prompt: "stale task",
      status: "RUN_STATUS_FAILED",
      created_at_ms: 1,
      parent_run_id: "",
      workspace_root: "/w/one",
      approval_mode: "APPROVAL_MODE_ASK",
      model: { provider: "", model_id: "", base_url: "", profile: "" },
      kind: "RUN_KIND_AGENT",
    } as never);
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.replay("run-dead");
    expect(h.streams.some((s) => s.runId === "run-dead")).toBe(true);
    expect(vi.mocked(h.client.streamRun).mock.calls.find((c) => c[0] === "run-dead")?.[1]).toBe(0);

    const stream = h.streams.find((s) => s.runId === "run-dead")!;
    emit(stream, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "partial answer", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    emit(stream, {
      event_seq: 2,
      timestamp_ms: 20,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_FAILED" },
    } as unknown as RunEventProto);
    stream.handlers.onEnd();
    await new Promise((r) => setTimeout(r, 0));

    const assistant = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "runEvent" }> =>
        m.type === "runEvent" && m.runId === "run-dead" && m.event.kind === "delta",
    );
    expect(assistant?.event.kind).toBe("delta");
    if (assistant?.event.kind === "delta") {
      expect(assistant.event.text).toContain("partial answer");
    }

    const terminal = h.posted.find(
      (m): m is Extract<HostToWebview, { type: "runEvent" }> =>
        m.type === "runEvent" && m.runId === "run-dead" && m.event.kind === "status" && m.event.status === "failed",
    );
    expect(terminal).toBeDefined();
  });

  it("marks a background task cancelled even after switching to a new session", async () => {
    let seq = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++seq}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("background", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();
    await h.controller.cancel("run-1");
    await h.controller.replay("run-1");
    const snapshot = h.posted.filter((m) => m.type === "snapshot").at(-1);
    if (snapshot?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snapshot.conversation.runs.find((r) => r.runId === "run-1")?.status).toBe("cancelled");
  });
});

describe("independent tasks", () => {
  it("newSession clears editor context so the next composer does not inherit the open file", () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    h.controller.setEditorContext({
      path: "webview/src/stream-tool-labels.ts",
      languageId: "typescript",
      selection: null,
    });
    h.posted.length = 0;

    h.controller.newSession();

    const editorMsg = h.posted.find((m) => m.type === "editorContext");
    expect(editorMsg).toMatchObject({
      type: "editorContext",
      editor: { path: null, languageId: "", selection: null },
    });
  });

  it("beginTask creates a draft and sends in one host turn", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("first", "ask", "", { attachActiveFile: false, attachSelection: false });
    expect(h.requests).toHaveLength(1);
    h.requests.length = 0;
    h.posted.length = 0;

    await h.controller.handle({
      type: "beginTask",
      text: "second",
      mode: "ask",
      modelId: "",
      options: { attachActiveFile: false, attachSelection: false },
    });

    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.user_prompt).toBe("second");
    const snapshot = h.posted.find((m) => m.type === "snapshot" && m.forceSessionReset);
    expect(snapshot).toBeDefined();
    expect(h.streams).toHaveLength(2);
  });

  it("starts a new session without stopping a background run", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("first task", "ask", "", { attachActiveFile: false, attachSelection: false });
    expect(h.streams).toHaveLength(1);

    h.posted.length = 0;
    h.controller.newSession();
    const snapshot = h.posted.find((m) => m.type === "snapshot");
    expect(snapshot).toMatchObject({ type: "snapshot", conversation: { runs: [] }, parentRunId: null });
    expect(snapshot?.type === "snapshot" && snapshot.sessionView?.phase).toBe("draft");
    expect(h.streams).toHaveLength(1);

    await h.controller.send("second task", "ask", "", { attachActiveFile: false, attachSelection: false });
    expect(h.requests).toHaveLength(2);
    expect(h.streams).toHaveLength(2);
  });

  it("chains follow-up CreateRun to the last finished turn", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => {
        n += 1;
        return { run_id: `run-${n}`, status: "RUN_STATUS_CREATED" as const };
      },
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("first turn", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false });

    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.parent_run_id).toBe("run-1");
  });

  it("forceNewSession send creates a new root while a background run is still active", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("first task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.requests.length = 0;

    await h.controller.handle({
      type: "send",
      text: "draft task",
      mode: "ask",
      modelId: "",
      options: { attachActiveFile: false, attachSelection: false },
      forceNewSession: true,
    });

    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.parent_run_id).toBe("");
    expect(h.requests[0]?.user_prompt).toBe("draft task");
    expect(h.streams).toHaveLength(2);
  });

  it("does not adopt a detached run as the parent of the next session", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("background", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();

    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);

    expect(h.sessions.get("/w/one")?.parentRunId).toBeNull();
    const sessionMsg = h.posted.filter((m) => m.type === "session");
    expect(sessionMsg).toHaveLength(0);
  });

  it("keeps background task state when switching back from the sidebar", async () => {
    let seq = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++seq}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("task alpha", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 1,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "alpha progress", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);

    h.controller.newSession();
    await h.controller.send("task beta", "ask", "", { attachActiveFile: false, attachSelection: false });

    await h.controller.replay("run-1");

    const snapshot = h.posted.filter((m) => m.type === "snapshot").at(-1);
    expect(snapshot?.type).toBe("snapshot");
    if (snapshot?.type !== "snapshot") throw new Error("expected snapshot");
    const alpha = snapshot.conversation.runs.find((r) => r.runId === "run-1");
    expect(alpha?.items.some((i) => i.kind === "assistant" && i.text.includes("alpha progress"))).toBe(true);
  });
});

describe("workspace switching", () => {
  it("refuses to switch workspace while any task session has a live run", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("task", "ask", "", { attachActiveFile: false, attachSelection: false });
    expect(h.controller.setWorkspace("/w/two", "two")).toBe(false);
  });

  it("refreshing the same workspace during a run does not blank the chat", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;
    expect(h.controller.setWorkspace("/w/one", "one-renamed")).toBe(true);
    const init = h.posted.find((m) => m.type === "init" && m.resetSession);
    expect(init).toBeUndefined();
    expect(h.posted.at(-1)).toMatchObject({ type: "config" });
  });

  it("switchWorkspaceForReplay updates config without posting empty init", () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    h.posted.length = 0;

    h.controller.switchWorkspaceForReplay("/w/two", "two");

    expect(h.controller.panelConfig().workspaceRoot).toBe("/w/two");
    expect(h.posted.some((m) => m.type === "init")).toBe(false);
    expect(h.posted.some((m) => m.type === "config")).toBe(true);
  });

  it("restoreAfterRendererLoad defers init until ready (single hydration)", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;

    h.controller.restoreAfterRendererLoad("/w/one", "one");

    expect(h.posted.some((m) => m.type === "init")).toBe(false);

    await h.controller.handle({ type: "ready" });

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.conversation.runs.length).toBeGreaterThan(0);
  });

  it("re-opening a session rebuilds every turn from the daemon, root turn included", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("pingtest1", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "ok", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    emit(h.streams[0]!, statusChanged(2, "RUN_STATUS_COMPLETED"));
    await h.controller.send("2+2=?", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[1]!, {
      event_seq: 1,
      timestamp_ms: 20,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "4", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    emit(h.streams[1]!, statusChanged(2, "RUN_STATUS_COMPLETED"));

    // Drop the in-memory session entirely: the daemon chain is the only thing left to rebuild from.
    timelineOf(h.controller).deleteSession("run-1");
    h.posted.length = 0;

    await h.controller.replay("run-1");

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(snap.sessionView?.phase).toBe("ready");
    // Every turn is re-subscribed from seq 0, so its persisted items come back over StreamRun.
    for (const runId of ["run-1", "run-2"]) {
      expect(vi.mocked(h.client.streamRun).mock.calls.some((c) => c[0] === runId && c[1] === 0)).toBe(true);
    }
  });

  it("a renderer reload keeps the open session's timeline items", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "step one", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);

    h.posted.length = 0;
    h.controller.restoreAfterRendererLoad("/w/one", "one");
    await h.controller.handle({ type: "ready" });

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    const run = init.conversation.runs.find((r) => r.runId === "run-1");
    expect(run?.items.some((i) => i.kind === "assistant" && i.text.includes("step one"))).toBe(true);
  });

  it("a renderer reload of the sidebar-bound session keeps its tool steps", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "tool_started",
      tool_started: { call_id: "c1", tool_name: "builtin:grep", arguments_json: "{}", preview: "" },
    } as unknown as RunEventProto);
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 20,
      payload: "tool_finished",
      tool_finished: { call_id: "c1", ok: true, output: "ok", output_bytes: 2, duration_ms: 1 },
    } as unknown as RunEventProto);
    h.sessions.set("/w/one", {
      mode: "ask",
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: "run-1",
    });

    h.posted.length = 0;
    h.controller.restoreAfterRendererLoad("/w/one", "one");
    await h.controller.handle({ type: "ready" });

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    const run = init.conversation.runs.find((r) => r.runId === "run-1");
    expect(run?.items.some((i) => i.kind === "tool")).toBe(true);
    expect(timelineOf(h.controller).focusedSessionRoot).toBe("run-1");
  });

  it("ready with a sidebar selection never posts an empty timeline and never shows the home pane", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("pingtest3", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "tool_started",
      tool_started: { call_id: "c1", tool_name: "builtin:grep", arguments_json: "{}", preview: "" },
    } as unknown as RunEventProto);
    h.sessions.set("/w/one", {
      mode: "ask",
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: "run-1",
    });

    h.posted.length = 0;
    h.controller.restoreAfterRendererLoad("/w/one", "one");
    await h.controller.handle({
      type: "ready",
      selectedSessionRootRunId: "run-1",
      selectedSessionWorkspaceRoot: "/w/one",
    });

    const emptySnapshots = h.posted.filter(
      (m): m is Extract<HostToWebview, { type: "snapshot" }> =>
        m.type === "snapshot" && m.conversation.runs.length === 0,
    );
    expect(emptySnapshots.length).toBe(0);

    // No frame in the whole exchange may claim `draft`; that is what flashes the home pane.
    const frames = h.posted.filter(
      (m): m is Extract<HostToWebview, { type: "init" | "snapshot" }> => m.type === "init" || m.type === "snapshot",
    );
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((m) => m.sessionView?.phase !== "draft")).toBe(true);

    const init = h.posted.find((m) => m.type === "init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.sessionView?.sessionRootRunId).toBe("run-1");

    const last = h.posted
      .filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot")
      .at(-1);
    expect(last?.sessionView?.phase).toBe("ready");
    expect(last?.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
  });

  it("a renderer reload with no sidebar selection stays on the session that is still running", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("live task", "ask", "", { attachActiveFile: false, attachSelection: false });
    expect(timelineOf(h.controller).focusedSessionRoot).toBe("run-1");

    h.posted.length = 0;
    h.controller.restoreAfterRendererLoad("/w/one", "one");
    await h.controller.handle({ type: "ready" });

    expect(timelineOf(h.controller).focusedSessionRoot).toBe("run-1");
    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.conversation.runs.length).toBeGreaterThan(0);
    expect(init.sessionView?.phase).not.toBe("draft");
  });

  it("selectSession(null) after newSession does not force-clear the blank draft twice", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();
    h.posted.length = 0;

    await h.controller.handle({ type: "selectSession", sessionRootRunId: null });

    expect(h.posted.filter((m) => m.type === "snapshot" && m.forceSessionReset).length).toBe(0);
  });

  it("ready restores the sidebar-selected session before posting init", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();
    h.posted.length = 0;

    await h.controller.handle({
      type: "ready",
      selectedSessionRootRunId: "run-1",
      selectedSessionWorkspaceRoot: "/w/one",
    });

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.conversation.runs.length).toBeGreaterThan(0);
  });

  it("ready without sidebar selection keeps the blank draft", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();
    h.posted.length = 0;

    await h.controller.handle({ type: "ready" });

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.conversation.runs.length).toBe(0);
  });

  it("setWorkspace reuses the sidebar-selected bound session instead of a blank draft", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);
    h.controller.newSession();
    h.sessions.set("/w/one", {
      mode: "ask",
      modelId: null,
      parentRunId: "run-1",
      selectedSessionRootRunId: "run-1",
    });
    h.posted.length = 0;

    expect(h.controller.setWorkspace("/w/one", "one")).toBe(true);
    await vi.waitFor(() => {
      const last = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
      expect(last?.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
    });

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
    expect(h.posted.some((m) => m.type === "init" && m.resetSession)).toBe(false);
  });

  it("merges a follow-up on a stray draft into an existing bound session cache", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => {
        n += 1;
        return { run_id: `run-${n}`, status: "RUN_STATUS_CREATED" as const };
      },
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);
    await h.controller.replay("run-1");
    h.controller.newSession();
    h.sessions.set("/w/one", {
      mode: "ask",
      modelId: null,
      parentRunId: "run-1",
      selectedSessionRootRunId: "run-1",
    });
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false });

    expect(h.requests[0]?.parent_run_id).toBe("run-1");
    expect(timelineOf(h.controller).focusedSessionRoot).toBe("run-1");
    const bound = entriesOf(h.controller).get("run-1");
    expect(bound?.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
    expect(bound?.conversation.runs.some((r) => r.runId === "run-2")).toBe(true);
  });

  it("parents parallel multitask runs to the live anchor instead of a new session root", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false, parallel: true });

    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.parent_run_id).toBe("run-1");
    const timeline = timelineOf(h.controller);
    expect(timeline.sessionRootForRun("run-1")).toBe("run-1");
    expect(timeline.sessionRootForRun("run-2")).toBe("run-1");
  });

  it("keeps sibling parallel runs under the same parent and skips parentRunId advance on early finish", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false, parallel: true });
    await h.controller.send("third task", "ask", "", { attachActiveFile: false, attachSelection: false, parallel: true });
    expect(h.requests[1]?.parent_run_id).toBe("run-1");
    expect(h.requests[2]?.parent_run_id).toBe("run-1");

    emit(h.streams[1]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);

    expect(h.sessions.get("/w/one")?.parentRunId).not.toBe("run-2");
    h.requests.length = 0;
    await h.controller.send("follow-up", "ask", "", { attachActiveFile: false, attachSelection: false, parallel: true });
    expect(h.requests[0]?.parent_run_id).toBe("run-1");
  });

  it("selectSession replays when the cache has branches but not the session root", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
      listRuns: async () => [
        runSummary({ run_id: "run-1", user_prompt: "读取 demo/hello.ts", status: "RUN_STATUS_COMPLETED", created_at_ms: "1000" }),
        runSummary({
          run_id: "run-2",
          user_prompt: "1+1=?",
          parent_run_id: "run-1",
          status: "RUN_STATUS_COMPLETED",
          created_at_ms: "2000",
        }),
        runSummary({
          run_id: "run-3",
          user_prompt: "3+3=?",
          parent_run_id: "run-1",
          status: "RUN_STATUS_COMPLETED",
          created_at_ms: "3000",
        }),
      ],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("读取 demo/hello.ts", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.send("1+1=?", "ask", "", { attachActiveFile: false, attachSelection: false, parallel: true });
    await h.controller.send("3+3=?", "ask", "", { attachActiveFile: false, attachSelection: false, parallel: true });
    emit(h.streams[0]!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    emit(h.streams[1]!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    emit(h.streams[2]!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    h.controller.newSession();
    h.posted.length = 0;

    // Cold session: nothing in memory, so the sidebar row can only be opened from the daemon chain.
    expect(entriesOf(h.controller).get("run-1")).toBeTruthy();
    timelineOf(h.controller).deleteSession("run-1");

    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.map((r) => r.runId)).toEqual(["run-1", "run-2", "run-3"]);
    expect(snap.conversation.runs[0]?.prompt).toBe("读取 demo/hello.ts");
  });

  it("selectSession re-reads an idle session from the daemon even when it is still in memory", async () => {
    const h = harness({
      listRuns: async () => [runSummary({ run_id: "run-1", status: "RUN_STATUS_COMPLETED" })],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    h.controller.newSession();
    h.posted.length = 0;
    vi.mocked(h.client.listRuns).mockClear();

    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.some((r) => r.runId === "run-1")).toBe(true);
    // An idle in-memory session can be stale — another client on the same daemon may have
    // extended it — so opening it goes back to the daemon rather than trusting memory.
    expect(h.client.listRuns).toHaveBeenCalled();
    expect(snap.sessionView?.phase).toBe("ready");
  });

  it("selectSession on a session whose turn is still running shows it from memory, without a re-read", async () => {
    const h = harness({
      listRuns: async () => [runSummary({ run_id: "run-1", status: "RUN_STATUS_EXECUTING" })],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("long task", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "working", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    h.controller.newSession();
    h.posted.length = 0;
    vi.mocked(h.client.listRuns).mockClear();

    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.sessionView?.phase).toBe("ready");
    // Rebuilding would empty the running turn until StreamRun caught up; its items stay put.
    const run = snap.conversation.runs.find((r) => r.runId === "run-1");
    expect(run?.items.some((i) => i.kind === "assistant" && i.text.includes("working"))).toBe(true);
    expect(h.client.listRuns).not.toHaveBeenCalled();
  });

  it("daemon replay seed snapshot never carries forceSessionReset", async () => {
    const h = harness({
      listRuns: async () => [runSummary({ run_id: "run-1", status: "RUN_STATUS_COMPLETED" })],
    });
    h.controller.setWorkspace("/w/one", "one");
    h.posted.length = 0;

    await h.controller.replay("run-1");

    const snap = h.posted.find((m) => m.type === "snapshot");
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.forceSessionReset).toBeUndefined();
  });

  it("selectSession switch snapshot never carries forceSessionReset", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.controller.newSession();
    h.posted.length = 0;

    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });

    const snap = h.posted.find((m) => m.type === "snapshot");
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.forceSessionReset).toBeUndefined();
  });

  it("replay on the already active session re-posts its timeline for renderer sync", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "live step", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    expect(timelineOf(h.controller).focusedSessionRoot).toBe("run-1");

    h.posted.length = 0;
    await h.controller.replay("run-1");

    const snap = [...h.posted]
      .reverse()
      .find((m) => m.type === "snapshot" && m.sessionView?.phase === "ready");
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected ready snapshot");
    const run = snap.conversation.runs.find((r) => r.runId === "run-1");
    expect(run?.items.some((i) => i.kind === "assistant" && i.text?.includes("live step"))).toBe(true);
  });

  it("selectSession on already active bound key still posts snapshot", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;

    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });

    const snap = h.posted.find((m) => m.type === "snapshot");
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.length).toBeGreaterThan(0);
  });

  it("replay chain build does not overwrite another session cache", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
      listRuns: async () => [
        runSummary({ run_id: "run-1", user_prompt: "session A", status: "RUN_STATUS_COMPLETED" }),
        runSummary({ run_id: "run-2", user_prompt: "session B", status: "RUN_STATUS_CREATED" }),
      ],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("session A", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 2,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);
    h.controller.newSession();
    await h.controller.send("session B", "ask", "", { attachActiveFile: false, attachSelection: false });

    timelineOf(h.controller).deleteSession("run-1");

    await h.controller.replay("run-1");

    const entries = entriesOf(h.controller);
    expect(entries.get("run-2")?.conversation.runs.map((r) => r.runId)).toEqual(["run-2"]);
    expect(entries.get("run-1")?.conversation.runs.map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("marks only terminal runs as replay when loading from daemon", async () => {
    const h = harness({
      listRuns: async () => [
        runSummary({ run_id: "run-1", user_prompt: "done", status: "RUN_STATUS_COMPLETED", created_at_ms: "1000" }),
        runSummary({
          run_id: "run-2",
          user_prompt: "live",
          parent_run_id: "run-1",
          status: "RUN_STATUS_EXECUTING",
          created_at_ms: "2000",
        }),
      ],
    });
    h.controller.setWorkspace("/w/one", "one");
    h.posted.length = 0;
    await h.controller.replay("run-1");

    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.conversation.runs.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    const done = snap.conversation.runs.find((r) => r.runId === "run-1");
    const live = snap.conversation.runs.find((r) => r.runId === "run-2");
    expect(done?.replay).toBe(true);
    expect(live?.replay).toBe(false);
  });

  it("replays a subagent child run via GetRun when ListRuns omits it", async () => {
    const subagentId = "22e88a5d-8680-4f7e-becd-f08825570e80";
    const h = harness({
      listRuns: async () => [
        runSummary({ run_id: "run-parent", user_prompt: "main task", status: "RUN_STATUS_EXECUTING", created_at_ms: "1000" }),
      ],
    });
    vi.mocked(h.client.getRun).mockImplementation(async (runId: string) => {
      if (runId !== subagentId) return null;
      return runSummary({
        run_id: subagentId,
        user_prompt: "read session.ts lines 1880-1888",
        parent_run_id: "run-parent",
        status: "RUN_STATUS_COMPLETED",
        kind: "RUN_KIND_SUBAGENT",
        created_at_ms: "1500",
      }) as never;
    });
    h.controller.setWorkspace("/w/one", "one");
    h.posted.length = 0;
    await h.controller.replay(subagentId);

    expect(vi.mocked(h.client.getRun)).toHaveBeenCalledWith(subagentId);
    expect(h.streams.some((s) => s.runId === subagentId)).toBe(true);
    const snap = h.posted.filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot").at(-1);
    expect(snap?.conversation.runs.map((r) => r.runId)).toEqual([subagentId]);
    expect(h.notifications.some((n) => n.body.includes("not found"))).toBe(false);
  });

  it("posts a fresh init with the workspace name and restores its remembered session", () => {
    const h = harness();
    h.sessions.set("/w/one", { mode: "plan", modelId: "anthropic/claude-sonnet-4-5", parentRunId: "r-prev" });
    expect(h.controller.setWorkspace("/w/one", "one")).toBe(true);

    const init = h.posted.at(-1);
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.config.workspaceRoot).toBe("/w/one");
    expect(init.config.workspaceName).toBe("one");
    expect(init.mode).toBe("plan");
    expect(init.modelId).toBe("anthropic/claude-sonnet-4-5");
    expect(init.parentRunId).toBe("r-prev");
    expect(init.conversation.runs).toEqual([]);
  });

  it("falls back to the default mode and daemon model for an unknown workspace", () => {
    const h = harness();
    h.controller.setWorkspace("/w/new", "new");
    const init = h.posted.at(-1);
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.mode).toBe("ask");
    // Default model follows settings merge (may be preset id or provider default).
    expect(init.modelId).toBeTruthy();
    expect(init.parentRunId).toBeNull();
  });

  it("remembers a mode change per workspace", () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    h.controller.setMode("auto");
    expect(h.sessions.get("/w/one")?.mode).toBe("auto");
  });
});

describe("send → CreateRun", () => {
  it("refuses to send without a workspace and reports it as a notice", async () => {
    const h = harness();
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    const notice = h.posted.find((m) => m.type === "notice");
    expect(notice).toMatchObject({ type: "notice", level: "error" });
    expect(h.requests).toHaveLength(0);
  });

  it("assembles hints from the editor context and maps the mode to the proto enum", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    h.controller.setEditorContext({ path: "src/a.ts", languageId: "typescript", selection: { startLine: 3, endLine: 5, text: "let x = 1;" } });

    await h.controller.send("check @src/b.ts please", "plan", "anthropic/claude-sonnet-4-5", { attachActiveFile: true, attachSelection: true });

    const req = h.requests[0];
    expect(req).toBeDefined();
    expect(req!.workspace_root).toBe("/w/one");
    // The `@` marker is stripped from the prompt and the path travels as an explicit hint.
    expect(req!.user_prompt).toBe("check src/b.ts please");
    expect(req!.hints.explicit_paths).toEqual(["src/b.ts", "src/a.ts"]);
    expect(req!.hints.selections).toEqual([{ path: "src/a.ts", start_line: 3, end_line: 5, text: "let x = 1;" }]);
    expect(req!.hints.open_files).toEqual(["src/a.ts"]);
    expect(req!.approval_mode).toBe("APPROVAL_MODE_PLAN");
    expect(req!.model).toEqual({ provider: "anthropic", model_id: "claude-sonnet-4-5", base_url: "https://gw.local", profile: "" });
    // Zero budget lets the daemon apply its own defaults.
    expect(req!.budget).toEqual({ max_tool_calls: 0, max_output_tokens: 0, max_wall_seconds: 0 });
  });

  it("maps every composer mode onto its ApprovalMode", async () => {
    const cases: Array<[Parameters<DesktopSessionController["send"]>[1], string]> = [
      ["ask", "APPROVAL_MODE_ASK"],
      ["auto", "APPROVAL_MODE_AUTO"],
      ["readonly", "APPROVAL_MODE_READ_ONLY"],
      ["plan", "APPROVAL_MODE_PLAN"],
    ];
    for (const [mode, proto] of cases) {
      const h = harness();
      h.controller.setWorkspace("/w/one", "one");
      await h.controller.send("go", mode, "", { attachActiveFile: false, attachSelection: false });
      expect(h.requests[0]?.approval_mode).toBe(proto);
    }
  });

  it("omits detached context and keeps the prompt intact", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    h.controller.setEditorContext({ path: "src/a.ts", languageId: "typescript", selection: { startLine: 1, endLine: 2, text: "x" } });
    await h.controller.send("plain question", "ask", "", { attachActiveFile: false, attachSelection: false });
    const req = h.requests[0]!;
    expect(req.hints.explicit_paths).toEqual([]);
    expect(req.hints.selections).toEqual([]);
    expect(req.user_prompt).toBe("plain question");
  });

  it("reports a CreateRun failure as an error notice and stops the sending state", async () => {
    const h = harness({
      createRun: () => Promise.reject(Object.assign(new Error("no workspace"), { code: 3, details: "workspace_root invalid" })),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hi", "ask", "", { attachActiveFile: false, attachSelection: false });
    const notice = h.posted.filter((m) => m.type === "notice").at(-1);
    expect(notice).toMatchObject({ level: "error" });
    expect(h.posted.filter((m) => m.type === "sending").map((m) => (m as { active: boolean }).active)).toEqual([true, false]);
  });
});

describe("usage ledger hook", () => {
  it("records RunMetrics with the run's model label, workspace and gateway fields", async () => {
    const h = harness();
    h.controller.setWorkspace("/ws/a", "a");
    await h.controller.handle({ type: "send", text: "hi", mode: "ask", modelId: "anthropic/claude-sonnet-4-5", options: { attachActiveFile: false, attachSelection: false } });
    emit(h.streams[0]!, {
      event_seq: 4,
      timestamp_ms: 1700,
      payload: "metrics",
      metrics: { input_tokens: 120, output_tokens: 30, tool_calls: 2, wall_ms: 900, cost_usd_micros: "4200", cache_read_tokens: 20, cached: false, profile: "default", model_calls: 3 },
    } as unknown as RunEventProto);
    expect(h.usage).toEqual([
      { runId: "run-1", workspaceRoot: "/ws/a", model: "anthropic/claude-sonnet-4-5", tsMs: 1700, inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, costUsdMicros: 4200, modelCalls: 3 },
    ]);
  });
});

describe("desktop-only message handling", () => {
  it("answers a stray pickFile request so the composer does not stay in picking state", async () => {
    const h = harness();
    await h.controller.handle({ type: "pickFile" });
    expect(h.posted.at(-1)).toEqual({ type: "filePicked", path: null });
  });

  it("answers searchFiles with workspace-relative paths", async () => {
    const h = harness();
    await h.controller.handle({ type: "searchFiles", requestId: 7, query: "a", limit: 10 });
    expect(h.posted.at(-1)).toEqual({ type: "fileSearchResults", requestId: 7, paths: ["src/a.ts"], error: null });
  });

  it("routes openSettings to the desktop route instead of a VS Code command", async () => {
    const h = harness();
    await h.controller.handle({ type: "openSettings" });
    expect(h.desktop.at(-1)).toEqual({ type: "command", command: "settings" });
  });

  it("relays a file open request to the Monaco panel", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "openFile", path: "src/a.ts" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/a.ts" });
  });

  it("sends a plan decision as ApproveTool with the edited text and mirrors it locally", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "approvePlan", runId: "run-1", callId: "plan-1", choice: "edit", editedPlan: "  1. do less  " });
    expect(h.approvals).toEqual([{ runId: "run-1", callId: "plan-1", approved: true, editedPlan: "1. do less" }]);
    expect(h.posted.at(-1)).toEqual({ type: "planDecided", runId: "run-1", callId: "plan-1", decision: "edited" });
  });

  it("rejects an empty edited plan instead of sending it", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "approvePlan", runId: "run-1", callId: "plan-1", choice: "edit", editedPlan: "   " });
    expect(h.approvals).toEqual([]);
    expect(h.posted.at(-1)).toMatchObject({ type: "notice", level: "error" });
  });

  it("turns a write-tool approval preview into a side-by-side diff document", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({
      type: "openDiff",
      toolName: "builtin:write_file",
      argumentsJson: JSON.stringify({ path: "src/a.ts", content: "new content\n" }),
      preview: "",
      callId: "c1",
    });
    const ev = h.desktop.at(-1);
    expect(ev).toMatchObject({ type: "openDiff", path: "src/a.ts", original: "current content\n", modified: "new content\n" });
  });

  it("auto-opens the first changed file diff after the run completes (not mid-run)", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("edit a", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["src/a.ts"]));
    await new Promise((r) => setTimeout(r, 0));

    expect(h.desktop.filter((ev) => ev.type === "openDiff")).toHaveLength(0);

    emit(h.streams[0]!, {
      event_seq: 8,
      timestamp_ms: 100,
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_COMPLETED" },
    } as unknown as RunEventProto);
    await new Promise((r) => setTimeout(r, 0));

    expect(h.checkpointFileCalls).toEqual([{ checkpointId: "cp-1", path: "src/a.ts", maxBytes: 2 * 1024 * 1024 }]);
    expect(h.desktop.at(-1)).toMatchObject({ type: "openDiff", path: "src/a.ts", original: "before the run\n", modified: "current content\n" });
  });

  it("diffs a file from a FilesChanged card against the run's checkpoint", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("edit a", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["src/a.ts"]));
    await new Promise((r) => setTimeout(r, 0));

    await h.controller.handle({ type: "openFile", path: "src/a.ts" });

    expect(h.checkpointFileCalls.filter((c) => c.path === "src/a.ts").length).toBeGreaterThanOrEqual(1);
    const ev = h.desktop.at(-1);
    expect(ev).toMatchObject({ type: "openDiff", path: "src/a.ts", original: "before the run\n", modified: "current content\n" });
    expect((ev as { title: string }).title).toContain("运行前 vs 当前");
  });

  it("shows an empty base for a file the run created", async () => {
    const h = harness({
      checkpointFile: async () => ({ exists_before: false, content: new Uint8Array(), truncated: false, too_large: false }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("create b", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["src/b.ts"]));

    await h.controller.handle({ type: "openFile", path: "src/b.ts" });
    expect(h.desktop.at(-1)).toMatchObject({ type: "openDiff", path: "src/b.ts", original: "", modified: "current content\n" });
  });

  it("opens the plain file when the checkpoint has no usable base", async () => {
    const h = harness({
      checkpointFile: async () => ({ exists_before: true, content: new Uint8Array(), truncated: false, too_large: true }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("edit big", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["big.bin"]));

    await h.controller.handle({ type: "openFile", path: "big.bin" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "big.bin" });
  });

  it("does not query a checkpoint for a file no run touched", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("look around", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["src/a.ts"]));
    await new Promise((r) => setTimeout(r, 0));

    await h.controller.handle({ type: "openFile", path: "src/untouched.ts" });
    expect(h.checkpointFileCalls).toEqual([]);
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/untouched.ts" });
  });

  it("drops a session load the user superseded while it was still running", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      listRuns: async () => {
        await gate;
        return [runSummary({ run_id: "run-1", workspace_root: "/w/one", status: "RUN_STATUS_COMPLETED" })];
      },
    });
    h.controller.setWorkspace("/w/one", "one");

    const loading = h.controller.replay("run-1");
    h.controller.newSession();
    h.posted.length = 0;
    release!();
    await loading;

    expect(h.posted.filter((m) => m.type === "snapshot")).toEqual([]);
    const internal = h.controller as unknown as { activeSessionRootRunId: string | null };
    expect(internal.activeSessionRootRunId).toBe(null);
  });

  it("sends the next turn to the session the user just opened, not the one still running", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let created = 0;
    const h = harness({
      createRun: async () => {
        created += 1;
        return { run_id: `new-${created}`, status: "RUN_STATUS_CREATED" as const };
      },
      listRuns: async () => {
        await gate;
        return [runSummary({ run_id: "old-1", workspace_root: "/w/one", status: "RUN_STATUS_COMPLETED" })];
      },
    });
    h.controller.setWorkspace("/w/one", "one");
    // `new-1` never receives a terminal status, so the first session stays live.
    await h.controller.send("long task", "auto", "", { attachActiveFile: false, attachSelection: false });

    const opening = h.controller.openRunFromSidebar("old-1", "/w/one", "one");
    const sending = h.controller.send("5+5=?", "auto", "", {
      attachActiveFile: false,
      attachSelection: false,
      parallel: true,
    });
    release!();
    await Promise.all([opening, sending]);

    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]?.parent_run_id).toBe("old-1");
  });

  it("files a turn under the session it was composed in rather than the active one", async () => {
    let created = 0;
    const h = harness({
      createRun: async () => {
        created += 1;
        return { run_id: `new-${created}`, status: "RUN_STATUS_CREATED" as const };
      },
      listRuns: async () => [runSummary({ run_id: "old-1", workspace_root: "/w/one", status: "RUN_STATUS_COMPLETED" })],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.openRunFromSidebar("old-1", "/w/one", "one");
    // A rebuilt chain carries no status until StreamRun replays it.
    emit(h.streams.at(-1)!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    // The host moves on to a blank draft while the user is still typing.
    h.controller.newSession();

    await h.controller.handle({
      type: "send",
      text: "3+3=?",
      mode: "auto",
      modelId: "",
      options: { attachActiveFile: false, attachSelection: false },
      sessionRootRunId: "old-1",
    });

    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.parent_run_id).toBe("old-1");
  });

  it("every bulk timeline message describes the conversation it ships with", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("first", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, statusChanged(1, "RUN_STATUS_COMPLETED"));
    h.controller.newSession();
    await h.controller.send("second", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.replay("run-1");

    const frames = h.posted.filter(
      (m): m is Extract<HostToWebview, { type: "init" | "snapshot" }> => m.type === "init" || m.type === "snapshot",
    );
    expect(frames.length).toBeGreaterThan(1);
    // This replaces the old `epoch` counter: rather than letting the renderer guess which bulk
    // message is stale, every frame must be internally consistent on its own.
    for (const frame of frames) {
      const view = frame.sessionView;
      expect(view).toBeDefined();
      if (!view) continue;
      expect(sessionViewMatchesConversation(view, frame.conversation)).toBe(true);
      expect(view.runIds).toEqual(frame.conversation.runs.map((r) => r.runId));
      if (view.origin === "cache") expect(view.phase).toBe("loading");
    }
  });

  it("keeps one session in memory when the daemon and the window spell the workspace root differently", async () => {
    const h = harness({
      listRuns: async () => [runSummary({ run_id: "run-1", workspace_root: "d:/w/one", status: "RUN_STATUS_COMPLETED" })],
    });
    h.controller.setWorkspace("D:\\w\\one\\", "one");
    await h.controller.send("first turn", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.openRunFromSidebar("run-1", "d:/w/one", "one");

    // Sessions are keyed by session root run id alone, so workspace spelling cannot split one
    // session into two entries the way a `{workspaceKey}:{root}` cache key could.
    expect([...entriesOf(h.controller).keys()]).toEqual(["run-1"]);
  });

  it("buffers events for a run with no timeline yet and replays them once the run is adopted", async () => {
    const h = harness();
    vi.mocked(h.client.getRun).mockImplementation(async (runId: string) => {
      if (runId !== "run-2") return null;
      return runSummary({
        run_id: "run-2",
        parent_run_id: "run-1",
        user_prompt: "delegated work",
        status: "RUN_STATUS_EXECUTING",
        created_at_ms: "2000",
      }) as never;
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });

    const internal = h.controller as unknown as {
      onRunEvent(runId: string, raw: RunEventProto): void;
      orphanRunEvents: Map<string, unknown[]>;
      conversation: { runs: Array<{ runId: string; items: Array<{ kind: string; text?: string }> }> };
    };

    internal.onRunEvent("run-2", {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "child output", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);

    await vi.waitFor(() => {
      expect(internal.orphanRunEvents.has("run-2")).toBe(false);
    });

    const adopted = internal.conversation.runs.find((r) => r.runId === "run-2");
    expect(adopted).toBeDefined();
    expect(adopted!.items.some((i) => i.kind === "assistant" && i.text === "child output")).toBe(true);
  });

  it("newSession bundles sessionView draft inside snapshot", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;

    await h.controller.handle({ type: "newSession", draftId: "sidebar-draft:99" });

    const snap = h.posted.find((m) => m.type === "snapshot");
    expect(snap?.type).toBe("snapshot");
    if (snap?.type !== "snapshot") throw new Error("expected snapshot");
    expect(snap.sessionView?.phase).toBe("draft");
    expect(snap.sessionView?.draftId).toBe("sidebar-draft:99");
    expect(h.posted.some((m) => m.type === "sessionView")).toBe(false);
  });

  it("send from draft bundles sessionView ready inside snapshot", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "newSession", draftId: "sidebar-draft:1" });
    h.posted.length = 0;

    await h.controller.handle({
      type: "send",
      text: "first turn",
      mode: "ask",
      modelId: "",
      options: { attachActiveFile: false, attachSelection: false },
      forceNewSession: true,
    });

    const ready = h.posted.filter((m) => m.type === "snapshot" && m.sessionView?.phase === "ready");
    expect(ready.length).toBeGreaterThan(0);
    const last = ready.at(-1);
    expect(last?.type).toBe("snapshot");
    if (last?.type !== "snapshot") throw new Error("expected snapshot");
    expect(last.sessionView?.sessionRootRunId).toBe("run-1");
    expect(last.sessionView?.runIds).toContain("run-1");
    expect(h.posted.some((m) => m.type === "runCreated")).toBe(false);
  });

  it("falls back to the daemon's unified diff when the proposed content cannot be computed", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({
      type: "openDiff",
      toolName: "mcp:github:create_pr",
      argumentsJson: "{}",
      preview: "@@ -1 +1 @@\n-old\n+new\n",
      callId: "c2",
    });
    const ev = h.desktop.at(-1);
    expect(ev).toMatchObject({ type: "openDiff", original: "old", modified: "new" });
  });
});
