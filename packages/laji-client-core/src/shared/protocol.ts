// Wire-level types mirroring `proto/laji/agent/v1/*.proto` as produced by
// `@grpc/proto-loader` with `{ keepCase: true, enums: String, longs: String, oneofs: true }`.
//
// Only fields the extension reads or writes are listed. Enum values are the
// proto identifiers (e.g. "RUN_STATUS_EXECUTING"); 64-bit integers arrive as
// decimal strings. This file has no runtime dependencies so both the host and
// the shared reducer can import it.

export type RunStatusProto =
  | "RUN_STATUS_UNSPECIFIED"
  | "RUN_STATUS_CREATED"
  | "RUN_STATUS_EXECUTING"
  | "RUN_STATUS_AWAITING_APPROVAL"
  | "RUN_STATUS_COMPLETED"
  | "RUN_STATUS_FAILED"
  | "RUN_STATUS_CANCELLED";

export type ApprovalModeProto =
  | "APPROVAL_MODE_UNSPECIFIED"
  | "APPROVAL_MODE_ASK"
  | "APPROVAL_MODE_AUTO"
  | "APPROVAL_MODE_READ_ONLY"
  /** Read-only tools; the model proposes a `## Plan`, the daemon waits for ApproveTool and then runs a continuation. */
  | "APPROVAL_MODE_PLAN"
  /** Debug workflow: read + run_terminal auto; writes need approval. */
  | "APPROVAL_MODE_DEBUG";

/** Linter / IDE diagnostic for implicit context (L2). */
export interface DiagnosticProto {
  path: string;
  line: number;
  column: number;
  severity: string;
  message: string;
  source: string;
}

/** Integrated terminal snapshot from the IDE. */
export interface TerminalStateProto {
  name: string;
  cwd: string;
  last_command: string;
  last_exit_code: number;
}

/** `RunSummary.kind`; absent on daemons older than sub-agents (treated as ROOT). */
export type RunKindProto = "RUN_KIND_ROOT" | "RUN_KIND_SUBAGENT";

export type RunModeProto = "RUN_MODE_UNSPECIFIED" | "RUN_MODE_AGENT" | "RUN_MODE_INLINE" | "RUN_MODE_PLAN";

export type ToolKindProto = "TOOL_KIND_UNSPECIFIED" | "TOOL_KIND_READ_ONLY" | "TOOL_KIND_WRITE" | "TOOL_KIND_EXECUTE";

/** Vision attachment; path relative to workspace_root. Images use media, not explicit_paths @mentions. */
export interface MediaAttachmentProto {
  path: string;
  /** inline (default) | context */
  placement: string;
  /** Empty = daemon sniffs mime from path. */
  mime_type: string;
  /** user | paste | cli | tool | browser */
  source: string;
}

/** Editor selection passed structurally; the daemon injects it as L2 context under its own budget. */
export interface SelectionProto {
  /** Workspace-relative path with `/` separators. */
  path: string;
  /** 1-based, inclusive. */
  start_line: number;
  end_line: number;
  /** Selected text as shown in the editor (unsaved edits included); empty = daemon reads the range from disk. */
  text: string;
}

export interface ContextHintsProto {
  open_files: string[];
  explicit_paths: string[];
  selections: SelectionProto[];
  diagnostics: DiagnosticProto[];
  terminals: TerminalStateProto[];
  /** VS Code IDE bridge base URL for LSP tools; empty = index fallback only. */
  ide_bridge_url?: string;
  /** Client UI locale (BCP 47); empty = infer reply language from the user prompt only. */
  ui_locale?: string;
  /** Vision inline attachments (Media Plane); images must not also appear in explicit_paths. */
  media?: MediaAttachmentProto[];
}

export interface RunBudgetProto {
  max_tool_calls: number;
  max_output_tokens: number;
  max_wall_seconds: number;
}

export interface ModelSpecProto {
  provider: string;
  model_id: string;
  base_url: string;
  /** `auto` = task routing via `[model.routing.by_approval_mode]`; named profile otherwise. */
  profile?: string;
  /**
   * 请求级思考档位（Anthropic thinking token 预算，OpenAI 兼容侧按档映射 effort）。
   * 覆盖 `[model].reasoning_budget_tokens`；仅 `supports_reasoning` 的 profile 生效。
   * 省略 / 0 = 使用全局配置。
   */
  reasoning_budget_tokens?: number;
  /**
   * 请求级上下文窗口覆盖（token）。仅当小于 profile 实际窗口（或 profile 未知）时生效；
   * 驱动 compaction 压缩阈值。省略 / 0 = 使用 profile 配置。
   */
  max_context_tokens?: number;
}

/** Daemon-reported model catalog (`ListModelProfiles`). */
export interface DaemonModelCatalog {
  defaultProfile: string;
  taskRouting: boolean;
  stageRouting: boolean;
  profiles: Array<{
    name: string;
    provider: string;
    modelId: string;
    supportsTools: boolean;
    supportsReasoning: boolean;
  }>;
}

export interface ListModelProfilesResponseProto {
  default_profile: string;
  task_routing: boolean;
  stage_routing: boolean;
  profiles: Array<{
    name: string;
    provider: string;
    model_id: string;
    supports_tools: boolean;
    supports_reasoning: boolean;
  }>;
}

/** Daemon-reported installed plugins (`ListPlugins`). */
export interface DaemonPluginInfo {
  id: string;
  version: string;
  path: string;
  enabled: boolean;
  skillCount: number;
  mcpCount: number;
  ruleCount: number;
  workbenchCount: number;
  contextLayerCount: number;
  expertCount: number;
}

export interface ListPluginsResponseProto {
  registry_path: string;
  plugins: Array<{
    id: string;
    version: string;
    path: string;
    enabled: boolean;
    skill_count: number;
    mcp_count: number;
    rule_count: number;
    workbench_count: number;
    context_layer_count: number;
    expert_count: number;
  }>;
}

/** One structured memory entry (`ListMemory`); see `proto/laji/agent/v1/daemon.proto`. */
export interface MemoryEntryInfoProto {
  id: string;
  content: string;
  /** user_confirmed | user_said | tool_result | session_digest | inferred. */
  source: string;
  confidence: number;
  created_at_ms: string;
  /** Old entry id this one replaced (empty = new entry). */
  supersedes: string;
  revoked: boolean;
}

export interface ListMemoryResponseProto {
  workspace_id: string;
  /** `.laji/memory.md` — the one-way export view, for display only. */
  markdown_path: string;
  /** mens0_embedded | legacy. */
  backend: string;
  entries: MemoryEntryInfoProto[];
}

export interface WriteMemoryResponseProto {
  ok: boolean;
  /** appended | duplicate | rejected | conflict. */
  outcome: string;
  entry_id: string;
  reason: string;
}

export interface RevokeMemoryResponseProto {
  ok: boolean;
  reason: string;
}

export interface SupersedeMemoryResponseProto {
  ok: boolean;
  outcome: string;
  entry_id: string;
  reason: string;
}

/**
 * One pending belief-defer candidate (`ListDeferredMemories`).
 *
 * The arbiter could not decide whether the new content should strengthen or replace an existing
 * entry, so it parked the candidate instead of guessing. Every one of these is a question only a
 * human can answer: accept the candidate (replacing the conflicting entry) or keep what is there.
 */
export interface DeferredMemoryInfoProto {
  id: string;
  /** Single-line candidate content. */
  candidate_content: string;
  /** Existing entry this candidate is similar to (replaced on accept); empty = not located. */
  conflicts_with_id: string;
  /** That entry's current text, for the side-by-side decision; empty = it no longer exists. */
  conflicts_with_content: string;
  /** Arbiter's readable reason for deferring. */
  reason: string;
  created_at_ms: string;
}

export interface ListDeferredMemoriesResponseProto {
  workspace_id: string;
  defers: DeferredMemoryInfoProto[];
}

export interface ResolveDeferredMemoryResponseProto {
  /** false = id unknown or already resolved (idempotent, not an error). */
  ok: boolean;
  /** New entry id when the candidate was accepted; empty when the old entry was kept. */
  entry_id: string;
  reason: string;
}

/**
 * `GetSecurityCatalog`: the daemon's own read-only security lists, for the settings page.
 *
 * The client deliberately keeps no copy of these lists: the hard-deny catalogue is a compiled
 * constant in `laji-security`, and a stale client-side copy would tell the user a command is
 * allowed while the daemon still refuses it.
 */
export interface ProtectedPathGroupProto {
  /** system | credentials | autostart | agent_self | user_added. */
  id: string;
  label: string;
  entries: string[];
}

export interface GetSecurityCatalogResponseProto {
  protected_groups: ProtectedPathGroupProto[];
  hard_deny: string[];
}

export interface SetSecurityRelaxResponseProto {
  /** 设置完成后剩余的秒数；`0` 表示未处于放开状态。 */
  seconds_left: number;
}

/** 白名单键的当前生效值（`GetConfig` / `UpdateConfig` 共用）。 */
export interface ConfigEntryProto {
  /** 点分键，如 `runtime.approval_timeout_secs`。 */
  key: string;
  /** 当前生效值（统一字符串化）；bool → "true"/"false"。 */
  value: string;
  /** `u32` | `bool` | `string`，供设置页选控件。 */
  kind: string;
  /** 稳定单位码（`sec` 等）；空 = 无单位。 */
  unit: string;
  /** 允许范围（字符串化）；空 = 无约束。 */
  min: string;
  max: string;
  /** 只读键：读得到、写不了。 */
  readonly: boolean;
}

/** 生效配置的只读面；`entries` 顺序与 daemon 白名单一致。 */
export interface GetConfigResponseProto {
  /** `config.toml` 的绝对路径。 */
  config_path: string;
  entries: ConfigEntryProto[];
}

export interface UpdateConfigRequestProto {
  /** 点分键 → 字符串值；非白名单键 → INVALID_ARGUMENT。 */
  values: Record<string, string>;
}

/** 重载后**回读**的生效值（只含本次请求涉及的键）——界面据此刷新，不做乐观更新。 */
export interface UpdateConfigResponseProto {
  entries: ConfigEntryProto[];
  /** 非空 = 部分失败说明。 */
  error: string;
}

export interface CreateRunRequestProto {
  workspace_root: string;
  user_prompt: string;
  mode: RunModeProto;
  hints: ContextHintsProto;
  budget: RunBudgetProto;
  model: ModelSpecProto;
  parent_run_id: string;
  /** 非空 = 以该 Run 的对话历史作为上下文，但本 Run 仍是会话根（分叉）。 */
  fork_from_run_id?: string;
  approval_mode: ApprovalModeProto;
  /** Non-empty = only expose tools from these MCP server names; empty = agent picks from all connected MCP. */
  mcp_servers?: string[];
  /** 0=智能(intent 路由) · 1=Code · 2=Chat · 3=Creative(废弃) · 5=Companion */
  tool_surface?: number;
  /** `[[capabilities.presets]].name`; empty = daemon default. */
  preset?: string;
  /** Expert id; empty = registry active; `none` = disable persona for this run. */
  expert?: string;
  /** Non-empty = unattended desktop scheduled job; daemon omits interactive session tools. */
  schedule_job_id?: string;
  /** Run sandbox scope; omit = workspace-scoped (daemon default). */
  sandbox_policy?: SandboxPolicyProto;
  /** Composer 记忆档位; omit = 跟随设置页 / config.toml 默认。 */
  memory_policy?: MemoryPolicyProto;
  /** true = queue on daemon without starting (UI 排队语义); false = start when a concurrency slot is free. */
  start_held?: boolean;
  /**
   * true = 无名额时**不**入队、不落 Run 记录，返回 FAILED_PRECONDITION（客户端本地排队语义）；
   * false/未传 = 沿用旧行为（达到 max_concurrent_runs 自动入队）。`start_held` 为 true 时无效。
   */
  reject_when_no_slot?: boolean;
}

export type SandboxPolicyProto =
  | "SANDBOX_POLICY_UNSPECIFIED"
  | "SANDBOX_POLICY_WORKSPACE_SCOPED"
  | "SANDBOX_POLICY_READ_ONLY"
  | "SANDBOX_POLICY_UNRESTRICTED";

/**
 * Composer 记忆档位（proto `MemoryPolicy`）。`UNSPECIFIED` = 本次不改，
 * 用于 SetRunPolicy 的「缺省字段」语义。
 */
export type MemoryPolicyProto =
  | "MEMORY_POLICY_UNSPECIFIED"
  | "MEMORY_POLICY_INHERIT"
  | "MEMORY_POLICY_WRITE_ONLY"
  | "MEMORY_POLICY_OFF";

export interface CreateRunResponseProto {
  run_id: string;
  status: RunStatusProto;
}

export interface RunSummaryProto {
  run_id: string;
  workspace_root: string;
  mode: RunModeProto;
  status: RunStatusProto;
  created_at_ms: string;
  updated_at_ms: string;
  user_prompt: string;
  parent_run_id: string;
  /** Effective approval mode at creation; absent on daemons older than this field. */
  approval_mode?: ApprovalModeProto;
  /** Effective model at creation (`base_url` is never returned); absent on older daemons. */
  model?: ModelSpecProto | null;
  kind?: RunKindProto;
  schedule_job_id?: string;
  sandbox_policy?: SandboxPolicyProto;
  /** Non-empty = this run is a fork copy; value is the source run id it was copied from. */
  fork_from_run_id?: string;
}

export interface ListRunsRequestProto {
  limit: number;
  /** false = root runs only (default); true = include runs created by `builtin:spawn_subagent`. */
  include_subagents: boolean;
  /**
   * true = `limit` counts sessions (newest N session roots) and every turn of those
   * sessions is returned; false (default) = `limit` counts runs, the legacy window.
   */
  by_session: boolean;
}

export interface DeleteSessionRequestProto {
  workspace_root: string;
  session_root_run_id: string;
}

export interface DeleteSessionResponseProto {
  deleted_run_ids: string[];
}

export interface ForkSessionRequestProto {
  /** 会话内任意一轮的 run id；服务端据此定位整条会话。 */
  run_id: string;
  /** 复制出的会话落在哪个工作区；缺省 = 沿用源会话的工作区。 */
  workspace_root?: string;
}

export interface ForkSessionResponseProto {
  /** 新会话的根 run id。 */
  run_id: string;
}

export interface StartRunRequestProto {
  run_id: string;
}

export interface StartRunResponseProto {
  status: RunStatusProto;
}

export interface RemoveRunRequestProto {
  run_id: string;
}

export interface RemoveRunResponseProto {
  status: RunStatusProto;
}

export interface UpdateQueuedRunRequestProto {
  run_id: string;
  user_prompt: string;
}

export interface UpdateQueuedRunResponseProto {
  /** Prompt that took effect (trimmed); the run is still queued. */
  user_prompt: string;
}

/**
 * 运行中热切换本 Run 的策略。缺省字段 = 该项不变（与 CreateRun 的
 * `sandbox_policy: 0 = 工作区默认` 语义不同，daemon 侧已按此区分）。
 */
export interface SetRunPolicyRequestProto {
  run_id: string;
  approval_mode?: ApprovalModeProto;
  sandbox_policy?: SandboxPolicyProto;
  /** 缺省 = 记忆档位不变。 */
  memory_policy?: MemoryPolicyProto;
  /**
   * true 时 `tool_picks` 整体替换本 Run 的工具选择（含「全部清空」）；false / 缺省忽略。
   * proto3 的 repeated / string 无法区分「未传」与「空」，故用显式开关。
   */
  set_tool_picks?: boolean;
  tool_picks?: RunToolPicksProto;
}

/** 运行中热切换的工具选择（composer 勾选）。 */
export interface RunToolPicksProto {
  /** 非空 = 仅暴露所列 MCP server 的工具；空 = 全部已连接 MCP。 */
  mcp_servers?: string[];
  /** `""` = 跟随 experts-registry；`none` = 禁用 persona；其他 = expert id / `a,b`。 */
  expert?: string;
  /** composer 勾选的技能名（不带 `skill:` 前缀）；空 = 不限技能。 */
  skills?: string[];
}

export interface SetRunPolicyResponseProto {
  /** 实际生效（或当前）的审批模式；无人值守等规则可能降级。 */
  approval_mode?: ApprovalModeProto;
  sandbox_policy?: SandboxPolicyProto;
  /** false = Run 已终态或未注册，切换未生效（不是错误）。 */
  applied?: boolean;
  /** 实际生效的记忆档位。 */
  memory_policy?: MemoryPolicyProto;
}

export interface ApproveToolRequestProto {
  run_id: string;
  call_id: string;
  approved: boolean;
  /** Plan approval only (`call_id` from PlanProposed): the user's edited plan text; empty = approve as proposed. */
  edited_plan: string;
  /** Tool approval: edited arguments JSON (e.g. partial hunk accept). Empty = approve as proposed. */
  edited_arguments_json?: string;
  /** Questions card: selected answer text. */
  question_answer?: string;
  /** Questions card: user skipped without answering. */
  question_skipped?: boolean;
}

/** Disposition of a single tool call interrupted via `CancelTool`; the run itself keeps going. */
export type ToolCancelModeProto =
  | "TOOL_CANCEL_MODE_UNSPECIFIED"
  /** Terminate the command; the tool returns whatever it captured. */
  | "TOOL_CANCEL_MODE_KILL"
  /** Detach the command so it keeps running; the tool returns immediately. */
  | "TOOL_CANCEL_MODE_BACKGROUND";

export interface CancelToolRequestProto {
  run_id: string;
  /** `ToolCallStarted.call_id` of the call to interrupt. */
  call_id: string;
  mode: ToolCancelModeProto;
}

export interface CancelToolResponseProto {
  /** false = the run is no longer executing, so the signal was not delivered. */
  accepted: boolean;
}

export interface CheckpointSummaryProto {
  checkpoint_id: string;
  run_id: string;
  workspace_root: string;
  /** Prompt prefix of the run, or `undo: restore <checkpoint_id>`. */
  label: string;
  created_at_ms: string;
  file_count: number;
}

export interface GetCheckpointFileRequestProto {
  checkpoint_id: string;
  /** Workspace-relative, `/` separated (same shape as `FilesChanged.files[].path`). */
  path: string;
  /** Cap for `content`; 0 = no cap. */
  max_bytes: number;
}

/** `GetCheckpointFile`: the state of one file before the run started. */
export interface GetCheckpointFileResponseProto {
  /** false = the run created the file, so there is no previous content. */
  exists_before: boolean;
  /** proto `bytes`; `@grpc/proto-loader` yields a Buffer. Empty when the file did not exist or was too large to snapshot. */
  content: Uint8Array;
  /** `content` was cut at `max_bytes`. */
  truncated: boolean;
  /** The file exceeded the daemon's snapshot limit (4 MiB), so no content was stored. */
  too_large: boolean;
}

export interface GetCompactionArchiveRequestProto {
  compaction_id: string;
}

export interface GetCompactionArchiveResponseProto {
  compaction_id: string;
  run_id: string;
  created_at_ms: string;
  messages_before_json: string;
  replaced_middle_json: string;
  summary_text: string;
}

export interface IndexStatusResponseProto {
  workspace_root: string;
  enabled: boolean;
  indexed: boolean;
  indexing: boolean;
  progress_done: number;
  progress_total: number;
  file_count: number;
  chunk_count: number;
  symbol_count: number;
  embedding_count: number;
  last_indexed_ms: string;
  last_duration_ms: number;
  truncated: boolean;
}

export interface RebuildIndexResponseProto {
  status: IndexStatusResponseProto | null;
  files_indexed: number;
  files_skipped: number;
  duration_ms: number;
}

export interface PingResponseProto {
  version: string;
  uptime_ms: string;
  socket_path: string;
}

export interface ToolInfoProto {
  name: string;
  description: string;
  kind: ToolKindProto;
  /** JSON Schema string (MCP inputSchema); absent on older daemons. */
  parameters_schema_json?: string;
  /** MCP per-tool disable; absent or false = enabled. */
  disabled?: boolean;
}

/** `McpServerState`; absent on daemons predating the field (derive from `error` then). */
export type McpServerStateProto =
  | "MCP_SERVER_STATE_UNSPECIFIED"
  | "MCP_SERVER_STATE_ONLINE"
  | "MCP_SERVER_STATE_FAILED"
  | "MCP_SERVER_STATE_DISCONNECTED"
  | "MCP_SERVER_STATE_RECONNECTING"
  | "MCP_SERVER_STATE_NEEDS_AUTH";

export interface McpServerStatusProto {
  name: string;
  remote_name: string;
  remote_version: string;
  tool_count: number;
  /** Startup / reload failure; the server was skipped. */
  error: string;
  /** `stdio` | `http`; absent on older daemons. */
  transport?: string;
  resource_count?: number;
  prompt_count?: number;
  /** Unix ms of the last successful discovery; "0" when never. */
  last_refresh_ms?: string;
  /** Most recent runtime error (disconnect / reconnect / refresh); the server may be online again. */
  last_error?: string;
  state?: McpServerStateProto | number;
  /** HTTP transport URL without headers or token; empty for stdio. */
  url?: string;
}

export interface McpResourceInfoProto {
  server: string;
  uri: string;
  name: string;
  description: string;
  mime_type: string;
  is_template: boolean;
}

export interface ListToolsResponseProto {
  tools: ToolInfoProto[];
  mcp_servers: McpServerStatusProto[];
  /** Absent on daemons predating MCP resources. */
  resources?: McpResourceInfoProto[];
}

export interface ListMcpServersResponseProto {
  servers: McpServerStatusProto[];
}

/** `ReloadMcpServer`: a failed reconnect is reported in `server.state` / `server.error`, the RPC itself returns OK. */
export interface ReloadMcpServerRequestProto {
  name: string;
  /** User-initiated connect/reconnect; 401 may open OAuth browser when true. */
  authorize?: boolean;
}

export interface ReloadMcpServerResponseProto {
  server: McpServerStatusProto | null;
  tools_added: string[];
  tools_removed: string[];
}

export interface LogoutMcpServerResponseProto {
  server: McpServerStatusProto | null;
}

/** `ReloadLocalConfig`: hot-reload model router + MCP from disk without daemon restart. */
export interface ReloadLocalConfigResponseProto {
  model_profiles_updated: number;
  mcp_added: string[];
  mcp_removed: string[];
  mcp_reloaded: string[];
  error: string;
}

/**
 * 模型密钥：由客户端解密本地信封后推给 daemon，只存内存。
 *
 * daemon 是 key 的唯一持有者，进程重启后表为空，由连上的客户端重新推送。
 */
export interface SetModelKeyRequestProto {
  /** `[[model.profiles]].name`；空串 = 全局 key。 */
  model: string;
  /** 明文，只进内存：不落盘、不进日志、不回写 config.toml。 */
  api_key: string;
}

export interface SetModelKeyResponseProto {
  /** 写入后该 scope 是否在内存表中（空 key 视为清除）。 */
  present: boolean;
}

export interface ClearModelKeyResponseProto {
  /** false = 本来就没有，无需变更。 */
  cleared: boolean;
}

/** 一个 scope 的 key 可用状态；两种来源分开报，客户端才知道该提示用户哪一步。 */
export interface ModelKeyStatusProto {
  /** 空串 = 全局 key 条目。 */
  model: string;
  /** daemon 内存里（客户端推送）有可用 key。 */
  present: boolean;
  /** 该 profile 声明的 `api_key_env`；空 = 未声明。 */
  api_key_env: string;
  /** `api_key_env` 指向的变量此刻是否非空。 */
  env_present: boolean;
}

export interface DescribeModelKeysResponseProto {
  keys: ModelKeyStatusProto[];
  /** `LAJI_API_KEY` 此刻是否非空（旧版客户端注入的全局回退）。 */
  laji_env_present: boolean;
}

export type UsageGroupByProto = "USAGE_GROUP_BY_UNSPECIFIED" | "USAGE_GROUP_BY_DAY" | "USAGE_GROUP_BY_MODEL" | "USAGE_GROUP_BY_RUN";

export interface GetUsageRequestProto {
  /** Empty = every workspace. */
  workspace_root: string;
  /** Closed interval in Unix ms; 0 = unbounded. */
  since_ms: string | number;
  until_ms: string | number;
  group_by: UsageGroupByProto;
}

/** One `GetUsage` row; 64-bit counters arrive as decimal strings. */
export interface UsageRowProto {
  key: string;
  profile: string;
  provider: string;
  model_id: string;
  input_tokens: string | number;
  output_tokens: string | number;
  cache_read_tokens: string | number;
  cost_usd_micros: string | number;
  calls: number;
  cached_calls: number;
  runs: number;
  first_ts_ms: string | number;
  last_ts_ms: string | number;
}

export interface GetUsageResponseProto {
  rows: UsageRowProto[];
  totals: UsageRowProto | null;
}

export interface CompleteRequestProto {
  workspace_root: string;
  path: string;
  line: number;
  column: number;
  prefix: string;
  suffix: string;
}

export interface CompleteResponseProto {
  text: string;
}

export type FileChangeKindProto =
  | "FILE_CHANGE_KIND_UNSPECIFIED"
  | "FILE_CHANGE_KIND_CREATED"
  | "FILE_CHANGE_KIND_MODIFIED"
  | "FILE_CHANGE_KIND_DELETED"
  | "FILE_CHANGE_KIND_RENAMED";

export interface FileChangeProto {
  path: string;
  kind: FileChangeKindProto;
  added_lines: number;
  removed_lines: number;
  previous_path: string;
}

export interface FilesChangedProto {
  checkpoint_id: string;
  files: FileChangeProto[];
  is_summary: boolean;
}

/** 记忆写入事件（remember / forget / correct / digest / extract 共用）。 */
export interface MemoryWrittenProto {
  action: string;
  outcome: string;
  note: string;
  entry_id?: string;
  reason?: string;
}

/**
 * 模型本轮「推理段」关闭（`ReasoningFinished`）。`AssistantDelta(kind=REASONING)` 是开区间，
 * 没有终止事件；这条补齐它，让客户端知道推理已停、下一步输出还没到。
 */
export interface ReasoningFinishedProto {
  /** `tool_call` | `stream_end`。 */
  reason?: string;
  reasoning_bytes?: number;
}

export interface ContextCompactedProto {
  before_tokens: number;
  after_tokens: number;
  messages_before: number;
  messages_after: number;
  summarized_by_model: boolean;
  pruned_chars?: number;
  collapsed_reads?: number;
  cache_aware_summary?: boolean;
  compaction_id?: string;
  stripped_images?: number;
  downsampled_images?: number;
  omitted_image_paths?: string[];
}

export interface ContextBreakdownProto {
  request_pressure_tokens: number;
  static_prefix_tokens: number;
  dynamic_context_tokens: number;
  history_tokens: number;
  max_context_tokens: number;
  pressure_ratio: number;
  estimated_from_provider: boolean;
  recent_actions?: string[];
}

export interface ToolResultPrunedProto {
  call_id: string;
  chars_before: number;
  chars_after: number;
  original_hash: string;
}

export type RestoreFileStatusProto =
  | "RESTORE_FILE_STATUS_UNSPECIFIED"
  | "RESTORE_FILE_STATUS_RESTORED"
  | "RESTORE_FILE_STATUS_DELETED"
  | "RESTORE_FILE_STATUS_SKIPPED"
  | "RESTORE_FILE_STATUS_FAILED";

export interface RestoreCheckpointResponseProto {
  undo_checkpoint_id: string;
  files: Array<{ path: string; status: RestoreFileStatusProto; detail: string }>;
}

/** `DeltaKind`; TEXT is the zero value so events from daemons without the field decode as text. */
export type DeltaKindProto = "DELTA_KIND_TEXT" | "DELTA_KIND_REASONING";

export interface CheckpointRestoredProto {
  checkpoint_id: string;
  undo_checkpoint_id: string;
  restored: number;
  deleted: number;
  skipped: number;
  failed: number;
}

/** Tag 22: the parent run created a sub-agent run (own event stream under `child_run_id`). */
export interface SubagentStartedProto {
  child_run_id: string;
  task: string;
  /** `explore` | `general`. */
  kind: string;
}

/** Tag 23: the sub-agent run reached a terminal status; its summary was fed back to the parent. */
export interface SubagentFinishedProto {
  child_run_id: string;
  status: RunStatusProto;
  summary_len: number;
}

/** Tag 24: Plan mode proposal; answer with ApproveTool{call_id, approved, edited_plan}. */
export interface PlanProposedProto {
  call_id: string;
  plan_markdown: string;
  /** 计划已落盘的工作区相对路径；旧 daemon 不回传。 */
  plan_path?: string;
}

export type TodoStatusProto = "TODO_STATUS_UNSPECIFIED" | "TODO_STATUS_PENDING" | "TODO_STATUS_IN_PROGRESS" | "TODO_STATUS_COMPLETED" | "TODO_STATUS_CANCELLED";

export interface TodoItemProto {
  id: string;
  content: string;
  status: TodoStatusProto | number;
}

/** Tag 25: full replacement of the run's todo list. */
export interface TodosUpdatedProto {
  todos: TodoItemProto[];
}

/** Tag 26: the plan decision was processed; `continuation_run_id` is the run that executes the plan. */
export interface PlanResolvedProto {
  approved: boolean;
  continuation_run_id: string;
  edited: boolean;
}

/** Tag 27: the model gateway switched this run to a fallback profile; sticky for the rest of the run. */
export interface ModelFallbackProto {
  from_profile: string;
  to_profile: string;
  reason: string;
  from_model: string;
  to_model: string;
}

export interface SideEvidenceMetaProto {
  bundle_id?: string;
  artifact_rel_path?: string;
  total_bytes?: number;
  origin_label?: string;
}

/** Tag 28: single tool excluded for this run after invalid schema. */
export interface McpConnectorExcludedProto {
  server: string;
  tool_name: string;
  reason: string;
  tools_removed: number;
}

export interface RunEventProto {
  run_id: string;
  event_seq: string;
  timestamp_ms: string;
  /** Name of the populated oneof member (proto-loader `oneofs: true`). */
  payload?: string;
  status_changed?: { status: RunStatusProto };
  assistant_delta?: { text_delta: string; kind?: DeltaKindProto | number };
  tool_args_streaming?: { call_id: string; tool_name: string };
  tool_started?: { call_id: string; tool_name: string; arguments_json: string; preview?: string; intent?: string };
  tool_finished?: {
    call_id: string;
    ok: boolean;
    output: string;
    output_bytes: number;
    duration_ms: number;
    side_evidence?: SideEvidenceMetaProto;
  };
  metrics?: {
    input_tokens: number;
    output_tokens: number;
    tool_calls: number;
    wall_ms: number;
    /** Micro-USD (1 USD = 1_000_000); 0 when the model has no price entry. Absent on older daemons. */
    cost_usd_micros?: string | number;
    /** Prompt-cache hits, already included in `input_tokens`. */
    cache_read_tokens?: number;
    /** At least one response came from the local response cache. */
    cached?: boolean;
    profile?: string;
    model_calls?: number;
  };
  error?: { code: string; message: string };
  approval_requested?: {
    call_id: string;
    tool_name: string;
    arguments_json: string;
    reason: string;
    preview: string;
    /** 命中来源（`security:egress` 等）；旧 daemon 不下发，缺省视为未知。 */
    source?: string;
    /** `low` / `medium` / `high` / `critical`；旧 daemon 不下发。 */
    risk?: string;
    /** 剩余审批秒数；旧 daemon 不下发。 */
    timeout_secs?: number;
  };
  files_changed?: FilesChangedProto;
  context_compacted?: ContextCompactedProto;
  memory_written?: MemoryWrittenProto;
  reasoning_finished?: ReasoningFinishedProto;
  context_breakdown?: ContextBreakdownProto;
  tool_result_pruned?: ToolResultPrunedProto;
  /** Tag 21: appended after the terminal status once `RestoreCheckpoint` ran for this run. */
  checkpoint_restored?: CheckpointRestoredProto;
  subagent_started?: SubagentStartedProto;
  subagent_finished?: SubagentFinishedProto;
  plan_proposed?: PlanProposedProto;
  todos_updated?: TodosUpdatedProto;
  plan_resolved?: PlanResolvedProto;
  model_fallback?: ModelFallbackProto;
  mcp_connector_excluded?: McpConnectorExcludedProto;
  /** Members added by newer daemon builds (proto-loader decodes whatever the bundled .proto declares). */
  [futureMember: string]: unknown;
}
