// Stub bridge for the UI capture harness (docs screenshots / renderer smoke).
// Exposes the same `window.nerve` surface as src/preload/index.ts, backed by
// fixtures instead of IPC, so the renderer can be rendered and photographed
// without a daemon, a workspace or the main process. Never shipped: this file is
// only loaded by scripts/ui-capture/main.cjs.
const { contextBridge } = require("electron");

const scenario = process.env.NERVE_UI_SCENARIO ?? "home";

const WORKSPACE = { path: "/home/dev/projects/laji", name: "laji", lastOpenedMs: Date.now() - 3_600_000 };
const SECOND_WORKSPACE = { path: "/home/dev/projects/nerve-waf", name: "nerve-waf", lastOpenedMs: Date.now() - 86_400_000 };

// Full DesktopSettings shape (see src/shared/settings.ts): a missing field here
// crashes the settings panel (ModelSection reads `draft.models`).
const SETTINGS = {
  models: [],
  provider: "anthropic",
  modelId: "claude-sonnet-4-5",
  baseUrl: "",
  presets: ["openai_compatible/gpt-4o-mini"],
  defaultMode: "ask",
  daemonPath: "",
  autoStartDaemon: true,
  theme: process.env.NERVE_UI_THEME === "light" ? "light" : "dark",
  locale: process.env.NERVE_UI_LOCALE ?? "zh-CN",
  uiStyle: "laji",
  historyLimit: 50,
  onboardingDone: true,
  telemetry: false,
  minimizeToTray: false,
  tabCompletion: true,
  disabledDaemonProfiles: [],
};

const RUNS = [
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0001",
    prompt: "为 apply_patch 增加 hunk 冲突的模糊回退并补测试",
    title: "为 apply_patch 增加 hunk 冲突的模糊回退并补测试",
    status: "executing",
    createdAtMs: Date.now() - 90_000,
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    workspaceRoot: WORKSPACE.path,
  },
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0002",
    prompt: "总结 daemon 的事件流不变量",
    title: "总结 daemon 的事件流不变量",
    status: "completed",
    createdAtMs: Date.now() - 5_400_000,
    parentRunId: null,
    mode: "plan",
    modelId: "anthropic/claude-sonnet-4-5",
    workspaceRoot: WORKSPACE.path,
  },
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0003",
    prompt: "修复 L7 规则包加载时的路径越界告警",
    title: "修复 L7 规则包加载时的路径越界告警",
    status: "failed",
    createdAtMs: Date.now() - 2 * 86_400_000,
    parentRunId: null,
    mode: "auto",
    modelId: "openai_compatible/gpt-4o-mini",
    workspaceRoot: SECOND_WORKSPACE.path,
  },
];

const RESULTS = {
  "app:info": {
    version: "0.1.0",
    electron: process.versions.electron,
    platform: process.platform,
    packaged: false,
    userDataDir: "/home/dev/.config/Laji",
    daemonLauncher: "/home/dev/projects/laji/target/release/laji daemon start",
    endpointFile: "/run/user/1000/laji/daemon.endpoint",
  },
  "workspace:state": {
    current: WORKSPACE,
    recent: [WORKSPACE, SECOND_WORKSPACE],
    session: { mode: "ask", modelId: null, parentRunId: null, selectedSessionRootRunId: null },
  },
  "runs:list": RUNS,
  "settings:get": SETTINGS,
  "secrets:status": { present: true, encryptionAvailable: true },
  "daemon:tools": {
    tools: [],
    mcpServers: [{ name: "github", remote_name: "github-mcp", remote_version: "1.4.0", tool_count: 9, error: "" }],
  },
  "files:read": {
    path: "crates/laji-edit/src/fuzzy.rs",
    content: [
      "/// Three-stage fuzzy fallback for `apply_patch` hunks.",
      "pub fn match_hunk(haystack: &str, needle: &str) -> Option<Match> {",
      "    if let Some(exact) = unique_substring(haystack, needle) {",
      "        return Some(Match::exact(exact));",
      "    }",
      "    if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
      "        return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
      "    }",
      "    unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
      "}",
    ].join("\n"),
    sizeBytes: 420,
    truncated: false,
    binary: false,
  },
  "files:search": [],
  "files:tree": [
    { name: "crates", path: "crates", kind: "dir", ignored: false },
    { name: "apps", path: "apps", kind: "dir", ignored: false },
    { name: "target", path: "target", kind: "dir", ignored: true },
    { name: "Cargo.toml", path: "Cargo.toml", kind: "file", ignored: false },
    { name: "README.md", path: "README.md", kind: "file", ignored: false },
  ],
  "terminal:create": { ok: false, error: "node-pty is not loaded in the capture harness", hint: "npm run rebuild:native" },
};

const nerve = {
  invoke: (method) => Promise.resolve(RESULTS[method] ?? null),
  onDesktopEvent: () => () => undefined,
  postSession: () => undefined,
  onSessionEvent: (handler) => {
    setTimeout(() => {
      for (const msg of sessionMessages()) handler(msg);
    }, 40);
    return () => undefined;
  },
  platform: process.platform,
};

function sessionMessages() {
  const init = {
    type: "init",
    config: {
      workspaceName: WORKSPACE.name,
      workspaceRoot: WORKSPACE.path,
      models: [
        { id: "", label: "daemon default", provider: "", modelId: "", baseUrl: "" },
        { id: "anthropic/claude-sonnet-4-5", label: "anthropic/claude-sonnet-4-5", provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "" },
        { id: "openai_compatible/gpt-4o-mini", label: "openai_compatible/gpt-4o-mini", provider: "openai_compatible", modelId: "gpt-4o-mini", baseUrl: "" },
      ],
      defaultMode: "ask",
      defaultModelId: "anthropic/claude-sonnet-4-5",
    },
    connection: { status: "connected", version: "0.1.0", socketPath: "unix:/run/user/1000/laji/daemon.sock", detail: null },
    conversation: { runs: [] },
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    editor: { path: "crates/laji-edit/src/fuzzy.rs", languageId: "rust", selection: { startLine: 12, endLine: 24, text: "" } },
  };
  if (scenario === "home") return [init];
  // Stream-state captures: fixture conversation, real renderer bundle (see docs/prototypes).
  if (scenario === "stream-reconnecting") return streamReconnecting(init);
  if (scenario === "stream-paused") return streamPaused(init);
  if (scenario === "stream-errors") return streamErrors(init);

  const runId = RUNS[0].runId;
  const meta = {
    runId,
    prompt: RUNS[0].prompt,
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    explicitPaths: ["crates/laji-edit/src/fuzzy.rs"],
    openFilesCount: 1,
    selection: { path: "crates/laji-edit/src/fuzzy.rs", startLine: 12, endLine: 24 },
    createdAtMs: Date.now() - 42_000,
    replay: false,
  };
  const ev = (seq, event) => ({ type: "runEvent", runId, event: { seq, timestampMs: Date.now() - (40 - seq) * 1000, ...event } });
  return [
    init,
    { type: "runCreated", run: meta },
    ev(1, { kind: "status", status: "executing" }),
    ev(2, { kind: "reasoning", text: "先确认 fuzzy.rs 里现有的三级回退，再决定新增策略的位置与测试点。" }),
    ev(3, {
      kind: "delta",
      text: "我先读了 `fuzzy.rs`，现有回退是 **精确 → 行尾空白 → 相似度**。\n\n计划：\n\n1. 在相似度之前插入「统一缩进差」策略\n2. 命中非精确策略时在工具结果里追加 `note`\n3. 为歧义命中补一条拒绝用例\n\n",
    }),
    ev(4, { kind: "toolStarted", callId: "call-1", toolName: "builtin:read_file", argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs" }) }),
    ev(5, { kind: "toolFinished", callId: "call-1", ok: true, output: "1..120 of 240 lines", outputBytes: 4096, durationMs: 38 }),
    ev(6, { kind: "toolStarted", callId: "call-2", toolName: "builtin:apply_patch", argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs", hunks: [{ old: "x", new: "y" }] }) }),
    ev(7, {
      kind: "approval",
      callId: "call-2",
      toolName: "builtin:apply_patch",
      argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs", hunks: [{ old: "x", new: "y" }] }),
      reason: "写类工具在 ask 模式需要审批（policy: mode=ask）",
      preview: [
        "--- a/crates/laji-edit/src/fuzzy.rs",
        "+++ b/crates/laji-edit/src/fuzzy.rs",
        "@@ -14,6 +14,12 @@",
        "     if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
        "         return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
        "     }",
        "+    if let Some(reindented) = unique_ignoring_indent(haystack, needle) {",
        "+        // 替换文本按目标缩进重排，避免把 4 空格补丁写进 tab 缩进的文件。",
        "+        return Some(Match::fuzzy(reindented, Strategy::Indent));",
        "+    }",
        "     unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
        " }",
      ].join("\n"),
    }),
    ev(8, { kind: "status", status: "awaiting" }),
  ];
}

/** Common opening for the stream-state scenarios: one run, one tool round, then the state under test. */
const STREAM_PREAMBLE = [
  [1, { kind: "status", status: "executing" }],
  [2, { kind: "delta", text: "先看断流时时间线怎么收口，再决定要不要给用户一张卡。" }],
  [
    3,
    {
      kind: "toolStarted",
      callId: "call-1",
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path: "packages/laji-ui/src/run-error-format.ts" }),
    },
  ],
  [
    4,
    {
      kind: "toolFinished",
      callId: "call-1",
      ok: true,
      output: "1..64 of 64 lines",
      outputBytes: 2048,
      durationMs: 12,
    },
  ],
];

function streamScenario(init, status, events, actions) {
  RUNS[0].status = status;
  const run = RUNS[0];
  const meta = {
    runId: run.runId,
    prompt: run.prompt,
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: Date.now() - 30_000,
    replay: false,
  };
  const ev = (seq, event) => ({
    type: "runEvent",
    runId: run.runId,
    event: { seq, timestampMs: Date.now() - (60 - seq) * 1000, ...event },
  });
  // The main pane is chosen from `sessionView` alone (`sessionPane()`): without a `ready` frame that
  // already matches the conversation, the renderer keeps the home composer no matter what the
  // timeline carries.
  const seed = {
    ...init,
    conversation: {
      runs: [
        {
          ...meta,
          status: "executing",
          items: [],
          metrics: null,
          error: null,
          lastSeq: 0,
          endedAtMs: null,
          streamError: null,
          contextBreakdown: null,
          queryRefined: null,
          lastCompaction: null,
          changes: null,
          restored: null,
          todos: [],
        },
      ],
    },
    sessionView: {
      phase: "ready",
      sessionRootRunId: run.runId,
      draftId: null,
      title: run.title,
      runIds: [run.runId],
      error: null,
      origin: "live",
    },
  };
  return [seed, { type: "runCreated", run: meta }, ...events.map(([seq, event]) => ev(seq, event)), ...actions];
}

function streamReconnecting(init) {
  return streamScenario(init, "executing", STREAM_PREAMBLE, [
    { type: "streamState", runId: RUNS[0].runId, state: "reconnecting", attempt: 2, max: 4 },
  ]);
}

function streamPaused(init) {
  return streamScenario(
    init,
    "completed",
    [
      ...STREAM_PREAMBLE,
      [5, { kind: "budgetLimit", used: 60, max: 60, limitKind: "tool" }],
      [6, { kind: "status", status: "completed" }],
    ],
    [],
  );
}

function streamErrors(init) {
  return streamScenario(
    init,
    "failed",
    [
      ...STREAM_PREAMBLE,
      [5, { kind: "error", code: "unknown", message: "RST_STREAM code 0 (Call ended without gRPC status)" }],
      [6, { kind: "error", code: "unknown", message: "No API key configured for provider anthropic" }],
      [7, { kind: "status", status: "failed" }],
    ],
    [],
  );
}

contextBridge.exposeInMainWorld("nerve", nerve);
