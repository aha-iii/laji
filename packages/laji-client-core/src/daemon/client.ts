// gRPC client for the engine over the endpoint discovered from the daemon's
// endpoint file: Unix domain socket, or loopback TCP with a per-start bearer token
// injected into every call by a client interceptor (see socket.ts).
//
// The .proto files are loaded at runtime from `dist/proto` (copied by
// esbuild.mjs from `Nerve-agent/proto`), so the extension follows the daemon
// contract at runtime. Request declarations use the same schema and field names
// (`keepCase: true`); see `shared/protocol.ts` and `shared/proto-generated.ts`.

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import * as path from "node:path";

import type {
  CancelToolResponseProto,
  CheckpointSummaryProto,
  CompleteRequestProto,
  CompleteResponseProto,
  CreateRunRequestProto,
  CreateRunResponseProto,
  ClearModelKeyResponseProto,
  DeleteSessionResponseProto,
  DescribeModelKeysResponseProto,
  ForkSessionResponseProto,
  GetCheckpointFileResponseProto,
  GetCompactionArchiveResponseProto,
  GetConfigResponseProto,
  GetUsageRequestProto,
  GetUsageResponseProto,
  IndexStatusResponseProto,
  ListMcpServersResponseProto,
  ListMemoryResponseProto,
  WriteMemoryResponseProto,
  RevokeMemoryResponseProto,
  SupersedeMemoryResponseProto,
  ListDeferredMemoriesResponseProto,
  ResolveDeferredMemoryResponseProto,
  GetSecurityCatalogResponseProto,
  SetSecurityRelaxResponseProto,
  LogoutMcpServerResponseProto,
  ListToolsResponseProto,
  PingResponseProto,
  RebuildIndexResponseProto,
  ReloadLocalConfigResponseProto,
  ReloadMcpServerResponseProto,
  RemoveRunResponseProto,
  RestoreCheckpointResponseProto,
  RunEventProto,
  RunStatusProto,
  RunSummaryProto,
  ListModelProfilesResponseProto,
  ListPluginsResponseProto,
  SetModelKeyResponseProto,
  StartRunResponseProto,
  ToolCancelModeProto,
  UpdateQueuedRunResponseProto,
  UpdateConfigResponseProto,
  SetRunPolicyRequestProto,
  SetRunPolicyResponseProto,
  ApprovalModeProto,
  SandboxPolicyProto,
  MemoryPolicyProto,
  RunToolPicksProto,
} from "../shared/protocol";
import type { AgentDaemonRequests, AgentSessionRequests } from "../shared/proto-generated";
import type { DaemonModelCatalog, DaemonPluginInfo } from "../shared/protocol";
import { endpointDisplay, endpointInterceptors, endpointTarget } from "./socket";
import type { DaemonEndpoint } from "./socket";

const PROTO_FILES = ["laji/agent/v1/daemon.proto", "laji/agent/v1/session.proto", "laji/agent/v1/event.proto"];

const LOAD_OPTIONS: protoLoader.Options = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

/** Unary RPC deadline; StreamRun has none because a run can legitimately last minutes. */
const UNARY_DEADLINE_MS = 10_000;
// Ping gates every connect path, including the first one after a cold start: the
// in-process host has just been loaded (20 MB dylib) while the main thread is still
// busy (index build, `git status` on a large workspace), and gRPC only reports a
// picked subchannel after ~1.5s. A 2s budget turned that into "daemon not
// reachable", which then tore down a perfectly healthy in-process host.
const PING_DEADLINE_MS = 8_000;
/** RestoreCheckpoint rewrites every snapshotted file synchronously. */
const RESTORE_DEADLINE_MS = 60_000;
/** RebuildIndex walks and re-chunks the whole workspace; large repositories take tens of seconds. */
const REBUILD_INDEX_DEADLINE_MS = 10 * 60_000;
/** ReloadMcpServer performs the MCP handshake synchronously; the daemon caps it at 120 s. */
const RELOAD_MCP_DEADLINE_MS = 130_000;
/** ReloadLocalConfig may connect several MCP servers; allow multiple startup handshakes. */
const RELOAD_LOCAL_CONFIG_DEADLINE_MS = 180_000;

type UnaryCallback<R> = (err: grpc.ServiceError | null, res: R) => void;

interface DaemonService extends grpc.Client {
  Ping(req: AgentDaemonRequests["Ping"], opts: grpc.CallOptions, cb: UnaryCallback<PingResponseProto>): grpc.ClientUnaryCall;
  GetVersion(req: AgentDaemonRequests["GetVersion"], opts: grpc.CallOptions, cb: UnaryCallback<{ version: string; git_sha: string }>): grpc.ClientUnaryCall;
  ListTools(req: AgentDaemonRequests["ListTools"], opts: grpc.CallOptions, cb: UnaryCallback<ListToolsResponseProto>): grpc.ClientUnaryCall;
  Shutdown(req: AgentDaemonRequests["Shutdown"], opts: grpc.CallOptions, cb: UnaryCallback<{ active_runs: number }>): grpc.ClientUnaryCall;
  /** Present in daemon.proto since the context engine landed; older daemons answer UNIMPLEMENTED. */
  IndexStatus?(req: AgentDaemonRequests["IndexStatus"], opts: grpc.CallOptions, cb: UnaryCallback<IndexStatusResponseProto>): grpc.ClientUnaryCall;
  RebuildIndex?(req: AgentDaemonRequests["RebuildIndex"], opts: grpc.CallOptions, cb: UnaryCallback<RebuildIndexResponseProto>): grpc.ClientUnaryCall;
  /** Present since MCP v2; older daemons answer UNIMPLEMENTED (callers fall back to `ListTools.mcp_servers`). */
  ListMcpServers?(req: AgentDaemonRequests["ListMcpServers"], opts: grpc.CallOptions, cb: UnaryCallback<ListMcpServersResponseProto>): grpc.ClientUnaryCall;
  LogoutMcpServer?(req: AgentDaemonRequests["LogoutMcpServer"], opts: grpc.CallOptions, cb: UnaryCallback<LogoutMcpServerResponseProto>): grpc.ClientUnaryCall;
  GetConfig?(req: AgentDaemonRequests["GetConfig"], opts: grpc.CallOptions, cb: UnaryCallback<GetConfigResponseProto>): grpc.ClientUnaryCall;
  UpdateConfig?(req: AgentDaemonRequests["UpdateConfig"], opts: grpc.CallOptions, cb: UnaryCallback<UpdateConfigResponseProto>): grpc.ClientUnaryCall;
  ReloadMcpServer?(req: AgentDaemonRequests["ReloadMcpServer"], opts: grpc.CallOptions, cb: UnaryCallback<ReloadMcpServerResponseProto>): grpc.ClientUnaryCall;
  /** Present since config hot-reload; older daemons answer UNIMPLEMENTED. */
  ReloadLocalConfig?(req: AgentDaemonRequests["ReloadLocalConfig"], opts: grpc.CallOptions, cb: UnaryCallback<ReloadLocalConfigResponseProto>): grpc.ClientUnaryCall;
  /** Present since model gateway task routing (G-03); older daemons answer UNIMPLEMENTED. */
  ListModelProfiles?(req: AgentDaemonRequests["ListModelProfiles"], opts: grpc.CallOptions, cb: UnaryCallback<ListModelProfilesResponseProto>): grpc.ClientUnaryCall;
  /** Present since Laji plugin platform v1; older daemons answer UNIMPLEMENTED. */
  ListPlugins?(req: AgentDaemonRequests["ListPlugins"], opts: grpc.CallOptions, cb: UnaryCallback<ListPluginsResponseProto>): grpc.ClientUnaryCall;
  /** Present since Settings → 记忆; older daemons answer UNIMPLEMENTED (UI falls back to read-only file view). */
  ListMemory?(req: AgentDaemonRequests["ListMemory"], opts: grpc.CallOptions, cb: UnaryCallback<ListMemoryResponseProto>): grpc.ClientUnaryCall;
  WriteMemory?(req: AgentDaemonRequests["WriteMemory"], opts: grpc.CallOptions, cb: UnaryCallback<WriteMemoryResponseProto>): grpc.ClientUnaryCall;
  RevokeMemory?(req: AgentDaemonRequests["RevokeMemory"], opts: grpc.CallOptions, cb: UnaryCallback<RevokeMemoryResponseProto>): grpc.ClientUnaryCall;
  SupersedeMemory?(req: AgentDaemonRequests["SupersedeMemory"], opts: grpc.CallOptions, cb: UnaryCallback<SupersedeMemoryResponseProto>): grpc.ClientUnaryCall;
  /** Belief-defer queue (Settings → 记忆「待裁决」); older daemons answer UNIMPLEMENTED → null. */
  ListDeferredMemories?(req: AgentDaemonRequests["ListDeferredMemories"], opts: grpc.CallOptions, cb: UnaryCallback<ListDeferredMemoriesResponseProto>): grpc.ClientUnaryCall;
  ResolveDeferredMemory?(
    req: AgentDaemonRequests["ResolveDeferredMemory"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<ResolveDeferredMemoryResponseProto>,
  ): grpc.ClientUnaryCall;
  /** Present since the security gate module; older daemons answer UNIMPLEMENTED (UI hides the lists). */
  GetSecurityCatalog?(req: AgentDaemonRequests["GetSecurityCatalog"], opts: grpc.CallOptions, cb: UnaryCallback<GetSecurityCatalogResponseProto>): grpc.ClientUnaryCall;
  SetSecurityRelax?(req: AgentDaemonRequests["SetSecurityRelax"], opts: grpc.CallOptions, cb: UnaryCallback<SetSecurityRelaxResponseProto>): grpc.ClientUnaryCall;
  /** Present since Settings → 模型密钥（daemon 内存持有）; older daemons answer UNIMPLEMENTED. */
  SetModelKey?(
    req: AgentDaemonRequests["SetModelKey"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<SetModelKeyResponseProto>,
  ): grpc.ClientUnaryCall;
  ClearModelKey?(req: AgentDaemonRequests["ClearModelKey"], opts: grpc.CallOptions, cb: UnaryCallback<ClearModelKeyResponseProto>): grpc.ClientUnaryCall;
  DescribeModelKeys?(req: AgentDaemonRequests["DescribeModelKeys"], opts: grpc.CallOptions, cb: UnaryCallback<DescribeModelKeysResponseProto>): grpc.ClientUnaryCall;
}

interface SessionService extends grpc.Client {
  SuggestSessionTitle?(req: AgentSessionRequests["SuggestSessionTitle"], opts: grpc.CallOptions, cb: UnaryCallback<{ title: string }>): grpc.ClientUnaryCall;
  Complete?(req: AgentSessionRequests["Complete"], opts: grpc.CallOptions, cb: UnaryCallback<CompleteResponseProto>): grpc.ClientUnaryCall;
  CreateRun(req: AgentSessionRequests["CreateRun"], opts: grpc.CallOptions, cb: UnaryCallback<CreateRunResponseProto>): grpc.ClientUnaryCall;
  StreamRun(req: AgentSessionRequests["StreamRun"], opts?: grpc.CallOptions): grpc.ClientReadableStream<RunEventProto>;
  CancelRun(req: AgentSessionRequests["CancelRun"], opts: grpc.CallOptions, cb: UnaryCallback<{ status: RunStatusProto }>): grpc.ClientUnaryCall;
  CancelTool(req: AgentSessionRequests["CancelTool"], opts: grpc.CallOptions, cb: UnaryCallback<CancelToolResponseProto>): grpc.ClientUnaryCall;
  GetRun(req: AgentSessionRequests["GetRun"], opts: grpc.CallOptions, cb: UnaryCallback<{ run: RunSummaryProto | null }>): grpc.ClientUnaryCall;
  ListRuns(req: AgentSessionRequests["ListRuns"], opts: grpc.CallOptions, cb: UnaryCallback<{ runs: RunSummaryProto[] }>): grpc.ClientUnaryCall;
  ApproveTool(
    req: AgentSessionRequests["ApproveTool"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<{ status: RunStatusProto }>,
  ): grpc.ClientUnaryCall;
  /** Present in session.proto since the edit pipeline landed; older daemons answer UNIMPLEMENTED. */
  RestoreCheckpoint?(req: AgentSessionRequests["RestoreCheckpoint"], opts: grpc.CallOptions, cb: UnaryCallback<RestoreCheckpointResponseProto>): grpc.ClientUnaryCall;
  ListCheckpoints?(req: AgentSessionRequests["ListCheckpoints"], opts: grpc.CallOptions, cb: UnaryCallback<{ checkpoints: CheckpointSummaryProto[] }>): grpc.ClientUnaryCall;
  /** Present in session.proto since the desktop client needed a diff base; older daemons answer UNIMPLEMENTED. */
  GetCheckpointFile?(
    req: AgentSessionRequests["GetCheckpointFile"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<GetCheckpointFileResponseProto>,
  ): grpc.ClientUnaryCall;
  /** Present since the model gateway landed (usage table); older daemons answer UNIMPLEMENTED. */
  GetUsage?(req: AgentSessionRequests["GetUsage"], opts: grpc.CallOptions, cb: UnaryCallback<GetUsageResponseProto>): grpc.ClientUnaryCall;
  /** Present since Context Plane V2; older daemons answer UNIMPLEMENTED. */
  GetCompactionArchive?(
    req: AgentSessionRequests["GetCompactionArchive"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<GetCompactionArchiveResponseProto>,
  ): grpc.ClientUnaryCall;
  /** Present since sidebar session delete; older daemons answer UNIMPLEMENTED. */
  DeleteSession?(
    req: AgentSessionRequests["DeleteSession"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<DeleteSessionResponseProto>,
  ): grpc.ClientUnaryCall;
  /** 分叉会话（复制整条会话）；旧 daemon 回答 UNIMPLEMENTED。 */
  ForkSession?(
    req: AgentSessionRequests["ForkSession"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<ForkSessionResponseProto>,
  ): grpc.ClientUnaryCall;
  /** Present since the daemon-side run queue (start_held); older daemons answer UNIMPLEMENTED. */
  StartRun?(
    req: AgentSessionRequests["StartRun"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<StartRunResponseProto>,
  ): grpc.ClientUnaryCall;
  RemoveRun?(
    req: AgentSessionRequests["RemoveRun"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<RemoveRunResponseProto>,
  ): grpc.ClientUnaryCall;
  /** Edit a queued run's prompt before it starts; older daemons answer UNIMPLEMENTED. */
  UpdateQueuedRun?(
    req: AgentSessionRequests["UpdateQueuedRun"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<UpdateQueuedRunResponseProto>,
  ): grpc.ClientUnaryCall;
  /** 运行中热切换审批模式 / 沙箱；旧 daemon 回答 UNIMPLEMENTED。 */
  SetRunPolicy?(
    req: AgentSessionRequests["SetRunPolicy"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<SetRunPolicyResponseProto>,
  ): grpc.ClientUnaryCall;
  /** 计划交付即结束：Build / 拒绝时由客户端回报计划文件的终态；旧 daemon 回答 UNIMPLEMENTED。 */
  RecordPlanDecision?(
    req: AgentSessionRequests["RecordPlanDecision"],
    opts: grpc.CallOptions,
    cb: UnaryCallback<{ updated: boolean; status: string }>,
  ): grpc.ClientUnaryCall;
}

/** Same outcome as a daemon that does not implement the RPC: callers show "not supported". */
function unimplemented(name: string): Promise<never> {
  return Promise.reject(Object.assign(new Error(`${name} not in bundled proto`), { code: grpc.status.UNIMPLEMENTED }));
}

type ServiceCtor<T> = new (address: string, creds: grpc.ChannelCredentials, options?: grpc.ClientOptions) => T;

let cachedPackage: { daemon: ServiceCtor<DaemonService>; session: ServiceCtor<SessionService> } | null = null;

function loadPackage(protoRoot: string) {
  if (cachedPackage) return cachedPackage;
  const definition = protoLoader.loadSync(PROTO_FILES, { ...LOAD_OPTIONS, includeDirs: [protoRoot] });
  const loaded = grpc.loadPackageDefinition(definition) as unknown as {
    laji: { agent: { v1: { AgentDaemon: ServiceCtor<DaemonService>; AgentSession: ServiceCtor<SessionService> } } };
  };
  const v1 = loaded.laji?.agent?.v1;
  if (!v1?.AgentDaemon || !v1.AgentSession) {
    throw new Error(`proto package laji.agent.v1 not found under ${protoRoot}`);
  }
  cachedPackage = { daemon: v1.AgentDaemon, session: v1.AgentSession };
  return cachedPackage;
}

export interface RunStream {
  /** Stops the server stream; no further callbacks fire after this. */
  cancel(): void;
}

export type ChannelState = "idle" | "connecting" | "ready" | "transient_failure" | "shutdown";

function channelStateName(s: grpc.connectivityState): ChannelState {
  switch (s) {
    case grpc.connectivityState.IDLE:
      return "idle";
    case grpc.connectivityState.CONNECTING:
      return "connecting";
    case grpc.connectivityState.READY:
      return "ready";
    case grpc.connectivityState.TRANSIENT_FAILURE:
      return "transient_failure";
    case grpc.connectivityState.SHUTDOWN:
      return "shutdown";
  }
}

export interface RunStreamHandlers {
  onEvent(event: RunEventProto): void;
  onEnd(): void;
  onError(err: unknown): void;
}

function deadline(ms: number): grpc.CallOptions {
  return { deadline: new Date(Date.now() + ms) };
}

function unary<R>(call: (cb: UnaryCallback<R>) => void): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    call((err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

export class DaemonClient {
  private readonly daemon: DaemonService;
  private readonly session: SessionService;
  /** Endpoint address without credentials, for logs and the status bar. */
  public readonly display: string;

  constructor(
    public readonly endpoint: DaemonEndpoint,
    protoRoot: string,
  ) {
    const pkg = loadPackage(protoRoot);
    const target = endpointTarget(endpoint);
    this.display = endpointDisplay(endpoint);
    // Loopback TCP without TLS: the token in metadata is the access control, the
    // channel itself stays insecure (grpc-js rejects call credentials on insecure
    // channels, hence an interceptor instead of composed credentials).
    const creds = grpc.credentials.createInsecure();
    // Reconnect quickly after the daemon restarts; default backoff would make the status bar lag.
    const GRPC_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
    const options: grpc.ClientOptions = {
      "grpc.initial_reconnect_backoff_ms": 200,
      "grpc.max_reconnect_backoff_ms": 2_000,
      "grpc.max_receive_message_length": GRPC_MAX_MESSAGE_BYTES,
      interceptors: endpointInterceptors(endpoint),
    };
    this.daemon = new pkg.daemon(target, creds, options);
    this.session = new pkg.session(target, creds, options);
  }

  static protoRootFor(extensionPath: string): string {
    return path.join(extensionPath, "dist", "proto");
  }

  close(): void {
    this.daemon.close();
    this.session.close();
  }

  /**
   * Report connectivity transitions of the session channel (the one carrying
   * StreamRun) until the returned function is called. The callback receives the
   * new state; the watch ends silently when the channel is closed.
   */
  watchConnectivity(onChange: (state: ChannelState) => void): () => void {
    const channel = this.session.getChannel();
    let stopped = false;
    const arm = (current: grpc.connectivityState) => {
      if (stopped) return;
      channel.watchConnectivityState(current, Infinity, (err) => {
        if (stopped || err) return;
        let next: grpc.connectivityState;
        try {
          next = channel.getConnectivityState(false);
        } catch {
          // getConnectivityState throws once the channel is closed.
          return;
        }
        onChange(channelStateName(next));
        arm(next);
      });
    };
    try {
      arm(channel.getConnectivityState(false));
    } catch {
      // Closed channel: nothing to watch.
    }
    return () => {
      stopped = true;
    };
  }

  ping(): Promise<PingResponseProto> {
    return unary((cb) => this.daemon.Ping({}, deadline(PING_DEADLINE_MS), cb));
  }

  getVersion(): Promise<{ version: string; git_sha: string }> {
    return unary((cb) => this.daemon.GetVersion({}, deadline(UNARY_DEADLINE_MS), cb));
  }

  listTools(): Promise<ListToolsResponseProto> {
    return unary((cb) => this.daemon.ListTools({}, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Model profiles and routing flags from `[model]`; UNIMPLEMENTED on older daemons. */
  listModelProfiles(): Promise<DaemonModelCatalog | null> {
    const rpc = this.daemon.ListModelProfiles;
    if (typeof rpc !== "function") return Promise.resolve(null);
    return unary<ListModelProfilesResponseProto>((cb) => rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb))
      .then((r) => ({
        defaultProfile: r.default_profile ?? "",
        taskRouting: Boolean(r.task_routing),
        stageRouting: Boolean(r.stage_routing),
        profiles: (r.profiles ?? []).map((p) => ({
          name: p.name,
          provider: p.provider,
          modelId: p.model_id,
          supportsTools: Boolean(p.supports_tools),
          supportsReasoning: Boolean(p.supports_reasoning),
        })),
      }))
      .catch(() => null);
  }

  /** Installed plugin bundles from Desktop Workshop; UNIMPLEMENTED on older daemons. */
  listPlugins(): Promise<{ registryPath: string; plugins: DaemonPluginInfo[] } | null> {
    const rpc = this.daemon.ListPlugins;
    if (typeof rpc !== "function") return Promise.resolve(null);
    return unary<ListPluginsResponseProto>((cb) => rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb))
      .then((r) => ({
        registryPath: r.registry_path ?? "",
        plugins: (r.plugins ?? []).map((p) => ({
          id: p.id,
          version: p.version,
          path: p.path,
          enabled: Boolean(p.enabled),
          skillCount: p.skill_count ?? 0,
          mcpCount: p.mcp_count ?? 0,
          ruleCount: p.rule_count ?? 0,
          workbenchCount: p.workbench_count ?? 0,
          contextLayerCount: p.context_layer_count ?? 0,
          expertCount: p.expert_count ?? 0,
        })),
      }))
      .catch(() => null);
  }

  /**
   * Structured memory entries for one workspace (Settings → 记忆).
   *
   * This hits the store, NOT `.laji/memory.md`: that file is the store's one-way export view and
   * is rewritten on every run start / `remember` / session digest. Returns null on an older daemon
   * so the caller can fall back to the read-only markdown view.
   */
  async listMemory(workspace: string): Promise<ListMemoryResponseProto | null> {
    const rpc = this.daemon.ListMemory;
    if (typeof rpc !== "function") return null;
    try {
      return await unary<ListMemoryResponseProto>((cb) =>
        rpc.call(this.daemon, { workspace }, deadline(UNARY_DEADLINE_MS), cb),
      );
    } catch {
      return null;
    }
  }

  /** Add one entry (source = user_confirmed). Rejects with the daemon's status on invalid content. */
  writeMemory(workspace: string, content: string): Promise<WriteMemoryResponseProto> {
    const rpc = this.daemon.WriteMemory;
    if (typeof rpc !== "function") return unimplemented("WriteMemory");
    return unary((cb) => rpc.call(this.daemon, { workspace, content }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Soft-delete one entry and re-export `.laji/memory.md`. Unknown id → NOT_FOUND. */
  revokeMemory(workspace: string, id: string): Promise<RevokeMemoryResponseProto> {
    const rpc = this.daemon.RevokeMemory;
    if (typeof rpc !== "function") return unimplemented("RevokeMemory");
    return unary((cb) => rpc.call(this.daemon, { workspace, id }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Replace an entry: the new one `supersedes` the old id, the old one is revoked. */
  supersedeMemory(workspace: string, id: string, content: string): Promise<SupersedeMemoryResponseProto> {
    const rpc = this.daemon.SupersedeMemory;
    if (typeof rpc !== "function") return unimplemented("SupersedeMemory");
    return unary((cb) => rpc.call(this.daemon, { workspace, id, content }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /**
   * Belief-defer candidates the arbiter could not settle. Returns null on an older daemon so the
   * settings page degrades to “nothing pending” instead of an error.
   */
  async listDeferredMemories(workspace: string): Promise<ListDeferredMemoriesResponseProto | null> {
    const rpc = this.daemon.ListDeferredMemories;
    if (typeof rpc !== "function") return null;
    try {
      return await unary<ListDeferredMemoriesResponseProto>((cb) =>
        rpc.call(this.daemon, { workspace }, deadline(UNARY_DEADLINE_MS), cb),
      );
    } catch {
      return null;
    }
  }

  /**
   * Settle one candidate: `accept = true` writes it (replacing the conflicting entry), false keeps
   * what is there. Idempotent — an unknown or already-settled id comes back `ok: false`.
   */
  resolveDeferredMemory(
    workspace: string,
    id: string,
    accept: boolean,
  ): Promise<ResolveDeferredMemoryResponseProto> {
    const rpc = this.daemon.ResolveDeferredMemory;
    if (typeof rpc !== "function") return unimplemented("ResolveDeferredMemory");
    return unary((cb) => rpc.call(this.daemon, { workspace, id, accept }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /**
   * Effective protected-path groups + factory hard-deny catalogue, straight from the daemon.
   * Returns `null` on an older daemon so the settings page degrades to a plain hint.
   */
  async getSecurityCatalog(): Promise<GetSecurityCatalogResponseProto | null> {
    const rpc = this.daemon.GetSecurityCatalog;
    if (typeof rpc !== "function") return null;
    try {
      return await unary<GetSecurityCatalogResponseProto>((cb) =>
        rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb),
      );
    } catch {
      return null;
    }
  }

  /**
   * 临时放开安全确认：`minutes = 0` 立即收回。
   *
   * 旧 daemon 没有这个 RPC 时抛错——设置页要把失败如实告诉用户，不能假装已放开。
   */
  setSecurityRelax(minutes: number): Promise<SetSecurityRelaxResponseProto> {
    const rpc = this.daemon.SetSecurityRelax;
    if (typeof rpc !== "function") return Promise.reject(new Error("SetSecurityRelax unavailable"));
    return unary<SetSecurityRelaxResponseProto>((cb) =>
      rpc.call(this.daemon, { minutes }, deadline(UNARY_DEADLINE_MS), cb),
    );
  }

  shutdown(): Promise<{ active_runs: number }> {
    return unary((cb) => this.daemon.Shutdown({}, deadline(UNARY_DEADLINE_MS), cb));
  }

  createRun(req: CreateRunRequestProto): Promise<CreateRunResponseProto> {
    return unary((cb) => this.session.CreateRun(req, deadline(UNARY_DEADLINE_MS), cb));
  }

  cancelRun(runId: string): Promise<RunStatusProto> {
    return unary<{ status: RunStatusProto }>((cb) => this.session.CancelRun({ run_id: runId }, deadline(UNARY_DEADLINE_MS), cb)).then(
      (r) => r.status,
    );
  }

  /** Interrupt one tool call (stop the command, or detach it) without cancelling the run. */
  cancelTool(runId: string, callId: string, mode: ToolCancelModeProto): Promise<boolean> {
    return unary<CancelToolResponseProto>((cb) =>
      this.session.CancelTool({ run_id: runId, call_id: callId, mode }, deadline(UNARY_DEADLINE_MS), cb),
    ).then((r) => r.accepted);
  }

  getRun(runId: string): Promise<RunSummaryProto | null> {
    return unary<{ run: RunSummaryProto | null }>((cb) => this.session.GetRun({ run_id: runId }, deadline(UNARY_DEADLINE_MS), cb)).then(
      (r) => r.run,
    );
  }

  /**
   * `includeSubagents` lists runs created by `builtin:spawn_subagent` too (proto field 2; older daemons ignore it).
   * `bySession` counts `limit` in sessions rather than runs (proto field 3; older daemons ignore it);
   * with `bySession` a `limit` of 0 means "no window" — every session of every workspace.
   */
  listRuns(
    limit: number,
    includeSubagents = false,
    bySession = false,
  ): Promise<RunSummaryProto[]> {
    return unary<{ runs: RunSummaryProto[] }>((cb) =>
      this.session.ListRuns(
        { limit, include_subagents: includeSubagents, by_session: bySession },
        deadline(UNARY_DEADLINE_MS),
        cb,
      ),
    ).then((r) => r.runs ?? []);
  }

  /** Permanently delete a sidebar session tree; UNIMPLEMENTED on older daemons. */
  deleteSession(workspaceRoot: string, sessionRootRunId: string): Promise<string[]> {
    const rpc = this.session.DeleteSession;
    if (typeof rpc !== "function") return unimplemented("DeleteSession");
    return unary<{ deleted_run_ids: string[] }>((cb) =>
      rpc.call(
        this.session,
        { workspace_root: workspaceRoot, session_root_run_id: sessionRootRunId },
        deadline(UNARY_DEADLINE_MS),
        cb,
      ),
    ).then((r) => r.deleted_run_ids ?? []);
  }

  /** Manually start a queued (start_held) run; NOT_FOUND when not queued, FAILED_PRECONDITION when no slot. UNIMPLEMENTED on older daemons. */
  startRun(runId: string): Promise<{ status?: string }> {
    const rpc = this.session.StartRun;
    if (typeof rpc !== "function") return unimplemented("StartRun");
    return unary<{ status?: string }>((cb) =>
      rpc.call(this.session, { run_id: runId }, deadline(UNARY_DEADLINE_MS), cb),
    );
  }

  /** 分叉会话：复制整条会话，返回新会话根 run id；旧 daemon 回答 UNIMPLEMENTED。 */
  forkSession(runId: string, workspaceRoot = ""): Promise<string> {
    const rpc = this.session.ForkSession;
    if (typeof rpc !== "function") return unimplemented("ForkSession");
    return unary<{ run_id?: string }>((cb) =>
      rpc.call(
        this.session,
        { run_id: runId, workspace_root: workspaceRoot },
        deadline(UNARY_DEADLINE_MS),
        cb,
      ),
    ).then((r) => r.run_id ?? "");
  }

  /** Remove a queued (start_held) run: dequeues and cancels it; NOT_FOUND when not queued. UNIMPLEMENTED on older daemons. */
  removeRun(runId: string): Promise<{ status?: string }> {
    const rpc = this.session.RemoveRun;
    if (typeof rpc !== "function") return unimplemented("RemoveRun");
    return unary<{ status?: string }>((cb) =>
      rpc.call(this.session, { run_id: runId }, deadline(UNARY_DEADLINE_MS), cb),
    );
  }

  /**
   * Rewrite a queued (start_held) run's prompt in place; the run keeps its queue slot.
   * NOT_FOUND once it started (its prompt is already in context).
   */
  updateQueuedRun(runId: string, prompt: string): Promise<string> {
    const rpc = this.session.UpdateQueuedRun;
    if (typeof rpc !== "function") return unimplemented("UpdateQueuedRun");
    return unary<{ user_prompt?: string }>((cb) =>
      rpc.call(this.session, { run_id: runId, user_prompt: prompt }, deadline(UNARY_DEADLINE_MS), cb),
    ).then((r) => r.user_prompt ?? prompt);
  }

  /** `editedPlan` is only meaningful for the plan approval (`call_id` from PlanProposed); empty otherwise. */
  /** `editedArgumentsJson` is only meaningful for tool approvals (partial hunk accept, etc.). */
  approveTool(
    runId: string,
    callId: string,
    approved: boolean,
    editedPlan = "",
    editedArgumentsJson = "",
    questionAnswer = "",
    questionSkipped = false,
  ): Promise<RunStatusProto> {
    return unary<{ status: RunStatusProto }>((cb) =>
      this.session.ApproveTool(
        {
          run_id: runId,
          call_id: callId,
          approved,
          edited_plan: editedPlan,
          edited_arguments_json: editedArgumentsJson,
          question_answer: questionAnswer,
          question_skipped: questionSkipped,
        },
        deadline(UNARY_DEADLINE_MS),
        cb,
      ),
    ).then((r) => r.status);
  }

  recordPlanDecision(
    runId: string,
    planPath: string,
    approved: boolean,
  ): Promise<{ updated: boolean; status: string }> {
    const rpc = this.session.RecordPlanDecision;
    if (typeof rpc !== "function") return Promise.resolve({ updated: false, status: "" });
    return unary<{ updated: boolean; status: string }>((cb) =>
      rpc.call(this.session, { run_id: runId, plan_path: planPath, approved }, deadline(UNARY_DEADLINE_MS), cb),
    ).then((r) => ({ updated: r?.updated ?? false, status: r?.status ?? "" }));
  }

  /**
   * 运行中热切换本 Run 的审批模式 / 沙箱 / 记忆档位 / 工具选择（见 proto `SetRunPolicy`）。
   * `applied = false` = Run 已终态（切换未生效），不是错误；旧 daemon → UNIMPLEMENTED。
   */
  setRunPolicy(
    runId: string,
    approvalMode?: ApprovalModeProto,
    sandboxPolicy?: SandboxPolicyProto,
    memoryPolicy?: MemoryPolicyProto,
    toolPicks?: RunToolPicksProto,
  ): Promise<SetRunPolicyResponseProto> {
    const rpc = this.session.SetRunPolicy;
    if (typeof rpc !== "function") return unimplemented("SetRunPolicy");
    const req: SetRunPolicyRequestProto = { run_id: runId };
    if (approvalMode) req.approval_mode = approvalMode;
    if (sandboxPolicy) req.sandbox_policy = sandboxPolicy;
    if (memoryPolicy && memoryPolicy !== "MEMORY_POLICY_UNSPECIFIED") req.memory_policy = memoryPolicy;
    if (toolPicks) {
      // 显式开关：空选择也是合法目标态（清空全部 MCP / 技能 / 专家），不能靠字段缺省表达。
      req.set_tool_picks = true;
      req.tool_picks = toolPicks;
    }
    return unary((cb) => rpc.call(this.session, req, deadline(UNARY_DEADLINE_MS), cb));
  }

  suggestSessionTitle(sessionRootRunId: string, includeMedia = false, uiLocale = ""): Promise<string> {
    const rpc = this.session.SuggestSessionTitle;
    if (typeof rpc !== "function") return Promise.resolve("");
    return unary<{ title: string }>((cb) =>
      rpc.call(this.session, {
        session_root_run_id: sessionRootRunId, include_media: includeMedia, ui_locale: uiLocale,
      }, deadline(includeMedia ? 40_000 : 20_000), cb),
    ).then((r) => r.title ?? "");
  }

  complete(req: CompleteRequestProto): Promise<CompleteResponseProto> {
    const rpc = this.session.Complete;
    if (typeof rpc !== "function") {
      return Promise.resolve({ text: "" });
    }
    return unary((cb) => rpc.call(this.session, req, deadline(UNARY_DEADLINE_MS), cb));
  }

  restoreCheckpoint(checkpointId: string): Promise<RestoreCheckpointResponseProto> {
    const rpc = this.session.RestoreCheckpoint;
    if (typeof rpc !== "function") return unimplemented("RestoreCheckpoint");
    return unary((cb) => rpc.call(this.session, { checkpoint_id: checkpointId }, deadline(RESTORE_DEADLINE_MS), cb));
  }

  listCheckpoints(runId: string): Promise<CheckpointSummaryProto[]> {
    const rpc = this.session.ListCheckpoints;
    if (typeof rpc !== "function") return unimplemented("ListCheckpoints");
    return unary<{ checkpoints: CheckpointSummaryProto[] }>((cb) => rpc.call(this.session, { run_id: runId }, deadline(UNARY_DEADLINE_MS), cb)).then(
      (r) => r.checkpoints ?? [],
    );
  }

  /**
   * Snapshot of `path` taken before the run that owns `checkpointId` started; the
   * diff base for its `FilesChanged` entries. `maxBytes = 0` leaves the size to
   * the daemon (snapshots are capped at 4 MiB). NOT_FOUND when the checkpoint
   * never snapshotted that path.
   */
  getCheckpointFile(checkpointId: string, path: string, maxBytes = 0): Promise<GetCheckpointFileResponseProto> {
    const rpc = this.session.GetCheckpointFile;
    if (typeof rpc !== "function") return unimplemented("GetCheckpointFile");
    return unary((cb) => rpc.call(this.session, { checkpoint_id: checkpointId, path, max_bytes: maxBytes }, deadline(UNARY_DEADLINE_MS), cb));
  }

  indexStatus(workspaceRoot: string): Promise<IndexStatusResponseProto> {
    const rpc = this.daemon.IndexStatus;
    if (typeof rpc !== "function") return unimplemented("IndexStatus");
    return unary((cb) => rpc.call(this.daemon, { workspace_root: workspaceRoot }, deadline(UNARY_DEADLINE_MS), cb));
  }

  rebuildIndex(workspaceRoot: string): Promise<RebuildIndexResponseProto> {
    const rpc = this.daemon.RebuildIndex;
    if (typeof rpc !== "function") return unimplemented("RebuildIndex");
    return unary((cb) => rpc.call(this.daemon, { workspace_root: workspaceRoot }, deadline(REBUILD_INDEX_DEADLINE_MS), cb));
  }

  listMcpServers(): Promise<ListMcpServersResponseProto> {
    const rpc = this.daemon.ListMcpServers;
    if (typeof rpc !== "function") return unimplemented("ListMcpServers");
    return unary((cb) => rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Reconnect + rediscover one server; NOT_FOUND for a name that is not configured. */
  reloadMcpServer(name: string, opts?: { authorize?: boolean }): Promise<ReloadMcpServerResponseProto> {
    const rpc = this.daemon.ReloadMcpServer;
    if (typeof rpc !== "function") return unimplemented("ReloadMcpServer");
    return unary((cb) =>
      rpc.call(
        this.daemon,
        { name, authorize: opts?.authorize ?? false },
        deadline(RELOAD_MCP_DEADLINE_MS),
        cb,
      ),
    );
  }

  /** Clear OAuth tokens and mark server NEEDS_AUTH. */
  logoutMcpServer(name: string): Promise<LogoutMcpServerResponseProto> {
    const rpc = this.daemon.LogoutMcpServer;
    if (typeof rpc !== "function") return unimplemented("LogoutMcpServer");
    return unary((cb) => rpc.call(this.daemon, { name }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Re-read config.toml and hot-reload model profiles + MCP servers without restarting engine. */
  reloadLocalConfig(): Promise<ReloadLocalConfigResponseProto> {
    const rpc = this.daemon.ReloadLocalConfig;
    if (typeof rpc !== "function") return unimplemented("ReloadLocalConfig");
    return unary((cb) => rpc.call(this.daemon, {}, deadline(RELOAD_LOCAL_CONFIG_DEADLINE_MS), cb));
  }

  /**
   * 把客户端解密后的 key 推进 daemon 内存，下一个请求立即生效（不 reload、不重启 daemon）。
   *
   * `model` 空串 = 全局 key（`LAJI_API_KEY` 的回退位置）。旧 daemon → UNIMPLEMENTED，
   * 调用方据此降级成“只有本地客户端持有 key”。
   */
  setModelKey(model: string, apiKey: string): Promise<SetModelKeyResponseProto> {
    const rpc = this.daemon.SetModelKey;
    if (typeof rpc !== "function") return unimplemented("SetModelKey");
    return unary((cb) =>
      rpc.call(this.daemon, { model, api_key: apiKey }, deadline(UNARY_DEADLINE_MS), cb),
    );
  }

  /** 清除 daemon 内存里的 key（**不**碰 `config.toml` 与环境变量）。 */
  clearModelKey(model: string): Promise<ClearModelKeyResponseProto> {
    const rpc = this.daemon.ClearModelKey;
    if (typeof rpc !== "function") return unimplemented("ClearModelKey");
    return unary((cb) => rpc.call(this.daemon, { model }, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** 每个 profile 的 key 可用状态（内存表 + env 回退）；旧 daemon → null。 */
  describeModelKeys(): Promise<DescribeModelKeysResponseProto | null> {
    const rpc = this.daemon.DescribeModelKeys;
    if (typeof rpc !== "function") return Promise.resolve(null);
    return unary<DescribeModelKeysResponseProto>((cb) =>
      rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb),
    ).catch(() => null);
  }

  /**
   * 生效配置的只读面：白名单键 + 当前生效值（密钥类字段永不返回）。旧 daemon → UNIMPLEMENTED。
   *
   * 设置页用它是为了「UI 显示 = daemon 生效」：值直接来自 daemon 读的那份 `config.toml`。
   */
  getConfig(): Promise<GetConfigResponseProto> {
    const rpc = this.daemon.GetConfig;
    if (typeof rpc !== "function") return unimplemented("GetConfig");
    return unary((cb) => rpc.call(this.daemon, {}, deadline(UNARY_DEADLINE_MS), cb));
  }

  /**
   * 改白名单键：daemon 校验 → 保注释写 `config.toml` → 热重载 → 返回**重载后回读**的生效值。
   * 键不在白名单 / 值越界 → INVALID_ARGUMENT（不会部分写入）。旧 daemon → UNIMPLEMENTED。
   */
  updateConfig(values: Record<string, string>): Promise<UpdateConfigResponseProto> {
    const rpc = this.daemon.UpdateConfig;
    if (typeof rpc !== "function") return unimplemented("UpdateConfig");
    // 写文件 + 重载 MCP / 模型：给足与 `ReloadLocalConfig` 同级的预算。
    return unary((cb) =>
      rpc.call(this.daemon, { values }, deadline(RELOAD_LOCAL_CONFIG_DEADLINE_MS), cb),
    );
  }

  /** Model usage rows from the daemon's `usage` table; `workspaceRoot = ""` covers every workspace. */
  getUsage(req: GetUsageRequestProto): Promise<GetUsageResponseProto> {
    const rpc = this.session.GetUsage;
    if (typeof rpc !== "function") return unimplemented("GetUsage");
    return unary((cb) => rpc.call(this.session, req, deadline(UNARY_DEADLINE_MS), cb));
  }

  /** Compaction archive for uncompact / audit UI; NOT_FOUND when the id is unknown. */
  getCompactionArchive(compactionId: string): Promise<GetCompactionArchiveResponseProto> {
    const rpc = this.session.GetCompactionArchive;
    if (typeof rpc !== "function") return unimplemented("GetCompactionArchive");
    return unary((cb) =>
      rpc.call(this.session, { compaction_id: compactionId }, deadline(UNARY_DEADLINE_MS), cb),
    );
  }

  streamRun(runId: string, afterEventSeq: number, handlers: RunStreamHandlers): RunStream {
    const stream = this.session.StreamRun({ run_id: runId, after_event_seq: afterEventSeq });
    let finished = false;
    stream.on("data", (ev: RunEventProto) => {
      if (!finished) handlers.onEvent(ev);
    });
    stream.on("end", () => {
      if (finished) return;
      finished = true;
      handlers.onEnd();
    });
    stream.on("error", (err: unknown) => {
      if (finished) return;
      finished = true;
      // grpc-js reports a client-side cancel as CANCELLED; callers treat it as a normal end.
      if (typeof err === "object" && err !== null && (err as { code?: number }).code === grpc.status.CANCELLED) {
        handlers.onEnd();
        return;
      }
      handlers.onError(err);
    });
    return {
      cancel: () => {
        if (finished) return;
        finished = true;
        stream.cancel();
      },
    };
  }
}
