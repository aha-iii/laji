// Session controller behaviour that the desktop adds on top of the upstream
// chat logic: workspace switching with per-workspace memory, CreateRun payload
// assembly from the Monaco editor context, and approval notifications.

import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { WorkspaceFiles } from "../src/main/files";

import type { DaemonClient, RunStreamHandlers } from "@laji/client-core/daemon/client";
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConnectionState } from "@laji/client-core/shared/model";
import type { CreateRunRequestProto, DaemonModelCatalog, GetCheckpointFileResponseProto, RunEventProto, RunSummaryProto } from "@laji/client-core/shared/protocol";

import type { DesktopEvent } from "../src/shared/desktop-messages";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { WorkspaceSession } from "../src/shared/state";
import type { UsageEntry } from "../src/shared/usage";
import { sessionViewMatchesConversation } from "../src/shared/session-view";
import { DesktopSessionController } from "../src/main/session";
import type { SessionDaemon, SessionHost, SessionSettings } from "../src/main/session";
import type { TimelineController } from "../src/main/timeline/timeline-controller";
import type { SessionEntry } from "../src/main/timeline/session-registry";

// `session.ts` 会读 `app.getPath("userData")` 计算 companion 空间路径；vitest 里没有 Electron 运行时，
// 不提供就会在最基本的 send 上抛 `Cannot read properties of undefined (reading 'getPath')`。
vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/laji-test-userdata" },
}));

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

/** 主进程待发队列里的条目（队列只活在主进程内，测试直接读它验证入队/出队）。 */
function queuedOf(controller: DesktopSessionController): Array<{ id: string; prompt: string }> {
  const items = (controller as unknown as { parallelQueue: Array<{ id: string; text: string }> }).parallelQueue;
  return items.map((q) => ({ id: q.id, prompt: q.text }));
}

const CONNECTED: ConnectionState = { status: "connected", version: "0.1.0", socketPath: "unix:/tmp/s", detail: null };

/**
 * Real workspace directory for the open-file cases: `openFile` only pushes a document for a
 * path that exists on disk, so a fake `/w/one` would now (rightly) be reported as missing.
 */
function tempWorkspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-ws-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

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
    readWorkspaceFile?: (root: string, rel: string) => Promise<string | null>;
    /** Daemon `ListModelProfiles` mirror; omitted → catalog unavailable (null). */
    listModelProfiles?: () => Promise<DaemonModelCatalog | null>;
    /** Desktop-side config.toml repair hook wired from `index.ts`. */
    repairModelProfiles?: () => Promise<void>;
    /** Composer model settings; omitted → a plain gateway provider/model pair. */
    model?: SessionSettings["model"];
    /** 覆盖 `desktopSettings()`（例如把 `parallelQueueMode` 钉在回滚档）。 */
    desktopSettings?: Partial<typeof DEFAULT_SETTINGS>;
    /** 真实工作区目录：主进程的 `matchWorkspaceFile` 靠它解析正文里的短路径。 */
    workspaceRoot?: string;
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
    suggestSessionTitle: vi.fn(async () => ""),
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
          const status = (ev as { status_changed?: { status?: (typeof listedRuns)[number]["status"] } }).status_changed?.status;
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
    // Mirrors `ListModelProfiles`: the authority for `[[model.profiles]]` names. Returning
    // `null` (the default here) means "catalog unknown", the same as an unreachable daemon.
    listModelProfiles: vi.fn(async () => (over.listModelProfiles ? await over.listModelProfiles() : null)),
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
    recoverConnection: async () => true,
    handleTransportFailure: async () => true,
    restart: async () => undefined,
  };
  const host: SessionHost = {
    applySuggestedTitle: vi.fn(),
    post: (m) => posted.push(m),
    // 定向投递：测试里只有一个「窗口」，两种投递落到同一个记录表，帧序列与广播时一致。
    postTo: (_editorId, m) => posted.push(m),
    pushDesktop: (e) => desktop.push(e),
    desktopSettings: () => ({ ...DEFAULT_SETTINGS, ...(over.desktopSettings ?? {}) }),
    notify: (title, body) => notifications.push({ title, body }),
    confirm: async () => true,
    confirmApproval: async () => "allow",
    readWorkspaceFile: over.readWorkspaceFile ?? (async () => "current content\n"),
    searchWorkspaceFiles: async () => ["src/a.ts"],
    matchWorkspaceFile: async (rel, anchors) =>
      new WorkspaceFiles().matchFileLoose(over.workspaceRoot ?? "/w/one", rel, anchors ?? []),
    recordUsage: (entry) => usage.push(entry),
  };
  const memory = {
    session: (ws: string) => sessions.get(ws) ?? null,
    setSession: (ws: string, patch: Partial<WorkspaceSession>) => {
      sessions.set(ws, { toolSurface: null, mode: null, modelId: null, parentRunId: null, selectedSessionRootRunId: null, ...(sessions.get(ws) ?? {}), ...patch });
    },
  };
  const settings: SessionSettings = {
    model: over.model ?? { provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "https://gw.local", presets: [] },
    repairModelProfiles: over.repairModelProfiles,
    defaultMode: "ask",
    telemetry: false,
    locale: "zh-CN",
    maxToolCalls: 500,
    maxOutputTokens: 8192,
    maxWallSeconds: 600,
  };
  /** Controller diagnostics. `error` here means an invariant broke, so tests can assert on it. */
  const logs: Array<{ level: "info" | "warn" | "error"; message: string }> = [];
  const log = {
    info: () => undefined,
    warn: (message: string) => logs.push({ level: "warn", message }),
    error: (message: string) => logs.push({ level: "error", message }),
  };
  const controller = new DesktopSessionController(daemon, memory, host, log, settings);
  return { controller, host, posted, desktop, notifications, sessions, requests, approvals, client, streams, checkpointFileCalls, usage, logs, listedRuns };
}

function sonnetHarness() {
  return harness({
    model: {
      provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "https://gw.local", presets: [],
      userModels: [{ id: "sonnet", presetId: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "https://gw.local", enabled: true }],
    },
    listModelProfiles: async () => ({
      defaultProfile: "sonnet", taskRouting: true, stageRouting: false,
      profiles: [{ name: "sonnet", provider: "anthropic", modelId: "claude-sonnet-4-5", supportsTools: true, supportsReasoning: false }],
    }),
  });
}

/** Feed an event into the run's open stream, the way the daemon would. */
function emit(stream: { handlers: RunStreamHandlers }, event: RunEventProto): void {
  stream.handlers.onEvent(event);
}

/**
 * 弹层打开时会取消子 run 的镜像流（`openSubagentRun`），这条弹层流就是它唯一的进度来源。
 * daemon 静默结束它（`onEnd`，无 error）时以前只是把最后一帧 post 出去就结束，弹层会永远
 * 停在那一帧——典型表现就是「卡在思考中、只打了一点」，关了重开才因重新订阅而恢复。
 */
describe("sub-agent overlay 流活性", () => {
  it("静默断流但 run 仍在运行时会自动续订，且不把弹层判成失败", async () => {
    const h = harness();
    const child = "child-live";
    vi.mocked(h.client.getRun).mockResolvedValue({
      run_id: child,
      user_prompt: "回报 L39-67 原文",
      status: "RUN_STATUS_EXECUTING",
      created_at_ms: 1,
      parent_run_id: "parent-1",
      workspace_root: "/w/one",
      approval_mode: "APPROVAL_MODE_ASK",
      model: { provider: "", model_id: "", base_url: "", profile: "" },
      kind: "RUN_KIND_AGENT",
    } as never);

    await h.controller.openSubagentRun(child);
    const opened = h.streams.filter((s) => s.runId === child);
    expect(opened.length).toBeGreaterThan(0);

    opened[opened.length - 1]!.handlers.onEnd();

    await vi.waitFor(
      () => {
        expect(h.streams.filter((s) => s.runId === child).length).toBeGreaterThan(opened.length);
      },
      { timeout: 3_000 },
    );

    const detail = h.posted.filter((m) => m.type === "subagentDetail").at(-1);
    if (detail?.type !== "subagentDetail") throw new Error("expected subagentDetail");
    expect(detail.conversation.runs[0]?.status).not.toBe("failed");
  });

  it("弹层静默不吐帧、宿主镜像继续前进时自动重开弹层并追平内容", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const parent = "run-1";
      const child = "child-silent";
      vi.mocked(h.client.getRun).mockImplementation(async (runId: string) =>
        runId === child
          ? (runSummary({
              run_id: child,
              parent_run_id: parent,
              user_prompt: "回报 L39-67 原文",
              status: "RUN_STATUS_EXECUTING",
              created_at_ms: "2000",
            }) as never)
          : null,
      );
      const internal = h.controller as unknown as {
        onRunEvent(runId: string, raw: RunEventProto): void;
      };
      h.controller.setWorkspace("/w/one", "one");
      await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });

      // 宿主会话里先有一条子 run（卡片的数据源），弹层从它做种。
      internal.onRunEvent(parent, {
        event_seq: 1,
        timestamp_ms: 1,
        payload: "subagent_started",
        subagent_started: { child_run_id: child, task: "回报 L39-67 原文", kind: "explore" },
      } as unknown as RunEventProto);
      internal.onRunEvent(child, {
        event_seq: 2,
        timestamp_ms: 2,
        payload: "assistant_delta",
        assistant_delta: { text_delta: "early progress", kind: "ASSISTANT_DELTA_KIND_TEXT" },
      } as unknown as RunEventProto);

      await h.controller.openSubagentRun(child);
      const openedCount = h.streams.filter((s) => s.runId === child).length;
      expect(openedCount).toBeGreaterThan(0);

      // 之后弹层这条流一帧不吐（半开连接），宿主镜像却继续前进：用户看到的就是
      // 「卡片在动、弹层冻住，关掉重开才恢复」。
      internal.onRunEvent(child, {
        event_seq: 3,
        timestamp_ms: 3,
        payload: "assistant_delta",
        assistant_delta: { text_delta: "late progress", kind: "ASSISTANT_DELTA_KIND_TEXT" },
      } as unknown as RunEventProto);

      await vi.advanceTimersByTimeAsync(8_000);

      // 自愈就是用户手动那一步（本地取消 + 重新打开）：这条 run 上出现新流，弹层内容也已
      // 包含镜像里那条更晚的文本。
      expect(h.streams.filter((s) => s.runId === child).length).toBeGreaterThan(openedCount);
      await vi.advanceTimersByTimeAsync(500);
      const detail = h.posted.filter((m) => m.type === "subagentDetail").at(-1);
      if (detail?.type !== "subagentDetail") throw new Error("expected subagentDetail");
      expect(JSON.stringify(detail.conversation)).toContain("late progress");
      expect(h.logs.some((l) => l.level === "warn" && l.message.includes("re-opening the overlay"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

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

/** `ToolStarted` event: the row for a tool call appears in the stream. */
function toolStarted(seq: number, callId: string): RunEventProto {
  return {
    event_seq: seq,
    timestamp_ms: seq,
    payload: "tool_started",
    tool_started: { call_id: callId, tool_name: "builtin:web_search", arguments_json: '{"query":"x"}', preview: "" },
  } as unknown as RunEventProto;
}

/** `ApprovalRequested` event: the daemon blocks the call until a decision arrives. */
function approvalRequested(seq: number, callId: string): RunEventProto {
  return {
    event_seq: seq,
    timestamp_ms: seq,
    payload: "approval_requested",
    approval_requested: {
      call_id: callId,
      tool_name: "builtin:web_search",
      arguments_json: '{"query":"x"}',
      reason: "network access",
      preview: "",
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
    await vi.waitFor(() => expect(timelineOf(h.controller).conversation.runs[0]!.status).toBe("failed"));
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
      toolSurface: null,
      mode: "ask",
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: "root-1",
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "ready" });

    await vi.waitFor(() => expect(h.streams.map((s) => s.runId).sort()).toEqual(["root-1", "turn-2", "turn-3"]));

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

    // Stored rows are reduced under a replay hold. The final snapshot must include the text and terminal status.
    const replayed = h.posted.filter((m) => m.type === "snapshot").at(-1)?.conversation.runs.find((r) => r.runId === "run-dead");
    expect(replayed?.items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "partial answer" }));
    expect(replayed?.status).toBe("failed");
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

  it("标题生成不阻塞发送，切换工作区后仍归原会话", async () => {
    const h = harness();
    let finish!: (title: string) => void;
    vi.mocked(h.client.suggestSessionTitle).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    h.controller.setWorkspace("/w/one", "one");
    expect(await h.controller.send("能否把登录的报错改得清楚一点", "ask", "auto", {
      attachActiveFile: false, attachSelection: false,
    })).toBe(true);
    expect(h.streams).toHaveLength(1);
    expect(h.client.suggestSessionTitle).toHaveBeenCalledWith("run-1", false, "zh-CN");
    expect(h.host.applySuggestedTitle).not.toHaveBeenCalled();
    h.controller.setWorkspace("/w/two", "two");
    finish("  优化登录错误提示  ");
    await vi.waitFor(() => expect(h.host.applySuggestedTitle).toHaveBeenCalledWith("/w/one", "run-1", "优化登录错误提示"));
  });

  it.each([
    ["", "登录页错误提示", "登录页错误提示"],
    ["请分析这张截图", "排查登录失败", "排查登录失败"],
    ["", "", "图片会话"],
  ])("首轮带图时按画面命名或使用兜底标题 %s → %s", async (prompt, suggestion, title) => {
    const h = harness();
    vi.mocked(h.client.suggestSessionTitle).mockResolvedValue(suggestion);
    h.controller.setWorkspace("/w/one", "one");
    expect(await h.controller.send(prompt, "ask", "auto", {
      attachActiveFile: false, attachSelection: false, mediaPaths: ["shot.png"],
    })).toBe(true);
    expect(h.requests[0]?.user_prompt).toBe(prompt);
    expect(h.requests[0]?.hints?.media?.[0]?.path).toBe("shot.png");
    expect(h.client.suggestSessionTitle).toHaveBeenCalledWith("run-1", true, "zh-CN");
    await vi.waitFor(() => expect(h.host.applySuggestedTitle).toHaveBeenCalledWith("/w/one", "run-1", title));
  });

  it("标题请求失败不影响主会话，也不弹错误提示", async () => {
    const h = harness();
    vi.mocked(h.client.suggestSessionTitle).mockRejectedValue(new Error("UNIMPLEMENTED"));
    h.controller.setWorkspace("/w/one", "one");
    expect(await h.controller.send("查一下登录失败的原因", "ask", "auto", {
      attachActiveFile: false, attachSelection: false,
    })).toBe(true);
    expect(h.client.suggestSessionTitle).toHaveBeenCalledTimes(1);
    expect(h.host.applySuggestedTitle).not.toHaveBeenCalled();
    expect(h.posted.filter((m) => m.type === "notice" && m.level === "error")).toEqual([]);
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
    expect(h.client.suggestSessionTitle).toHaveBeenCalledTimes(1);
    expect(h.client.suggestSessionTitle).toHaveBeenCalledWith("run-1", false, "zh-CN");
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
  it("switches workspace while a live run continues in the background", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;
    expect(h.controller.setWorkspace("/w/two", "two")).toBe(true);
    const init = h.posted.find((m) => m.type === "init" && m.resetSession);
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.sessionView?.phase).toBe("draft");
    expect(h.controller.panelConfig().workspaceRoot).toBe("/w/two");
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
    timelineOf(h.controller).deleteSession("run-1", "/w/one");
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
      toolSurface: null,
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
      toolSurface: null,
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

    const last = frames.at(-1);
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
      toolSurface: null,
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

  it("setWorkspace bundles a restoring frame that already names the remembered session", () => {
    const h = harness();
    h.sessions.set("/w/two", {
      toolSurface: null,
      mode: "ask",
      modelId: null,
      parentRunId: "run-9",
      selectedSessionRootRunId: "run-9",
    });
    h.posted.length = 0;

    expect(h.controller.setWorkspace("/w/two", "two")).toBe(true);

    const init = h.posted.find((m) => m.type === "init");
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    // 空 draft 帧会把渲染端整块时间线清掉（恢复一旦失败就再也回不来），
    // 这一帧必须是「正在打开 run-9」。
    expect(init.sessionView?.sessionRootRunId).toBe("run-9");
    expect(init.sessionView?.phase).not.toBe("draft");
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
      toolSurface: null,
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

  it("daemon-held 档（回滚）：并行任务建到 daemon 队列，不抢跑、也不进时间线", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
      desktopSettings: { parallelQueueMode: "daemon-held" },
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false, parallel: true });

    // 主 Run 还在跑：并行任务以 `start_held` 建到 daemon 队列，不抢跑、也不进时间线
    // （排队行由任务面板代表，且只属于这个会话）。
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.parent_run_id).toBe("run-1");
    expect(h.requests[0]?.start_held).toBe(true);
    expect(h.posted.filter((m) => m.type === "parallelQueued").at(-1)).toMatchObject({
      items: [{ id: "run-2", prompt: "1+1=?" }],
    });

    // 运行中的任务放行后（首个非 created 状态）才物化到 anchor 所在的会话下。
    emit(h.streams[1]!, statusChanged(1, "RUN_STATUS_EXECUTING"));
    const timeline = timelineOf(h.controller);
    expect(timeline.sessionRootForRun("run-1")).toBe("run-1");
    expect(timeline.sessionRootForRun("run-2")).toBe("run-1");
    // 物化行的状态必须带上触发它的那条事件：否则新行停在 created，任务面板（只数
    // executing/awaiting）既没有排队行、也不显示「运行中」。
    const materialized = entriesOf(h.controller)
      .get("run-1")!
      .conversation.runs.find((r) => r.runId === "run-2");
    expect(materialized?.status).toBe("executing");
    expect(
      h.posted.filter((m) => m.type === "runCreated" && m.run.runId === "run-2").at(-1),
    ).toMatchObject({ status: "executing" });
  });

  it("client-queue 档（默认）：并行发送不建 run，拒绝后不落任何记录", async () => {
    let n = 0;
    const h = harness({
      createRun: async (req) => {
        // 第二条（并行）模拟 daemon 在无名额时的拒绝：`reject_when_no_slot` 下既不执行也不落库。
        if (req.reject_when_no_slot) {
          throw new Error("concurrency limit reached (4): no slot and reject_when_no_slot");
        }
        return { run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const };
      },
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", { attachActiveFile: false, attachSelection: false, parallel: true });

    // 排队期不落 run：请求带着「无名额就拒绝」的旗标，且不挂 daemon held run。
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.start_held).toBe(false);
    expect(h.requests[0]?.reject_when_no_slot).toBe(true);
    // 被拒绝就没有 run：时间线不多行、任务面板也没有 daemon 排队行（消息留在调用方队列里）。
    const entry = entriesOf(h.controller).get("run-1");
    expect(entry?.conversation.runs.filter((r) => r.runId !== "run-1")).toEqual([]);
    expect(h.posted.filter((m) => m.type === "parallelQueued").at(-1)).toMatchObject({ items: [] });
  });

  it("client-queue 档：忙时带 queueIfBusy 的并行发送零 CreateRun，只进主进程待发队列", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.requests.length = 0;

    await h.controller.send("1+1=?", "auto", "", {
      attachActiveFile: false,
      attachSelection: false,
      parallel: true,
      queueIfBusy: true,
    });

    // 排队期零 run：没有 CreateRun、没有 daemon held run，时间线上也没有新行；
    // 只有主进程待发队列里多了一条意图（渲染器据此清输入框并画排队条）。
    expect(h.requests).toHaveLength(0);
    expect(h.posted.filter((m) => m.type === "parallelQueued").at(-1)).toMatchObject({
      items: [{ prompt: "1+1=?" }],
    });
    expect(queuedOf(h.controller)).toHaveLength(1);
    expect(entriesOf(h.controller).get("run-1")?.conversation.runs.map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("client-queue 档：放行时恰好 CreateRun 一次并把条目出队", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.send("1+1=?", "auto", "", {
      attachActiveFile: false,
      attachSelection: false,
      parallel: true,
      queueIfBusy: true,
    });
    h.requests.length = 0;

    // 「运行中的任务全部结束」：主 Run 终态 → drainParallelQueue 放行队首意图。
    emit(h.streams[0]!, statusChanged(1, "RUN_STATUS_COMPLETED"));

    await vi.waitFor(() => {
      expect(h.requests).toHaveLength(1);
    });
    // 此刻会话已空闲，放行就是一次普通 CreateRun（无名额也要能开跑，不再带拒绝旗标）。
    expect(h.requests[0]?.user_prompt).toBe("1+1=?");
    expect(h.requests[0]?.reject_when_no_slot).toBeUndefined();
    expect(queuedOf(h.controller)).toEqual([]);
    expect(h.posted.filter((m) => m.type === "parallelQueued").at(-1)).toMatchObject({ items: [] });
  });

  it("client-queue 档：放行时无名额则条目留在队首并提示名额释放后自动开始", async () => {
    let n = 0;
    const h = harness({
      createRun: async (req) => {
        // daemon 在无名额 + reject_when_no_slot 下既不执行也不落库，只返回 FAILED_PRECONDITION。
        if (req.reject_when_no_slot) {
          throw Object.assign(new Error("concurrency limit reached (4)"), {
            code: 9,
            details: "concurrency limit reached (4): no slot and reject_when_no_slot",
          });
        }
        return { run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const };
      },
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("main task", "ask", "", { attachActiveFile: false, attachSelection: false });
    await h.controller.send("1+1=?", "auto", "", {
      attachActiveFile: false,
      attachSelection: false,
      parallel: true,
      queueIfBusy: true,
    });
    const id = queuedOf(h.controller)[0]!.id;
    // `notice("info")` 在本仓只是日志（不推渲染层），直接拦住 log.info 看放行失败时的提示。
    const infoLogs: string[] = [];
    (h.controller as unknown as { log: { info: (m: string) => void } }).log.info = (m) => infoLogs.push(m);
    h.posted.length = 0;
    h.requests.length = 0;

    // 面板「立即开始」：主 Run 还在跑 → 带 reject_when_no_slot 的 CreateRun 被 daemon 拒绝。
    await h.controller.handle({ type: "parallelQueueStart", id });
    await vi.waitFor(() => {
      expect(infoLogs.some((m) => m.includes("名额释放后自动开始"))).toBe(true);
    });

    // 拒绝 = 条目留在队首（等名额释放后自动开始），不落任何 run、不弹「启动失败」。
    expect(queuedOf(h.controller)).toMatchObject([{ id, prompt: "1+1=?" }]);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.reject_when_no_slot).toBe(true);
    expect(h.posted.some((m) => m.type === "runCreated")).toBe(false);
    // 无名额是预期：不弹「启动失败」这类错误提示（模型解析等其他 notice 不在此列）。
    expect(
      h.posted.some((m) => m.type === "notice" && m.level === "error" && m.message.includes("启动失败")),
    ).toBe(false);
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
    timelineOf(h.controller).deleteSession("run-1", "/w/one");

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

  it("selectSession keeps the running turn and delivers a fresh snapshot after renderer invalidation", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    h.posted.length = 0;
    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });
    expect(timelineOf(h.controller).conversation.runs.map((r) => r.runId)).toEqual(["run-1"]);
    expect(h.posted.some((m) => m.type === "snapshot" && m.conversation.runs.length === 0)).toBe(false);
    h.posted.length = 0;
    timelineOf(h.controller).invalidateFrameDedupe();
    await h.controller.handle({ type: "selectSession", sessionRootRunId: "run-1" });
    const snap = h.posted.find((m) => m.type === "snapshot");
    expect(snap?.conversation.runs.map((r) => r.runId)).toEqual(["run-1"]);
    expect(h.streams).toHaveLength(1);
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

    timelineOf(h.controller).deleteSession("run-1", "/w/one");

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
    const h = sonnetHarness();
    h.sessions.set("/w/one", { toolSurface: null, selectedSessionRootRunId: null, mode: "plan", modelId: "profile:sonnet", parentRunId: "r-prev" });
    expect(h.controller.setWorkspace("/w/one", "one")).toBe(true);

    const init = h.posted.at(-1);
    expect(init?.type).toBe("init");
    if (init?.type !== "init") throw new Error("expected init");
    expect(init.config.workspaceRoot).toBe("/w/one");
    expect(init.config.workspaceName).toBe("one");
    expect(init.mode).toBe("plan");
    expect(init.modelId).toBe("profile:sonnet");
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
    const h = sonnetHarness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "ready" });
    h.controller.setEditorContext({ path: "src/a.ts", languageId: "typescript", selection: { startLine: 3, endLine: 5, text: "let x = 1;" } });

    await h.controller.send("check @src/b.ts please", "plan", "profile:sonnet", { attachActiveFile: true, attachSelection: true });

    const req = h.requests[0];
    expect(req).toBeDefined();
    expect(req!.workspace_root).toBe("/w/one");
    // The `@` marker is stripped from the prompt and the path travels as an explicit hint.
    expect(req!.user_prompt).toBe("check src/b.ts please");
    expect(req!.hints.explicit_paths).toEqual(["src/b.ts", "src/a.ts"]);
    expect(req!.hints.selections).toEqual([{ path: "src/a.ts", start_line: 3, end_line: 5, text: "let x = 1;" }]);
    expect(req!.hints.open_files).toEqual(["src/a.ts"]);
    expect(req!.approval_mode).toBe("APPROVAL_MODE_PLAN");
    expect(req!.model).toEqual({ provider: "", model_id: "", base_url: "", profile: "sonnet" });
    expect(req!.budget).toEqual({ max_tool_calls: 500, max_output_tokens: 8192, max_wall_seconds: 600 });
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

describe("unknown model profile", () => {
  const COMPOSITE = "profile:deepseek-deepseek-chat";
  const catalogWith = (names: string[]): DaemonModelCatalog => ({
    defaultProfile: names[0] ?? "",
    taskRouting: true,
    stageRouting: false,
    profiles: names.map((name) => ({
      name,
      provider: "openai_compatible",
      modelId: "deepseek-chat",
      supportsTools: true,
      supportsReasoning: false,
    })),
  });
  const compositeEntry = {
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [] as string[],
    userModels: [
      {
        id: "deepseek-deepseek-chat",
        presetId: "deepseek",
        modelId: "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
        enabled: true,
        label: "lucongming-ds",
      },
    ],
  };

  it("runs on auto routing instead of sending a profile the daemon cannot resolve", async () => {
    const repair = vi.fn(async () => undefined);
    const h = harness({
      model: compositeEntry,
      // config.toml only defines the bare default profile, so the composite name is unknown.
      listModelProfiles: async () => catalogWith(["deepseek"]),
      repairModelProfiles: repair,
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hi", "ask", COMPOSITE, { attachActiveFile: false, attachSelection: false });

    // Repair was attempted once, then the run was downgraded rather than sent with a bad name.
    expect(repair).toHaveBeenCalledTimes(1);
    expect(h.requests[0]?.model).toMatchObject({ profile: "auto" });
    const notice = h.posted.filter((m) => m.type === "notice").at(-1) as { level: string; message: string };
    expect(notice.level).toBe("error");
    expect(notice.message).toContain("deepseek-deepseek-chat");
  });

  it("keeps the selection when the daemon catalog defines it", async () => {
    const repair = vi.fn(async () => undefined);
    const h = harness({
      model: compositeEntry,
      listModelProfiles: async () => catalogWith(["deepseek", "deepseek-deepseek-chat"]),
      repairModelProfiles: repair,
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({ type: "ready" });
    await h.controller.send("hi", "ask", COMPOSITE, { attachActiveFile: false, attachSelection: false });

    expect(repair).not.toHaveBeenCalled();
    expect(h.requests[0]?.model).toMatchObject({ profile: "deepseek-deepseek-chat" });
  });
});

describe("usage ledger hook", () => {
  it("records RunMetrics with the run's model label, workspace and gateway fields", async () => {
    const h = sonnetHarness();
    h.controller.setWorkspace("/ws/a", "a");
    await h.controller.handle({ type: "ready" });
    await h.controller.handle({ type: "send", text: "hi", mode: "ask", modelId: "profile:sonnet", options: { attachActiveFile: false, attachSelection: false } });
    emit(h.streams[0]!, {
      event_seq: 4,
      timestamp_ms: 1700,
      payload: "metrics",
      metrics: { input_tokens: 120, output_tokens: 30, tool_calls: 2, wall_ms: 900, cost_usd_micros: "4200", cache_read_tokens: 20, cached: false, profile: "default", model_calls: 3 },
    } as unknown as RunEventProto);
    expect(h.usage).toEqual([
      { runId: "run-1", workspaceRoot: "/ws/a", model: "profile:sonnet", tsMs: 1700, inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, costUsdMicros: 4200, modelCalls: 3 },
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
    const root = tempWorkspace({ "src/a.ts": "// a\n" });
    h.controller.setWorkspace(root, "one");
    await h.controller.handle({ type: "openFile", path: "src/a.ts" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/a.ts" });
    await h.controller.handle({ type: "openFile", path: path.join(root, "src/a.ts"), line: 4, endLine: 8 });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/a.ts", line: 4, endLine: 8 });
  });

  it("only enables Markdown links that resolve to files in the active workspace", async () => {
    const root = tempWorkspace({ "src/a.ts": "// a\n" });
    const otherRoot = tempWorkspace({ ".claude/docs/workflow.md": "# workflow\n" });
    const h = harness({ workspaceRoot: root });
    h.controller.setWorkspace(root, "one");
    const absolutePath = path.join(root, "src/a.ts");
    const references = [
      "src/a.ts",
      absolutePath,
      path.join(root, "missing/a.ts"),
      ".claude/docs/workflow.md",
      path.join(otherRoot, ".claude/docs/workflow.md"),
      "src",
      "src/a.ts",
    ];
    const expected = [
      { reference: "src/a.ts", absolutePath },
      { reference: absolutePath, absolutePath },
    ];
    await expect(h.controller.checkMarkdownLinks(root, references, true)).resolves.toEqual(expected);
    await expect(h.controller.checkMarkdownLinks(root, references)).resolves.toEqual(expected);
    const alternateRoot = root.replace(/\\/g, "/") + "/";
    await expect(h.controller.checkMarkdownLinks(alternateRoot, ["src/a.ts"])).resolves.toEqual([
      { reference: "src/a.ts", absolutePath },
    ]);
    await expect(h.controller.checkMarkdownLinks(otherRoot, [".claude/docs/workflow.md"])).resolves.toEqual([]);
    expect(h.desktop).toEqual([]);
    expect(h.posted.filter((msg) => msg.type === "notice")).toEqual([]);
  });

  it("resolves a chip relative to the session directory the run wrote into", async () => {
    // bug4: the conclusion said `rev-1/decision-backlog.md` while the pipeline wrote it into
    // its own session directory; both sessions repeat that layout, so a suffix match is
    // ambiguous and the literal root path does not exist.
    const root = tempWorkspace({
      "output/sessions/SESSION-OLD/rev-1/decision-backlog.md": "old\n",
      "output/sessions/SESSION-NEW/rev-1/decision-backlog.md": "new\n",
    });
    const h = harness({ workspaceRoot: root });
    h.controller.setWorkspace(root, "one");
    await h.controller.send("run the pipeline", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 1,
      payload: "tool_started",
      tool_started: {
        call_id: "c1",
        tool_name: "builtin:run_terminal",
        arguments_json: JSON.stringify({ command: "pd run --out-dir output/sessions/SESSION-NEW" }),
        preview: "",
      },
    } as unknown as RunEventProto);
    await expect(h.controller.checkMarkdownLinks(root, ["rev-1/decision-backlog.md"], true)).resolves.toEqual([]);
    await expect(h.controller.checkMarkdownLinks(root, ["rev-1/decision-backlog.md"])).resolves.toEqual([{
      reference: "rev-1/decision-backlog.md",
      absolutePath: path.join(root, "output/sessions/SESSION-NEW/rev-1/decision-backlog.md"),
    }]);
    await h.controller.handle({ type: "openFile", path: "rev-1/decision-backlog.md" });
    expect(h.desktop.at(-1)).toEqual({
      type: "openFile",
      path: "output/sessions/SESSION-NEW/rev-1/decision-backlog.md",
    });
  });

  it("reports a chip that resolves nowhere instead of opening an empty document", async () => {
    const root = tempWorkspace({ "src/a.ts": "// a\n" });
    const h = harness({ workspaceRoot: root });
    h.controller.setWorkspace(root, "one");
    await h.controller.handle({ type: "openFile", path: "ghost/file.ts" });
    expect(h.desktop.at(-1)).toBeUndefined();
    expect(h.posted.at(-1)).toEqual({ type: "notice", level: "error", message: "找不到这个文件：ghost/file.ts" });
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

  it("uses tool unified preview when the write is already on disk", async () => {
    const preview = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const h = harness({
      readWorkspaceFile: async () => "new content\n",
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.handle({
      type: "openDiff",
      toolName: "builtin:write_file",
      argumentsJson: JSON.stringify({ path: "src/a.ts", content: "new content\n" }),
      preview,
      callId: "c1",
    });
    const ev = h.desktop.at(-1);
    expect(ev).toMatchObject({
      type: "openDiff",
      path: "src/a.ts",
      unifiedPreview: preview,
    });
  });

  /**
   * 「本次运行全部允许」之后，后续工具的待审批态不能再推给渲染层：审批事件与自动放行之间有一次
   * daemon 往返，界面会先把审批折叠框展开、决策一到又收回 —— 用户看到的「闪一下」。
   */
  it("hides the pending approval card for the calls this run auto-allows", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("搜一下", "ask", "", { attachActiveFile: false, attachSelection: false });
    const stream = h.streams[0]!;
    const events = () => h.posted.flatMap((m) =>
      m.type === "runEvent" ? [m.event] : m.type === "runEventBatch" ? m.events : [],
    );
    const approvalCards = () => events().filter((e) => e.kind === "approval");

    // 第一次必须照常弹卡片：用户就是在这张卡上点的「本次运行全部允许」。
    emit(stream, toolStarted(1, "c1"));
    emit(stream, approvalRequested(2, "c1"));
    await vi.waitFor(() => expect(approvalCards()).toHaveLength(1));

    await h.controller.handle({ type: "approve", runId: "run-1", callId: "c1", choice: "allowAll" });

    h.posted.length = 0;
    emit(stream, toolStarted(3, "c2"));
    emit(stream, approvalRequested(4, "c2"));
    await vi.waitFor(() => expect(h.approvals.some((a) => a.callId === "c2" && a.approved)).toBe(true));

    // 自动放行照旧（daemon 收到了允许），但界面只剩工具行，没有一闪而过的待审批卡片。
    expect(h.approvals).toContainEqual({ runId: "run-1", callId: "c2", approved: true, editedPlan: "" });
    expect(approvalCards()).toHaveLength(0);
    await vi.waitFor(() => expect(events().some((e) => e.kind === "toolStarted")).toBe(true));
    expect(approvalCards()).toHaveLength(0);
  });

  it("does not auto-open diff when replaying a finished run from history", async () => {
    const h = harness({
      listRuns: async () => [
        runSummary({ run_id: "run-1", user_prompt: "done", status: "RUN_STATUS_COMPLETED", created_at_ms: "1000" }),
      ],
    });
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.replay("run-1");
    const stream = h.streams.find((s) => s.runId === "run-1");
    if (!stream) throw new Error("expected stream for run-1");
    emit(stream, filesChangedSummary(7, "cp-1", ["src/a.ts"]));
    emit(stream, statusChanged(8, "RUN_STATUS_COMPLETED"));
    await new Promise((r) => setTimeout(r, 0));

    expect(h.desktop.filter((ev) => ev.type === "openDiff")).toHaveLength(0);
  });

  it("does not auto-open diff when a live run completes (user opens via file-change card)", async () => {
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

    expect(h.desktop.filter((ev) => ev.type === "openDiff")).toHaveLength(0);
  });

  it("opens a conclusion file link normally and diffs the same file from FilesChanged", async () => {
    const h = harness();
    const rel = "docs/链接 验收.md";
    const root = tempWorkspace({ [rel]: "current content\n" });
    h.controller.setWorkspace(root, "one");
    await h.controller.send("edit a", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", [rel]));
    await new Promise((r) => setTimeout(r, 0));

    await h.controller.handle({ type: "openFile", path: path.join(root, rel), openMode: "file" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: rel });
    expect(h.checkpointFileCalls).toEqual([]);

    await h.controller.handle({ type: "openFile", path: rel, openMode: "diff" });
    expect(h.checkpointFileCalls.some((c) => c.path === rel)).toBe(true);
    const ev = h.desktop.at(-1);
    expect(ev).toMatchObject({ type: "openDiff", path: rel, original: "before the run\n", modified: "current content\n" });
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

  it("opens a source location in an edited file and still honors an explicit diff request", async () => {
    const h = harness();
    h.controller.setWorkspace(tempWorkspace({ "src/a.ts": "current content\n" }), "one");
    await h.controller.send("edit a", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["src/a.ts"]));

    await h.controller.handle({ type: "openFile", path: "src/a.ts", line: 4, endLine: 8 });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/a.ts", line: 4, endLine: 8 });
    expect(h.checkpointFileCalls).toEqual([]);

    await h.controller.handle({ type: "openFile", path: "src/a.ts", line: 4, endLine: 8, openMode: "file" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "src/a.ts", line: 4, endLine: 8 });
    expect(h.checkpointFileCalls).toEqual([]);

    await h.controller.handle({ type: "openFile", path: "src/a.ts", line: 4, openMode: "diff" });
    expect(h.desktop.at(-1)).toMatchObject({ type: "openDiff", path: "src/a.ts" });
  });

  it("opens generated HTML as a document and still honors an explicit diff request", async () => {
    const h = harness();
    const path = "docs/guide.HTML";
    h.controller.setWorkspace(tempWorkspace({ [path]: "<h1>Guide</h1>\n" }), "one");
    await h.controller.send("update the guide", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", [path]));

    await h.controller.handle({ type: "openFile", path });
    expect(h.desktop.at(-1)).toMatchObject({ type: "openFile", path });
    expect(h.checkpointFileCalls).toEqual([]);

    await h.controller.handle({ type: "openFile", path, openMode: "diff" });
    expect(h.desktop.at(-1)).toMatchObject({ type: "openDiff", path });
  });

  it("opens the plain file when the checkpoint has no usable base", async () => {
    const h = harness({
      checkpointFile: async () => ({ exists_before: true, content: new Uint8Array(), truncated: false, too_large: true }),
    });
    h.controller.setWorkspace(tempWorkspace({ "big.bin": "binary\n" }), "one");
    await h.controller.send("edit big", "auto", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, filesChangedSummary(7, "cp-1", ["big.bin"]));

    await h.controller.handle({ type: "openFile", path: "big.bin" });
    expect(h.desktop.at(-1)).toEqual({ type: "openFile", path: "big.bin" });
  });

  it("does not query a checkpoint for a file no run touched", async () => {
    const h = harness();
    h.controller.setWorkspace(tempWorkspace({ "src/untouched.ts": "// t\n" }), "one");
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
    expect(h.posted.some((m) => String(m.type) === "sessionView")).toBe(false);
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

/**
 * 帧预算清空行的轮次 = 渲染端的「没读过的一轮」。用户点轮次导航条、或滚到紧邻的那一轮把它要回来
 * 时（`loadRun`），主机必须真的重新取一份 —— 它的投影里可能**还留着**这些行（预算只作用在发出去
 * 的帧上），据此提前返回就等于既不重放也不补帧，那一轮永远停在「会话加载中…」的占位上。
 */
describe("懒加载历史：帧预算清掉的轮次要能被要回来", () => {
  /** 建一个「老轮次 + 大轮次」都已结束的会话，再让一帧把老轮次从帧里挤掉。 */
  async function sessionWithBudgetDroppedTurn() {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");

    await h.controller.send("first", "ask", "", { attachActiveFile: false, attachSelection: false });
    const first = h.streams[0]!;
    emit(first, {
      event_seq: 1,
      timestamp_ms: 1,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "first answer", kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    emit(first, statusChanged(2, "RUN_STATUS_COMPLETED"));
    first.handlers.onEnd();

    await h.controller.send("second", "ask", "", { attachActiveFile: false, attachSelection: false });
    const second = h.streams.at(-1)!;
    // 一个 3 MB+ 的行：单轮自身就超过 IPC 帧字节预算（`IPC_SNAPSHOT_MAX_BYTES`）。
    emit(second, {
      event_seq: 1,
      timestamp_ms: 1,
      payload: "assistant_delta",
      assistant_delta: { text_delta: "x".repeat(3_200_000), kind: "ASSISTANT_DELTA_KIND_TEXT" },
    } as unknown as RunEventProto);
    emit(second, statusChanged(2, "RUN_STATUS_COMPLETED"));
    second.handlers.onEnd();

    // 一帧足够长的会话：预算从最新一轮往回留，挤掉的就是上面那条老轮次。
    timelineOf(h.controller).postFocused();
    return h;
  }

  it("预算把行清空的轮次仍在主机投影里，loadRun 必须重新取而不是静默返回", async () => {
    const h = await sessionWithBudgetDroppedTurn();

    const deferred = h.posted.filter(
      (m): m is Extract<HostToWebview, { type: "historyDeferred" }> => m.type === "historyDeferred",
    );
    // 前提 1：预算挤掉的轮次被登记为「延迟」，渲染端因此会去要它。
    expect(deferred.at(-1)?.runIds).toContain("run-1");
    // 前提 2：发出去的帧里，run-1 是「终态 + 无行」，所以它画的是骨架占位。
    const frames = h.posted.filter(
      (m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot",
    );
    const run1InFrame = frames.at(-1)?.conversation.runs.find((r) => r.runId === "run-1");
    expect(run1InFrame?.items).toHaveLength(0);
    expect(run1InFrame?.lastSeq).toBe(0);
    // 前提 3：主机自己的投影里这些行还在（预算只作用在发出去的帧上）。
    const held = (h.controller as unknown as { conversation: { runs: Array<{ runId: string; items: unknown[] }> } })
      .conversation.runs.find((r) => r.runId === "run-1");
    expect(held?.items.length).toBeGreaterThan(0);

    const before = h.streams.filter((s) => s.runId === "run-1").length;
    await h.controller.handle({ type: "loadRun", runId: "run-1" });

    expect(h.streams.filter((s) => s.runId === "run-1").length).toBeGreaterThan(before);
  });
});

/**
 * 两个渲染端看同一个会话（Agent 主窗口 + Laji Code 编辑器窗口）。
 *
 * 帧是广播的，但「哪些轮次我还没读过」是每个读者各自的账。早先按会话单存一份延迟队列，两个窗口
 * 共用同一条 —— 谁先 `splice` 谁拿走，另一个窗口的补历史请求打在一条已经空掉的队列上直接 return，
 * 屏幕上那一轮永久停在「会话加载中…」。这条用「每个读者各拿各的清单」把这个 bug 钉住。
 */
describe("懒加载历史：多个读者的延迟清单互不侵蚀", () => {
  function deferredTo(h: ReturnType<typeof harness>, reader: "primary" | `editor:${number}`): string[][] {
    const out: string[][] = [];
    for (const m of h.posted) {
      if (m.type !== "historyDeferred") continue;
      // 测试 harness 把定向投递也记在同一个表里；这里按调用顺序抓「最后一次下发的清单」即可，
      // 真正的读者归属由下面的 `postTo` 记录断言。
      out.push(m.runIds);
    }
    void reader;
    return out;
  }

  it("编辑器窗口自报会话后，两个读者各有一份延迟清单", async () => {
    let n = 0;
    const h = harness({
      createRun: async () => ({ run_id: `run-${++n}`, status: "RUN_STATUS_CREATED" as const }),
    });
    h.controller.setWorkspace("/w/one", "one");

    for (const text of ["first", "second", "third"]) {
      await h.controller.send(text, "ask", "", { attachActiveFile: false, attachSelection: false });
      const stream = h.streams.at(-1)!;
      emit(stream, {
        event_seq: 1,
        timestamp_ms: 1,
        payload: "assistant_delta",
        assistant_delta: { text_delta: `${text} answer`, kind: "ASSISTANT_DELTA_KIND_TEXT" },
      } as unknown as RunEventProto);
      emit(stream, statusChanged(2, "RUN_STATUS_COMPLETED"));
      stream.handlers.onEnd();
    }

    // 走真实的「点开侧栏会话」路径：只有它才会 `activate` 并登记延迟链（`send` 不走这条路）。
    await h.controller.openRunFromSidebar("run-1", "/w/one", "one");
    const root = (h.controller as unknown as { activeSessionRootRunId: string | null }).activeSessionRootRunId!;
    const editor = "editor:42" as const;
    await h.controller.handle({ type: "readerSession", sessionRootRunId: root }, editor);

    // 编辑器窗口补一批历史，主窗口的清单不该因此被清空。
    await h.controller.handle({ type: "loadOlderTurns" }, editor);
    const primaryChain = (h.controller as unknown as {
      deferredHeadRuns: Map<string, string[]>;
    }).deferredHeadRuns.get(`primary\u0000${root}`);

    // 主窗口一条都没请求过，它的清单必须原样还在 —— 这正是旧实现里被编辑器窗口抢空的那份。
    expect(primaryChain?.length ?? 0).toBeGreaterThan(0);
    expect(deferredTo(h, "primary").length).toBeGreaterThan(0);
  });

  it("合并视图里回答提问时，决议落回真正发起提问的 run", async () => {
    const h = harness();
    h.controller.setWorkspace("/w/one", "one");
    await h.controller.send("hello", "ask", "", { attachActiveFile: false, attachSelection: false });
    emit(h.streams[0]!, {
      event_seq: 1,
      timestamp_ms: 10,
      payload: "questions_proposed",
      questions_proposed: {
        call_id: "q1",
        prompt: "卡死的是哪个?",
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      },
    } as unknown as RunEventProto);

    // 续跑链合并视图（run-continue.ts `mergeContinueChainRun`）把整条链的 runId 重写成锚点 run，
    // 时间线那张卡点「继续」带来的就是锚点 runId。宿主必须按登记的真实归属投递，
    // 否则 daemon 报 no pending approval，决策被当旧卡丢弃 —— 用户看到的就是「点了没反应」。
    h.posted.length = 0;
    await h.controller.handle({
      type: "decideQuestions",
      runId: "run-anchor",
      callId: "q1",
      choice: "answer",
      answer: "A",
    });

    expect(h.approvals).toHaveLength(1);
    expect(h.approvals[0]?.runId).toBe("run-1");
    expect(h.notifications).toHaveLength(0);
    const decided = h.posted.find((m) => m.type === "questionsDecided");
    if (decided?.type !== "questionsDecided") throw new Error("expected questionsDecided");
    expect(decided.runId).toBe("run-1");
    expect(decided.decision).toBe("answered");
  });
});
