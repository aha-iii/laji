// Workbench UI demo fixtures: sidebar tasks + replayable event timelines for every
// major Laji chat interaction (thinking, tools, approval, plan, subagent, multitask).
// Enabled when `<workbench>/.laji/ui-demo.json` exists (see scripts/seed-workbench-demo.mjs).

import type { RunEvent, RunEventBody } from "@laji/client-core/shared/events";
import type { RunMeta } from "@laji/client-core/shared/model";

import type { RunListEntry } from "./run-list";
import { runTitle } from "./run-list";

/** Marker file written by the seed script; presence enables demo runs for that workbench. */
export const WORKBENCH_DEMO_MARKER = ".laji/ui-demo.json";

const DEMO_PREFIX = "laji-demo-";

export const WORKBENCH_DEMO_IDS = {
  readExplore: `${DEMO_PREFIX}00000001-0001-4000-8000-000000000001`,
  editFiles: `${DEMO_PREFIX}00000002-0002-4000-8000-000000000002`,
  shellRunning: `${DEMO_PREFIX}00000003-0003-4000-8000-000000000003`,
  approvalPending: `${DEMO_PREFIX}00000004-0004-4000-8000-000000000004`,
  planMode: `${DEMO_PREFIX}00000005-0005-4000-8000-000000000005`,
  /** Build Run：Plan 模式交付计划后由客户端另起（parent = planMode）。 */
  planModeBuild: `${DEMO_PREFIX}00000005-build-0005-400000000001`,
  subagent: `${DEMO_PREFIX}00000006-0006-4000-8000-000000000006`,
  /** @deprecated use subagentChildInsert — kept for replay lookup compatibility */
  subagentChild: `${DEMO_PREFIX}00000006-sub-0006-4000-8000-000000000001`,
  subagentChildInsert: `${DEMO_PREFIX}00000006-sub-ins-0006-4000-800000000001`,
  subagentChildInline: `${DEMO_PREFIX}00000006-sub-inl-0006-4000-800000000001`,
  subagentChildDelete: `${DEMO_PREFIX}00000006-sub-del-0006-4000-800000000001`,
  subagentChildCreate: `${DEMO_PREFIX}00000006-sub-cre-0006-4000-800000000001`,
  multitask: `${DEMO_PREFIX}00000007-0007-4000-8000-000000000007`,
  multitaskBranchA: `${DEMO_PREFIX}00000007-branch-a-0007-4000-800000000001`,
  multitaskBranchB: `${DEMO_PREFIX}00000007-branch-b-0007-4000-800000000002`,
  multitaskBranchC: `${DEMO_PREFIX}00000007-branch-c-0007-4000-800000000003`,
  multitaskBranchD: `${DEMO_PREFIX}00000007-branch-d-0007-4000-800000000004`,
  multiTurn: `${DEMO_PREFIX}00000008-0008-4000-8000-000000000008`,
  multiTurnFollow: `${DEMO_PREFIX}00000008-follow-0008-4000-800000000001`,
  failed: `${DEMO_PREFIX}00000009-0009-4000-8000-000000000009`,
  contextCompact: `${DEMO_PREFIX}00000010-0010-4000-8000-000000000010`,
  /** Run footer `StreamRunChanges` card (collapse / revert all / keep all / review). */
  fileChangesCard: `${DEMO_PREFIX}00000011-0011-4000-8000-000000000011`,
} as const;

/** Aggregated file list for the run-level changes summary card demo. */
export const WORKBENCH_DEMO_FILE_CHANGES_SUMMARY: ReadonlyArray<{
  path: string;
  kind: "created" | "modified" | "deleted" | "renamed" | "unknown";
  addedLines: number;
  removedLines: number;
  previousPath: string;
}> = [
  { path: "demo/hello.ts", kind: "modified", addedLines: 4, removedLines: 1, previousPath: "" },
  { path: "demo/styles.css", kind: "modified", addedLines: 0, removedLines: 2, previousPath: "" },
  { path: "demo/README.md", kind: "modified", addedLines: 1, removedLines: 1, previousPath: "" },
  { path: "demo/utils.ts", kind: "created", addedLines: 4, removedLines: 0, previousPath: "" },
];

export interface DemoTurn {
  meta: RunMeta;
  events: RunEvent[];
  /** When false the run stays live (executing / awaiting) for in-progress UI. */
  finalize: boolean;
  streamError?: string;
}

export interface DemoReplayBundle {
  sessionRootRunId: string;
  turns: DemoTurn[];
}

export interface DemoSubagentReplay {
  childRunId: string;
  events: RunEvent[];
  finalize: boolean;
}

let seq = 0;
function resetSeq(): void {
  seq = 0;
}

function ev(body: RunEventBody): RunEvent {
  seq += 1;
  return { seq, timestampMs: Date.now() - (200 - seq) * 800, ...body };
}

function meta(
  runId: string,
  prompt: string,
  opts: {
    parentRunId?: string | null;
    mode?: RunMeta["mode"];
    modelId?: string;
    createdAtMs?: number;
    replay?: boolean;
  } = {},
): RunMeta {
  return {
    runId,
    prompt,
    parentRunId: opts.parentRunId ?? null,
    mode: opts.mode ?? "auto",
    modelId: opts.modelId ?? "openai_compatible/gpt-4o-mini",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: opts.createdAtMs ?? Date.now() - 120_000,
    replay: opts.replay ?? true,
  };
}

export function isWorkbenchDemoRunId(runId: string): boolean {
  return runId.startsWith(DEMO_PREFIX);
}

export function workbenchDemoMarkerPath(workspaceRoot: string): string {
  return `${workspaceRoot}/${WORKBENCH_DEMO_MARKER}`.replace(/\\/g, "/");
}

/** Sample files the seed script writes under workbench (read / edit cards reference these paths). */
export const WORKBENCH_DEMO_FILES: ReadonlyArray<{ rel: string; content: string }> = [
  {
    rel: "demo/hello.ts",
    content: [
      "/** Demo fixture for Laji Workbench UI preview. */",
      "export function greet(name: string): string {",
      '  return `Hello, ${name}!`;',
      "}",
      "",
    ].join("\n"),
  },
  {
    rel: "demo/styles.css",
    content: [
      "/* Demo stylesheet — read-range cards reference lines 1–40 */",
      ".demo-card {",
      "  padding: 12px 16px;",
      "  border-radius: 8px;",
      "  background: var(--surface-1);",
      "}",
      "",
    ].join("\n"),
  },
  {
    rel: "demo/README.md",
    content: "# Workbench UI Demo\n\nThese files exist for Laji interaction previews.\n",
  },
  {
    rel: "docs/dev-plan-phase-map.md",
    content: "# WAF 阶段对照\n\nPlan 模式 demo 会在 Build 后写入本文件。\n",
  },
];

/** Unified-diff previews reused by edit / subagent / multitask demos. */
export const DEMO_FILE_OP_DIFFS = {
  insert: [
    "--- a/demo/hello.ts",
    "+++ b/demo/hello.ts",
    "@@ -1,3 +1,6 @@",
    "+/** Workbench demo: module banner. */",
    "+/** @module demo/greet */",
    "+/** @since 2026-09 */",
    " /** Demo fixture for Laji Workbench UI preview. */",
    " export function greet(name: string): string {",
  ].join("\n"),
  inlineHello: [
    "--- a/demo/hello.ts",
    "+++ b/demo/hello.ts",
    "@@ -6,3 +6,3 @@",
    " export function greet(name: string): string {",
    "-  return `Hello, ${name}!`;",
    "+  return `Hi, ${name}! Welcome.`;",
    " }",
  ].join("\n"),
  inlineReadme: [
    "--- a/demo/README.md",
    "+++ b/demo/README.md",
    "@@ -1,3 +1,3 @@",
    "-# Workbench UI Demo",
    "+# Laji Workbench UI Demo",
    " ",
    " These files exist for Laji interaction previews.",
  ].join("\n"),
  delete: [
    "--- a/demo/styles.css",
    "+++ b/demo/styles.css",
    "@@ -1,7 +1,4 @@",
    " /* Demo stylesheet — read-range cards reference lines 1–40 */",
    " .demo-card {",
    "-  padding: 12px 16px;",
    "-  border-radius: 8px;",
    "   background: var(--surface-1);",
    " }",
  ].join("\n"),
  utilsContent: [
    "/** Demo utilities for Workbench file-op preview. */",
    "export function slugify(name: string): string {",
    '  return name.trim().toLowerCase().replace(/\\s+/g, "-");',
    "}",
    "",
  ].join("\n"),
  create: [
    "--- /dev/null",
    "+++ b/demo/utils.ts",
    "@@ -0,0 +1,4 @@",
    "+/** Demo utilities for Workbench file-op preview. */",
    "+export function slugify(name: string): string {",
    "+  return name.trim().toLowerCase().replace(/\\s+/g, \"-\");",
    "+}",
  ].join("\n"),
} as const;

export type DemoFileOpKind = "insert" | "inlineHello" | "inlineReadme" | "delete" | "create";

type EvFn = (body: RunEventBody) => RunEvent;

/** Tool + optional filesChanged events for one file-op shape (insert / inline / delete / create). */
export function demoFileOpEvents(
  ev: EvFn,
  kind: DemoFileOpKind,
  prefix: string,
  opts: { readFirst?: boolean; filesChanged?: boolean } = {},
): RunEvent[] {
  const { readFirst = kind === "delete", filesChanged = true } = opts;
  const out: RunEvent[] = [];

  if (kind === "insert") {
    if (readFirst) {
      out.push(
        ev({
          kind: "toolStarted",
          callId: `${prefix}-rd`,
          toolName: "builtin:read_file",
          argumentsJson: JSON.stringify({ path: "demo/hello.ts" }),
          preview: "",
          intent: "",
        }),
        ev({ kind: "toolFinished", callId: `${prefix}-rd`, ok: true, output: "ok", outputBytes: 280, durationMs: 30 }),
      );
    }
    out.push(
      ev({
        kind: "toolStarted",
        callId: `${prefix}-patch`,
        toolName: "builtin:apply_patch",
        argumentsJson: JSON.stringify({
          path: "demo/hello.ts",
          hunks: [{ old: "/** Demo fixture", new: "/** Workbench demo: module banner. */\n/** @module demo/greet */\n/** @since 2026-09 */\n/** Demo fixture" }],
        }),
        preview: DEMO_FILE_OP_DIFFS.insert,
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-patch`, ok: true, output: "patched", outputBytes: 48, durationMs: 52 }),
    );
    if (filesChanged) {
      out.push(
        ev({
          kind: "filesChanged",
          checkpointId: `${prefix}-cp-insert`,
          isSummary: false,
          files: [{ path: "demo/hello.ts", kind: "modified", addedLines: 3, removedLines: 0, previousPath: "" }],
        }),
      );
    }
    return out;
  }

  if (kind === "inlineHello") {
    out.push(
      ev({
        kind: "toolStarted",
        callId: `${prefix}-patch`,
        toolName: "builtin:apply_patch",
        argumentsJson: JSON.stringify({
          path: "demo/hello.ts",
          hunks: [{ old: "return `Hello, ${name}!`;", new: "return `Hi, ${name}! Welcome.`;" }],
        }),
        preview: DEMO_FILE_OP_DIFFS.inlineHello,
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-patch`, ok: true, output: "patched", outputBytes: 36, durationMs: 48 }),
    );
    if (filesChanged) {
      out.push(
        ev({
          kind: "filesChanged",
          checkpointId: `${prefix}-cp-inline`,
          isSummary: false,
          files: [{ path: "demo/hello.ts", kind: "modified", addedLines: 1, removedLines: 1, previousPath: "" }],
        }),
      );
    }
    return out;
  }

  if (kind === "inlineReadme") {
    out.push(
      ev({
        kind: "toolStarted",
        callId: `${prefix}-rd`,
        toolName: "builtin:read_file",
        argumentsJson: JSON.stringify({ path: "demo/README.md" }),
        preview: "",
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-rd`, ok: true, output: "ok", outputBytes: 80, durationMs: 25 }),
      ev({
        kind: "toolStarted",
        callId: `${prefix}-patch`,
        toolName: "builtin:apply_patch",
        argumentsJson: JSON.stringify({
          path: "demo/README.md",
          hunks: [{ old: "# Workbench UI Demo", new: "# Laji Workbench UI Demo" }],
        }),
        preview: DEMO_FILE_OP_DIFFS.inlineReadme,
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-patch`, ok: true, output: "patched", outputBytes: 32, durationMs: 40 }),
    );
    if (filesChanged) {
      out.push(
        ev({
          kind: "filesChanged",
          checkpointId: `${prefix}-cp-inline-rd`,
          isSummary: false,
          files: [{ path: "demo/README.md", kind: "modified", addedLines: 1, removedLines: 1, previousPath: "" }],
        }),
      );
    }
    return out;
  }

  if (kind === "delete") {
    out.push(
      ev({
        kind: "toolStarted",
        callId: `${prefix}-rd`,
        toolName: "builtin:read_file",
        argumentsJson: JSON.stringify({ path: "demo/styles.css" }),
        preview: "",
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-rd`, ok: true, output: "ok", outputBytes: 190, durationMs: 28 }),
      ev({
        kind: "toolStarted",
        callId: `${prefix}-patch`,
        toolName: "builtin:apply_patch",
        argumentsJson: JSON.stringify({
          path: "demo/styles.css",
          hunks: [{ old: "  padding: 12px 16px;\n  border-radius: 8px;\n", new: "" }],
        }),
        preview: DEMO_FILE_OP_DIFFS.delete,
        intent: "",
      }),
      ev({ kind: "toolFinished", callId: `${prefix}-patch`, ok: true, output: "patched", outputBytes: 24, durationMs: 44 }),
    );
    if (filesChanged) {
      out.push(
        ev({
          kind: "filesChanged",
          checkpointId: `${prefix}-cp-delete`,
          isSummary: false,
          files: [{ path: "demo/styles.css", kind: "modified", addedLines: 0, removedLines: 2, previousPath: "" }],
        }),
      );
    }
    return out;
  }

  // create
  out.push(
    ev({
      kind: "toolStarted",
      callId: `${prefix}-wr`,
      toolName: "builtin:write_file",
      argumentsJson: JSON.stringify({ path: "demo/utils.ts", content: DEMO_FILE_OP_DIFFS.utilsContent }),
      preview: DEMO_FILE_OP_DIFFS.create,
      intent: "",
    }),
    ev({ kind: "toolFinished", callId: `${prefix}-wr`, ok: true, output: "written", outputBytes: DEMO_FILE_OP_DIFFS.utilsContent.length, durationMs: 40 }),
  );
  if (filesChanged) {
    out.push(
      ev({
        kind: "filesChanged",
        checkpointId: `${prefix}-cp-create`,
        isSummary: false,
        files: [{ path: "demo/utils.ts", kind: "created", addedLines: 4, removedLines: 0, previousPath: "" }],
      }),
    );
  }
  return out;
}

/** Full insert → inline → delete → create sequence for editFiles-style demos. */
function demoAllFileOpEvents(ev: EvFn, prefix: string): RunEvent[] {
  return [
    ...demoFileOpEvents(ev, "insert", prefix, { readFirst: true }),
    ...demoFileOpEvents(ev, "inlineHello", `${prefix}-inl`),
    ...demoFileOpEvents(ev, "delete", `${prefix}-del`),
    ...demoFileOpEvents(ev, "create", `${prefix}-cre`),
  ];
}

function buildScenarios(workspaceRoot: string, nowMs: number): DemoScenario[] {
  resetSeq();
  const t = (offsetMs: number) => nowMs - offsetMs;

  const readExplore: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.readExplore,
    list: {
      prompt: "【Demo】思考 + 多读文件 + grep 探索",
      status: "completed",
      createdAtMs: t(3 * 60_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.readExplore,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.readExplore, "【Demo】思考 + 多读文件 + grep 探索", {
            createdAtMs: t(3 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "reasoning", text: "先扫 demo 目录里的 TypeScript 与样式文件，再 grep 定位 greet 的引用。" }),
            ev({
              kind: "toolStarted",
              callId: "r1",
              toolName: "builtin:read_file",
              argumentsJson: JSON.stringify({ path: "demo/hello.ts", offset: 1, limit: 40 }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "r1", ok: true, output: "1..12 of demo/hello.ts", outputBytes: 280, durationMs: 42 }),
            ev({
              kind: "toolStarted",
              callId: "r2",
              toolName: "builtin:read_file",
              argumentsJson: JSON.stringify({ path: "demo/styles.css", offset: 1, limit: 40 }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "r2", ok: true, output: "1..8 of demo/styles.css", outputBytes: 190, durationMs: 35 }),
            ev({
              kind: "toolStarted",
              callId: "g1",
              toolName: "builtin:grep",
              argumentsJson: JSON.stringify({ pattern: "greet", path: "demo" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "g1", ok: true, output: "demo/hello.ts:3:export function greet", outputBytes: 48, durationMs: 88 }),
            ev({
              kind: "delta",
              text: "`hello.ts` 导出 `greet`；`styles.css` 定义 `.demo-card`；grep 只在 hello.ts 命中 greet。\n",
            }),
            ev({
              kind: "metrics",
              inputTokens: 4200,
              outputTokens: 180,
              toolCalls: 3,
              wallMs: 12_400,
              costUsdMicros: 890,
              cacheReadTokens: 1200,
              cached: false,
              profile: "default",
              modelCalls: 2,
            }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const editFiles: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.editFiles,
    list: {
      prompt: "【Demo】文件操作全景：新建 / 插入 / 删行 / 行内改",
      status: "completed",
      createdAtMs: t(8 * 60_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.editFiles,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.editFiles, "【Demo】文件操作全景：新建 / 插入 / 删行 / 行内改", {
            createdAtMs: t(8 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "reasoning",
              text: "依次演示四种变更形态：① 顶部插入多行 ② 行内改字 ③ 删除多行 ④ 新建文件；每步对应一张变更卡片。",
            }),
            ...demoAllFileOpEvents(ev, "edit"),
            ev({
              kind: "delta",
              text: [
                "四种形态均已写入变更卡片：",
                "1. **插入** — `hello.ts` 顶部 +3 行注释",
                "2. **行内改** — `greet` 返回值 `Hello` → `Hi … Welcome`",
                "3. **删行** — `styles.css` 去掉 padding / border-radius",
                "4. **新建** — `demo/utils.ts` 全绿新增",
                "展开各卡片可对比 diff 高亮。\n",
              ].join("\n"),
            }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const shellRunning: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.shellRunning,
    list: {
      prompt: "【Demo】终端命令执行中（流式输出）",
      status: "executing",
      createdAtMs: t(90_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.shellRunning,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.shellRunning, "【Demo】终端命令执行中（流式输出）", {
            createdAtMs: t(90_000),
            replay: false,
          }),
          finalize: false,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "reasoning", text: "跑一条 echo + sleep 命令，展示终端卡片与增量输出。" }),
            ev({
              kind: "toolStarted",
              callId: "sh",
              toolName: "builtin:run_terminal",
              argumentsJson: JSON.stringify({ command: "echo step-1 && sleep 5 && echo done", description: "Smoke echo" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolOutputDelta", callId: "sh", text: "step-1\n" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const patchApprovalInsert = [
    "--- a/demo/styles.css",
    "+++ b/demo/styles.css",
    "@@ -1,6 +1,8 @@",
    " /* Demo stylesheet — read-range cards reference lines 1–40 */",
    "+.demo-card:hover { opacity: 0.92; }",
    " .demo-card {",
    "   padding: 12px 16px;",
  ].join("\n");
  const approvalPending: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.approvalPending,
    list: {
      prompt: "【Demo】写操作审批（插入行 · apply_patch 待确认）",
      status: "awaiting",
      createdAtMs: t(45_000),
      mode: "ask",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.approvalPending,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.approvalPending, "【Demo】写操作审批（插入行 · apply_patch 待确认）", {
            createdAtMs: t(45_000),
            mode: "ask",
            replay: false,
          }),
          finalize: false,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "reasoning", text: "在 styles.css 插入 hover 规则（+1 行），ask 模式需审批后再写入。" }),
            ev({
              kind: "toolStarted",
              callId: "rd",
              toolName: "builtin:read_file",
              argumentsJson: JSON.stringify({ path: "demo/styles.css" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "rd", ok: true, output: "ok", outputBytes: 190, durationMs: 28 }),
            ev({
              kind: "toolStarted",
              callId: "patch",
              toolName: "builtin:apply_patch",
              argumentsJson: JSON.stringify({ path: "demo/styles.css", hunks: [{ old: ".demo-card {", new: ".demo-card:hover { opacity: 0.92; }\n.demo-card {" }] }),
              preview: patchApprovalInsert,
              intent: "",
            }),
            ev({
              kind: "approval",
              callId: "patch",
              toolName: "builtin:apply_patch",
              argumentsJson: JSON.stringify({ path: "demo/styles.css" }),
              reason: "写类工具在 ask 模式需要审批（policy: mode=ask）",
              preview: patchApprovalInsert,
            }),
            ev({ kind: "status", status: "awaiting" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const wafQuestionsPrompt =
    "本仓库已有完整的 Nerve WAF 产品（Controller + Agent + Console, v1.0.0）。你希望我做哪一类事情？";
  const wafAnswerText =
    "你选择了：**在现有 WAF 上开发新功能或改 bug**。\n\n给我个如果要开发个 WAF 的 plan 是什么";
  const planMarkdown = [
    "# WAF 开发计划",
    "",
    "## Plan",
    "",
    "1. Phase 0：定边界、InspectVerdict/WafEdgeSnapshot 契约、OpenAPI 骨架",
    "2. Phase 1：Agent 反代 + 路由 + health + 本地快照 + block 响应",
    "3. Phase 2：normalize + CRS/core + InspectPipeline + /api/inspect 旁路",
    "4. Phase 3：PG 迁移 + Controller CRUD + 快照编译 + watch/ack 同步",
    "5. Phase 4：CC/Geo/Bot/Challenge 等 pre_access 模块插件化",
    "6. Phase 5：Console（站点/规则/日志）基于 @nerve/ui",
    "7. Phase 6：RBAC、策略预演、事件研判、可观测",
    "8. Phase 7：Compose + Helm + smoke + 生产 Runbook",
    "",
    "交付物：`docs/dev-plan-phase-map.md`",
    "",
  ].join("\n");
  const planTodos = [
    { id: "p0", content: "Phase 0：定边界、InspectVerdict/WafEdgeSnapshot 契约、OpenAPI 骨架", status: "completed" as const },
    { id: "p1", content: "Phase 1：Agent 反代 + 路由 + health + 本地快照 + block 响应", status: "in_progress" as const },
    { id: "p2", content: "Phase 2：normalize + CRS/core + InspectPipeline + /api/inspect 旁路", status: "pending" as const },
    { id: "p3", content: "Phase 3：PG 迁移 + Controller CRUD + 快照编译 + watch/ack 同步", status: "pending" as const },
    { id: "p4", content: "Phase 4：CC/Geo/Bot/Challenge 等 pre_access 模块插件化", status: "pending" as const },
    { id: "p5", content: "Phase 5：Console（站点/规则/日志）基于 @nerve/ui", status: "pending" as const },
    { id: "p6", content: "Phase 6：RBAC、策略预演、事件研判、可观测", status: "pending" as const },
    { id: "p7", content: "Phase 7：Compose + Helm + smoke + 生产 Runbook", status: "pending" as const },
  ];
  const planMode: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.planMode,
    list: {
      prompt: "【Demo】Plan 模式：Questions → Answer → Review Plan → Build → TO-DOs",
      status: "completed",
      createdAtMs: t(25 * 60_000),
      mode: "plan",
      turnCount: 2,
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.planMode,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.planMode, "【Demo】Plan 模式：Questions → Answer → Review Plan → Build → TO-DOs", {
            createdAtMs: t(25 * 60_000),
            mode: "plan",
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "questionsProposed",
              callId: "q-1",
              prompt: wafQuestionsPrompt,
              options: [
                { id: "A", label: "在本机/测试环境把现有 WAF 跑起来（编译 + 数据库 + 启动 + 验证）" },
                { id: "B", label: "用 Docker Compose 一键部署 WAF 栈" },
                { id: "C", label: "生产/K8s/Helm 部署方案" },
                { id: "D", label: "在现有 WAF 上开发新功能或改 bug（我会补充具体需求）" },
                { id: "E", label: "从零新建一个 WAF 产品/模块（与现有 Nerve WAF 不同）" },
                { id: "F", label: "了解 WAF 架构与代码结构，暂不改代码" },
                { id: "G", label: "其它（我会在下一条消息说明）" },
              ],
              allowCustom: true,
            }),
            ev({ kind: "status", status: "awaiting" }),
            ev({
              kind: "questionsResolved",
              callId: "q-1",
              skipped: false,
              answer: "在现有 WAF 上开发新功能或改 bug（我会补充具体需求）",
            }),
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "reasoning", text: "Explored 6 files, 1 search" }),
            ev({
              kind: "toolStarted",
              callId: "rg",
              toolName: "builtin:grep",
              argumentsJson: JSON.stringify({ pattern: "InspectVerdict", path: "Nerve-waf" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "rg", ok: true, output: "hits", outputBytes: 40, durationMs: 55 }),
            ev({ kind: "delta", text: wafAnswerText }),
            ev({ kind: "reasoning", text: "Creating plan" }),
            ev({ kind: "planProposed", callId: "plan-1", planMarkdown, planPath: "docs/dev-plan-phase-map.md" }),
            // 计划就是终点：Run 到这里 ended，不发 planResolved、不预置 todo。
            ev({ kind: "status", status: "completed" }),
          ],
        },
        {
          meta: meta(
            WORKBENCH_DEMO_IDS.planModeBuild,
            "The user approved the following plan. Execute it now step by step, verifying as you go; report deviations from the plan explicitly.",
            { parentRunId: WORKBENCH_DEMO_IDS.planMode, createdAtMs: t(25 * 60_000) + 60_000 },
          ),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "todosUpdated", todos: planTodos }),
            ev({
              kind: "toolStarted",
              callId: "wf",
              toolName: "builtin:write_file",
              argumentsJson: JSON.stringify({ path: "docs/dev-plan-phase-map.md", content: planMarkdown }),
              preview: [
                "--- /dev/null",
                "+++ b/docs/dev-plan-phase-map.md",
                "@@ -0,0 +1,8 @@",
                "+# WAF 开发计划",
                "+",
                "+## Plan",
                "+",
                "+1. Phase 0：定边界、InspectVerdict/WafEdgeSnapshot 契约、OpenAPI 骨架",
                "+2. Phase 1：Agent 反代 + 路由 + health + 本地快照 + block 响应",
                "+3. Phase 2：normalize + CRS/core + InspectPipeline + /api/inspect 旁路",
                "+4. Phase 3：PG 迁移 + Controller CRUD + 快照编译 + watch/ack 同步",
              ].join("\n"),
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "wf", ok: true, output: "ok", outputBytes: planMarkdown.length, durationMs: 30 }),
            ev({
              kind: "filesChanged",
              checkpointId: "cp-plan-build",
              isSummary: false,
              files: [{ path: "docs/dev-plan-phase-map.md", kind: "created", addedLines: 12, removedLines: 0, previousPath: "" }],
            }),
            ev({ kind: "delta", text: "Build 完成：已**新建** `docs/dev-plan-phase-map.md`（全绿 diff）并创建 8 条 To-dos。\n" }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const subagentTasks: Array<{ childId: string; task: string; kind: DemoFileOpKind; label: string }> = [
    {
      childId: WORKBENCH_DEMO_IDS.subagentChildInsert,
      task: "子任务 A：在 demo/hello.ts 顶部插入 3 行模块注释",
      kind: "insert",
      label: "插入 +3 行",
    },
    {
      childId: WORKBENCH_DEMO_IDS.subagentChildInline,
      task: "子任务 B：行内修改 demo/hello.ts 的 greet 返回值文案",
      kind: "inlineHello",
      label: "行内改字",
    },
    {
      childId: WORKBENCH_DEMO_IDS.subagentChildDelete,
      task: "子任务 C：删除 demo/styles.css 中 padding / border-radius 两行",
      kind: "delete",
      label: "删行 −2",
    },
    {
      childId: WORKBENCH_DEMO_IDS.subagentChildCreate,
      task: "子任务 D：新建 demo/utils.ts 工具文件",
      kind: "create",
      label: "新建文件",
    },
  ];
  const subagent: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.subagent,
    list: {
      prompt: "【Demo】子任务：文件操作全景（4 × Subagent）",
      status: "completed",
      createdAtMs: t(40 * 60_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.subagent,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.subagent, "【Demo】子任务：文件操作全景（4 × Subagent）", {
            createdAtMs: t(40 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "reasoning",
              text: "把四种文件变更各委派给一个子 agent；主会话只汇总，展开子卡片可见完整 diff。",
            }),
            ...subagentTasks.flatMap((st) => [
              ev({
                kind: "subagentStarted",
                childRunId: st.childId,
                task: st.task,
                subagentKind: "generalPurpose",
              }),
              ev({
                kind: "subagentFinished",
                childRunId: st.childId,
                status: "completed",
                summaryLen: 96,
              }),
            ]),
            ev({
              kind: "delta",
              text: "四个子任务均完成：插入 / 行内改 / 删行 / 新建 — 点击各 Subagent 卡片查看变更时间线。\n",
            }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
    subagentReplays: subagentTasks.map((st, idx) => ({
      childRunId: st.childId,
      finalize: true,
      events: [
        ev({ kind: "status", status: "executing" }),
        ev({ kind: "reasoning", text: `子 agent ${idx + 1}/4：${st.label}` }),
        ...demoFileOpEvents(ev, st.kind, `sub-${idx}`, { readFirst: st.kind === "insert" || st.kind === "delete" }),
        ev({ kind: "delta", text: `${st.label} 完成。\n` }),
        ev({ kind: "status", status: "completed" }),
      ],
    })),
  };

  resetSeq();
  const multitaskRoot = WORKBENCH_DEMO_IDS.multitask;
  const multitaskBranches: Array<{
    runId: string;
    title: string;
    opKind: DemoFileOpKind;
    prefix: string;
    finalize: boolean;
    offsetMs: number;
  }> = [
    {
      runId: WORKBENCH_DEMO_IDS.multitaskBranchA,
      title: "并行 A：hello.ts 插入 +3 行",
      opKind: "insert",
      prefix: "br-a",
      finalize: true,
      offsetMs: 0,
    },
    {
      runId: WORKBENCH_DEMO_IDS.multitaskBranchB,
      title: "并行 B：README.md 行内改标题",
      opKind: "inlineReadme",
      prefix: "br-b",
      finalize: true,
      offsetMs: 500,
    },
    {
      runId: WORKBENCH_DEMO_IDS.multitaskBranchC,
      title: "并行 C：styles.css 删行 −2",
      opKind: "delete",
      prefix: "br-c",
      finalize: true,
      offsetMs: 1000,
    },
    {
      runId: WORKBENCH_DEMO_IDS.multitaskBranchD,
      title: "并行 D：新建 demo/utils.ts",
      opKind: "create",
      prefix: "br-d",
      finalize: false,
      offsetMs: 1500,
    },
  ];
  const multitask: DemoScenario = {
    id: multitaskRoot,
    list: {
      prompt: "【Demo】多任务并行：四种文件操作（Multitask）",
      status: "executing",
      createdAtMs: t(5 * 60_000),
      mode: "auto",
      turnCount: 1 + multitaskBranches.length,
    },
    bundle: {
      sessionRootRunId: multitaskRoot,
      turns: [
        {
          meta: meta(multitaskRoot, "【Demo】多任务并行：四种文件操作（Multitask）", { createdAtMs: t(5 * 60_000), replay: false }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "reasoning",
              text: "并行 fork 四个分支，各演示一种文件变更：插入 / 行内改 / 删行 / 新建。",
            }),
            ev({ kind: "delta", text: "已 fork 四个并行分支，切换时间线查看各分支 diff 卡片。\n" }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
        ...multitaskBranches.map((br) => {
          const branchEvents: RunEvent[] = [ev({ kind: "status", status: "executing" })];
          if (br.finalize) {
            branchEvents.push(
              ...demoFileOpEvents(ev, br.opKind, br.prefix, {
                readFirst: br.opKind === "insert" || br.opKind === "delete" || br.opKind === "inlineReadme",
              }),
              ev({ kind: "delta", text: `${br.title} 完成。\n` }),
              ev({ kind: "status", status: "completed" }),
            );
          } else {
            // Branch D: write_file still running — shows spinning file-change card with diff preview
            branchEvents.push(
              ev({
                kind: "toolStarted",
                callId: `${br.prefix}-wr`,
                toolName: "builtin:write_file",
                argumentsJson: JSON.stringify({ path: "demo/utils.ts", content: DEMO_FILE_OP_DIFFS.utilsContent }),
                preview: DEMO_FILE_OP_DIFFS.create,
                intent: "",
              }),
            );
          }
          return {
            meta: meta(br.runId, br.title, {
              parentRunId: multitaskRoot,
              createdAtMs: t(4 * 60_000 + br.offsetMs),
              replay: false,
            }),
            finalize: br.finalize,
            events: branchEvents,
          };
        }),
      ],
    },
  };

  resetSeq();
  const multiTurnRoot = WORKBENCH_DEMO_IDS.multiTurn;
  const multiTurn: DemoScenario = {
    id: multiTurnRoot,
    list: {
      prompt: "【Demo】多轮对话（同一会话两轮）",
      status: "completed",
      createdAtMs: t(55 * 60_000),
      mode: "auto",
      turnCount: 2,
    },
    bundle: {
      sessionRootRunId: multiTurnRoot,
      turns: [
        {
          meta: meta(multiTurnRoot, "【Demo】多轮对话：第一轮 — 这个项目做什么？", {
            createdAtMs: t(60 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "delta", text: "这是 Workbench 演示空间，文件在 `demo/` 下，用于预览 Laji 交互 UI。\n" }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
        {
          meta: meta(WORKBENCH_DEMO_IDS.multiTurnFollow, "【Demo】多轮对话：第二轮 — 列出 demo 目录", {
            parentRunId: multiTurnRoot,
            createdAtMs: t(55 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "toolStarted",
              callId: "ls",
              toolName: "builtin:grep",
              argumentsJson: JSON.stringify({ pattern: ".", path: "demo", glob: "*" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "ls", ok: true, output: "demo/hello.ts\ndemo/styles.css\ndemo/README.md", outputBytes: 52, durationMs: 40 }),
            ev({ kind: "delta", text: "demo 目录含 hello.ts、styles.css、README.md。\n" }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const failed: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.failed,
    list: {
      prompt: "【Demo】失败场景（模型/工具错误）",
      status: "failed",
      createdAtMs: t(2 * 86_400_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.failed,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.failed, "【Demo】失败场景（模型/工具错误）", {
            createdAtMs: t(2 * 86_400_000),
          }),
          finalize: true,
          streamError: "demo: intentional failure for UI preview",
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({ kind: "reasoning", text: "尝试读取不存在的路径以触发错误卡片。" }),
            ev({
              kind: "toolStarted",
              callId: "bad",
              toolName: "builtin:read_file",
              argumentsJson: JSON.stringify({ path: "demo/missing.ts" }),
              preview: "",
              intent: "",
            }),
            ev({ kind: "toolFinished", callId: "bad", ok: false, output: "ENOENT: demo/missing.ts", outputBytes: 24, durationMs: 12 }),
            ev({ kind: "error", code: "tool_failed", message: "read_file: demo/missing.ts not found" }),
            ev({ kind: "status", status: "failed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const contextCompact: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.contextCompact,
    list: {
      prompt: "【Demo】上下文压缩 + Token 分解",
      status: "completed",
      createdAtMs: t(15 * 60_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.contextCompact,
      turns: [
        {
          meta: meta(WORKBENCH_DEMO_IDS.contextCompact, "【Demo】上下文压缩 + Token 分解", {
            createdAtMs: t(15 * 60_000),
          }),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "contextBreakdown",
              requestPressureTokens: 48_000,
              staticPrefixTokens: 12_000,
              dynamicContextTokens: 8_000,
              historyTokens: 28_000,
              maxContextTokens: 128_000,
              pressureRatio: 0.375,
              estimatedFromProvider: true,
              recentActions: ["read demo/hello.ts", "grep demo"],
            }),
            ev({
              kind: "contextCompacted",
              beforeTokens: 52_000,
              afterTokens: 18_000,
              messagesBefore: 42,
              messagesAfter: 14,
              summarizedByModel: true,
              prunedChars: 0,
              collapsedReads: 0,
              cacheAwareSummary: false,
              compactionId: "",
              strippedImages: 0,
              downsampledImages: 0,
              omittedImagePaths: [],
            }),
            ev({ kind: "delta", text: "上下文已压缩，继续回答。\n" }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  resetSeq();
  const fileChangesCard: DemoScenario = {
    id: WORKBENCH_DEMO_IDS.fileChangesCard,
    list: {
      prompt: "【Demo】Run 结束 · 文件变更卡片（撤销 / 保留 / 审查）",
      status: "completed",
      createdAtMs: t(6 * 60_000),
      mode: "auto",
    },
    bundle: {
      sessionRootRunId: WORKBENCH_DEMO_IDS.fileChangesCard,
      turns: [
        {
          meta: meta(
            WORKBENCH_DEMO_IDS.fileChangesCard,
            "【Demo】Run 结束 · 文件变更卡片（撤销 / 保留 / 审查）",
            { createdAtMs: t(6 * 60_000) },
          ),
          finalize: true,
          events: [
            ev({ kind: "status", status: "executing" }),
            ev({
              kind: "reasoning",
              text: "批量修改 demo 目录下 4 个文件；Run 结束后在底部展示汇总卡片（非 Cursor 风格）。",
            }),
            ...demoAllFileOpEvents(ev, "fc"),
            ev({
              kind: "filesChanged",
              checkpointId: "cp-fc-summary",
              isSummary: true,
              files: [...WORKBENCH_DEMO_FILE_CHANGES_SUMMARY],
            }),
            ev({
              kind: "delta",
              text: [
                "Run 已结束。请在 **Run 底栏上方的文件变更卡片** 中：",
                "- 展开/折叠文件列表",
                "- **全部撤销** / **全部保留** / **审查变更**",
                "- 单行 **撤销** 或点击文件名打开 diff",
                "",
                "（流内仍保留各次 write 的逐文件卡片，汇总卡片仅出现在 Run 末尾。）\n",
              ].join("\n"),
            }),
            ev({ kind: "status", status: "completed" }),
          ],
        },
      ],
    },
  };

  void workspaceRoot;
  return [
    readExplore,
    shellRunning,
    approvalPending,
    editFiles,
    fileChangesCard,
    planMode,
    subagent,
    multitask,
    multiTurn,
    contextCompact,
    failed,
  ];
}

interface DemoScenario {
  id: string;
  list: {
    prompt: string;
    status: RunListEntry["status"];
    createdAtMs: number;
    mode: RunListEntry["mode"];
    turnCount?: number;
  };
  bundle: DemoReplayBundle;
  subagentReplays?: DemoSubagentReplay[];
}

const scenarioCache = new Map<string, DemoScenario[]>();

function scenariosFor(workspaceRoot: string): DemoScenario[] {
  const key = workspaceRoot.replace(/\\/g, "/");
  let list = scenarioCache.get(key);
  if (!list) {
    list = buildScenarios(key, Date.now());
    scenarioCache.set(key, list);
  }
  return list;
}

export function buildWorkbenchDemoRunList(workspaceRoot: string): RunListEntry[] {
  return scenariosFor(workspaceRoot).map((s) => ({
    runId: s.id,
    prompt: s.list.prompt,
    title: runTitle(s.list.prompt),
    status: s.list.status,
    createdAtMs: s.list.createdAtMs,
    parentRunId: null,
    mode: s.list.mode,
    modelId: "openai_compatible/gpt-4o-mini",
    subagent: false,
    workspaceRoot,
    latestRunId: s.list.turnCount && s.list.turnCount > 1 ? s.bundle.turns[s.bundle.turns.length - 1]!.meta.runId : undefined,
    turnCount: s.list.turnCount,
  }));
}

export function getWorkbenchDemoReplay(workspaceRoot: string, runId: string): DemoReplayBundle | null {
  const scenario = scenariosFor(workspaceRoot).find((s) => s.id === runId || s.bundle.sessionRootRunId === runId);
  if (!scenario) {
    for (const s of scenariosFor(workspaceRoot)) {
      if (s.bundle.turns.some((t) => t.meta.runId === runId)) {
        return s.bundle;
      }
    }
    return null;
  }
  return scenario.bundle;
}

export function getWorkbenchDemoSubagentReplay(workspaceRoot: string, childRunId: string): DemoSubagentReplay | null {
  for (const s of scenariosFor(workspaceRoot)) {
    const hit = s.subagentReplays?.find((r) => r.childRunId === childRunId);
    if (hit) return hit;
  }
  return null;
}

export function isWorkbenchDemoSessionRoot(workspaceRoot: string, sessionRootRunId: string): boolean {
  return scenariosFor(workspaceRoot).some((s) => s.id === sessionRootRunId);
}
