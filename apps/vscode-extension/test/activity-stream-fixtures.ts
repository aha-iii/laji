/**
 * Cursor activity-stream fixtures: reusable run items + manual QA prompts.
 * Auto mode + Cursor skin; one scenario per run.
 */
import type { RunItem, ToolItem } from "../src/shared/model";

type ToolState = ToolItem["state"];

function toolBase(
  id: string,
  toolName: string,
  argumentsJson: string,
  state: ToolState,
  startedAtMs: number,
  extra: Partial<ToolItem> = {},
): ToolItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName,
    argumentsJson,
    state,
    output: extra.output ?? "",
    outputBytes: extra.outputBytes ?? (extra.output?.length ?? 0),
    durationMs: extra.durationMs ?? (state === "running" ? 0 : 120),
    startedAtMs,
    ...extra,
  };
}

export function readTool(
  id: string,
  path: string,
  opts: { offset?: number; limit?: number; startedAtMs?: number; state?: ToolState; output?: string } = {},
): ToolItem {
  const { offset, limit, startedAtMs = 0, state = "ok", output = "" } = opts;
  const args: Record<string, unknown> = { path: `/proj/${path}` };
  if (offset !== undefined) args.offset = offset;
  if (limit !== undefined) args.limit = limit;
  return toolBase(id, "builtin:read_file", JSON.stringify(args), state, startedAtMs, { output });
}

export function grepTool(id: string, pattern: string, startedAtMs = 0, state: ToolState = "ok"): ToolItem {
  return toolBase(id, "builtin:grep", JSON.stringify({ pattern, path: "src" }), state, startedAtMs);
}

export function shellTool(
  id: string,
  command: string,
  opts: {
    startedAtMs?: number;
    state?: ToolState;
    output?: string;
    description?: string;
  } = {},
): ToolItem {
  const { startedAtMs = 0, state = "ok", output = "", description = "Run tests" } = opts;
  return toolBase(
    id,
    "builtin:run_terminal",
    JSON.stringify({ command, description }),
    state,
    startedAtMs,
    { output, outputBytes: output.length },
  );
}

export function writeTool(
  id: string,
  path: string,
  opts: { startedAtMs?: number; state?: ToolState; content?: string; preview?: string } = {},
): ToolItem {
  const { startedAtMs = 0, state = "ok", content = "// patched\n", preview } = opts;
  const args = { path: `/proj/${path}`, content };
  const argumentsJson = JSON.stringify(args);
  const extra: Partial<ToolItem> = {};
  if (state === "awaiting" && preview) {
    extra.approval = {
      callId: id,
      toolName: "builtin:write_file",
      argumentsJson,
      reason: "write requires approval",
      preview,
      decision: "pending",
    };
  } else if (preview) {
    extra.output = preview;
    extra.outputBytes = preview.length;
  }
  return toolBase(id, "builtin:write_file", argumentsJson, state, startedAtMs, extra);
}

/** Manual QA prompts (Desktop · Cursor skin · Auto). */
export const MANUAL_SCENARIOS = {
  read: "请读取 webview/src/components/ActivityStreamFeed.tsx 第 1-120 行，并读取 webview/src/ui-styles.css 第 668-720 行，用一句话说明各自职责。",
  readMulti:
    "依次读取 webview/src/activity-stream-pipeline.ts、activity-stream-group.ts、stream-tool-labels.ts，各用一句话概括文件职责。",
  shell: "在仓库根目录执行 npm test（或 echo step-1 && sleep 2 && echo done），把终端输出简要总结给我。",
  shellOnly: "只执行 echo hello-nerve && sleep 3 && echo done，不要读文件或改代码，把终端输出贴给我。",
  edit: "在 webview/src/stream-tool-labels.ts 顶部增加一行注释说明 exploreStepView 的用途，保存后告诉我改了什么。",
  editPatch:
    "读取 webview/src/exploreStepLine.tsx，在 ExploreStepLine 组件上方加一行 JSDoc 说明 running 波浪态，然后保存。",
  combined:
    "先读取 webview/src/activity-stream-pipeline.ts，再运行 npm test -- --run cursor-activity-stream，最后给 stream-tool-labels.ts 补一行 rustdoc 风格注释。",
  /** Full E2E: read (range) → read → grep → shell → edit — one paste for Desktop manual QA. */
  full: [
    "请按顺序执行，不要跳步，每步完成后再做下一步：",
    "",
    "1. 读取 webview/src/components/ActivityStreamFeed.tsx 第 1-120 行",
    "2. 读取 webview/src/ui-styles.css 第 668-720 行",
    "3. 在 webview/src 下 grep 搜索 flatExplore",
    "4. 在本目录执行：npm test -- --run cursor-activity-stream",
    "5. 读取 webview/src/stream-tool-labels.ts 前 40 行后，在文件顶部增加一行注释说明 exploreStepView 的用途并保存",
    "",
    "全部完成后，用三句话分别总结：ActivityStreamFeed 职责、测试是否通过、你改了什么。",
  ].join("\n"),
} as const;

/** Read-only: thought → multi read → grep. */
export function scenarioReadOnly(): RunItem[] {
  return [
    { kind: "reasoning", id: "r1", text: "scan modules", startedAtMs: 0 },
    readTool("t-read-1", "activity-stream-pipeline.ts", { startedAtMs: 1_000 }),
    readTool("t-read-2", "activity-stream-group.ts", { startedAtMs: 2_500 }),
    readTool("t-read-3", "stream-tool-labels.ts", { startedAtMs: 4_000 }),
    grepTool("t-grep-1", "flatExplore", 5_500),
    { kind: "assistant", id: "a1", text: "Pipeline builds blocks; group shapes rows; labels format explore steps." },
  ];
}

/** Shell-only: thought → terminal (no file reads). */
export function scenarioShellOnly(now = 15_000): { items: RunItem[]; now: number } {
  return {
    now,
    items: [
      { kind: "reasoning", id: "r1", text: "run smoke", startedAtMs: 0 },
      shellTool("t-sh-1", "echo hello-nerve && sleep 2 && echo done", {
        startedAtMs: 2_000,
        state: "running",
        output: "hello-nerve\n",
        description: "Smoke echo",
      }),
    ],
  };
}

/** Edit-only: thought → read target → write (completed). */
export function scenarioEditOnly(): RunItem[] {
  return scenarioEditDone();
}

/** Write awaiting approval (approval card, not file-change card). */
export function scenarioEditAwaiting(): RunItem[] {
  const preview = "@@ -1,2 +1,3 @@\n+/** Pending approval. */\n";
  return [
    { kind: "reasoning", id: "r1", text: "propose patch", startedAtMs: 0 },
    readTool("t-read-1", "stream-tool-labels.ts", { startedAtMs: 1_000 }),
    writeTool("t-w-1", "stream-tool-labels.ts", {
      startedAtMs: 5_000,
      state: "awaiting",
      preview,
      content: "/** Pending approval. */\n",
    }),
  ];
}

/** Thought → read → grep (completed explore steps). */
export function scenarioReadExplore(): RunItem[] {
  return [
    { kind: "reasoning", id: "r1", text: "scan targets", startedAtMs: 0 },
    readTool("t-read-1", "ActivityStreamFeed.tsx", { offset: 1, limit: 120, startedAtMs: 2_000 }),
    readTool("t-read-2", "ui-styles.css", { offset: 668, limit: 52, startedAtMs: 3_500 }),
    grepTool("t-grep-1", "flatExplore", 5_000),
    { kind: "assistant", id: "a1", text: "ActivityStreamFeed builds the stream; ui-styles.css styles it." },
  ];
}

/** Mid-run: first read done, second read still running. */
export function scenarioReadInProgress(now = 8_000): { items: RunItem[]; now: number } {
  return {
    now,
    items: [
      { kind: "reasoning", id: "r1", text: "reading", startedAtMs: 0 },
      readTool("t-read-1", "ActivityStreamFeed.tsx", { startedAtMs: 1_000 }),
      readTool("t-read-2", "ui-styles.css", { startedAtMs: 6_000, state: "running" }),
    ],
  };
}

/** Shell running with partial output. */
export function scenarioShellRunning(now = 12_000): { items: RunItem[]; now: number } {
  return {
    now,
    items: [
      { kind: "reasoning", id: "r1", text: "run tests", startedAtMs: 0 },
      readTool("t-read-1", "package.json", { startedAtMs: 1_000 }),
      shellTool("t-sh-1", "npm test -- --run cursor-activity-stream", {
        startedAtMs: 5_000,
        state: "running",
        output: "> vitest run\n\n RUN  v2.1.9\n",
      }),
    ],
  };
}

/** Shell completed after read. */
export function scenarioShellDone(): RunItem[] {
  return [
    { kind: "reasoning", id: "r1", text: "run tests", startedAtMs: 0 },
    readTool("t-read-1", "package.json", { startedAtMs: 1_000 }),
    shellTool("t-sh-1", "npm test -- --run cursor-activity-stream", {
      startedAtMs: 5_000,
      output: "Tests  59 passed (59)\n",
    }),
    { kind: "assistant", id: "a1", text: "All stream tests passed." },
  ];
}

/** Write in progress (file change card, no diff body yet). */
export function scenarioEditRunning(now = 9_000): { items: RunItem[]; now: number } {
  return {
    now,
    items: [
      { kind: "reasoning", id: "r1", text: "patch labels", startedAtMs: 0 },
      readTool("t-read-1", "stream-tool-labels.ts", { startedAtMs: 1_000 }),
      writeTool("t-w-1", "stream-tool-labels.ts", {
        startedAtMs: 7_000,
        state: "running",
        content: "/** Explore step view for Cursor timeline. */\n",
      }),
    ],
  };
}

/** Write completed with diff preview. */
export function scenarioEditDone(): RunItem[] {
  const preview = "@@ -1,3 +1,4 @@\n+/** Explore step view for Cursor timeline. */\n import ...";
  return [
    { kind: "reasoning", id: "r1", text: "patch labels", startedAtMs: 0 },
    readTool("t-read-1", "stream-tool-labels.ts", { startedAtMs: 1_000 }),
    writeTool("t-w-1", "stream-tool-labels.ts", {
      startedAtMs: 7_000,
      preview,
      content: "/** Explore step view for Cursor timeline. */\n",
    }),
    { kind: "assistant", id: "a1", text: "Added module comment." },
  ];
}

/** Full pass: read → shell → edit (all completed). */
export function scenarioReadShellEdit(): RunItem[] {
  return [
    { kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 },
    readTool("t-read-1", "activity-stream-pipeline.ts", { startedAtMs: 1_000 }),
    shellTool("t-sh-1", "npm test", { startedAtMs: 4_000, output: "ok\n" }),
    writeTool("t-w-1", "stream-tool-labels.ts", {
      startedAtMs: 8_000,
      preview: "@@\n+// cursor explore view\n",
    }),
    { kind: "assistant", id: "a1", text: "Done." },
  ];
}
