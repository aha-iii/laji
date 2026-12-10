import { describe, expect, it } from "vitest";

import type { RunItem } from "../src/shared/model";
import type { RunView } from "../src/shared/model";
import type { StreamTailPiece } from "@laji/ui/run-activity";
import {
  buildPlanPhaseContext,
  deriveLiveRunActionFromItems,
  derivePlanModePhaseLabelKey,
  isExploreBurstActive,
  isExploreGroupPhaseLive,
  trailingExploreGroupKey,
  isPlanPhaseCueSuppressed,
  isPlanWorkflowTimeline,
  planningLiveLabelKey,
  planningLiveCopyKeys,
  PLANNING_LONG_MS,
  PLANNING_SLOW_MS,
  parsePlanBlurb,
  parsePlanDetailMarkdown,
  parsePlanSteps,
  parsePlanTitle,
  resolvePlanBuildState,
  truncatePlanStepPreview,
} from "@laji/ui/run-activity";

function readTool(state: "running" | "ok"): RunItem {
  return {
    kind: "tool",
    id: "tool-c1",
    callId: "c1",
    toolName: "builtin:read_file",
    argumentsJson: '{"path":"demo/hello.ts","offset":1,"limit":20}',
    state,
    output: "",
    outputBytes: 0,
    durationMs: 0,
    startedAtMs: 100,
  };
}

describe("deriveLiveRunActionFromItems", () => {
  it("treats executing-with-no-model-output as waiting for the model, not next-step", () => {
    const items: RunItem[] = [
      {
        kind: "intentRouted",
        id: "ir1",
        requestedSurface: "chat",
        effectiveSurface: "code",
        intent: "",
        tier: 1,
        reasons: ["subagent_inherits_code_surface"],
        suppressRepoTools: false,
      },
    ];
    const action = deriveLiveRunActionFromItems(items, false);
    expect(action?.labelKey).not.toBe("stream.nextStep");
    expect(action?.labelKey).toBe("live.waitingModel");
  });

  it("reports reading while read_file is running even after interim assistant", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "先读取 hello.ts 的前 20 行。" },
      readTool("running"),
    ];
    const action = deriveLiveRunActionFromItems(items, false);
    expect(action?.phase).toBe("reading");
    expect(action?.labelKey).toBe("stream.reading");
  });

  it("hides planning next step while explore tools are still the tail", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "先读取 hello.ts 的前 20 行。" },
      readTool("ok"),
    ];
    expect(deriveLiveRunActionFromItems(items, false)).toBeNull();
  });

  it("shows planning next step after a non-explore tool finishes", () => {
    const items: RunItem[] = [
      {
        kind: "tool",
        id: "tool-sh",
        callId: "c2",
        toolName: "builtin:run_terminal",
        argumentsJson: '{"command":"ls"}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 200,
      },
    ];
    const action = deriveLiveRunActionFromItems(items, false);
    expect(action?.phase).toBe("planning");
    expect(action?.labelKey).toBe("live.waitingModel");
  });

  it("hides planning when the model already delivered a text-only assistant reply", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "我叫 Laji，是这个仓库里的自主软件工程助手。" },
    ];
    expect(deriveLiveRunActionFromItems(items, false)).toBeNull();
  });

  it("keeps reasoning live action while reasoning is the tail item", () => {
    const items: RunItem[] = [
      readTool("ok"),
      { kind: "reasoning", id: "r1", text: "weighing options", startedAtMs: 0 },
    ];
    const action = deriveLiveRunActionFromItems(items, false);
    expect(action?.phase).toBe("reasoning");
  });
});

describe("isExploreBurstActive", () => {
  it("is true while the tail is a finished read/search tool during a live run", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "先读几个关键文件。" },
      readTool("ok"),
    ];
    expect(isExploreBurstActive(items, true, false)).toBe(true);
  });

  it("stays true when toolResultPruned follows a finished read", () => {
    const items: RunItem[] = [
      readTool("ok"),
      {
        kind: "toolResultPruned",
        id: "pruned-1",
        callId: "c1",
        charsBefore: 8000,
        charsAfter: 1200,
        originalHash: "abc",
      },
    ];
    expect(isExploreBurstActive(items, true, false)).toBe(true);
  });

  it("is false while the model is thinking again after finished explore tools", () => {
    expect(
      isExploreBurstActive(
        [
          readTool("ok"),
          { kind: "reasoning", id: "r1", text: "读取完成，先确认渲染路径。", startedAtMs: 120 },
        ],
        true,
        false,
      ),
    ).toBe(false);
  });

  it("is false once the assistant conclusion follows finished explore tools", () => {
    expect(
      isExploreBurstActive(
        [
          readTool("ok"),
          { kind: "assistant", id: "a2", text: "结论：对象是 DSAI_CASE。" },
        ],
        true,
        false,
      ),
    ).toBe(false);
  });

  it("is false after a text-only assistant reply or non-explore tail tool", () => {
    expect(
      isExploreBurstActive(
        [{ kind: "assistant", id: "a1", text: "结论如下。" }],
        true,
        false,
      ),
    ).toBe(false);
    expect(
      isExploreBurstActive(
        [
          readTool("ok"),
          {
            kind: "tool",
            id: "tool-sh",
            callId: "c2",
            toolName: "builtin:run_terminal",
            argumentsJson: '{"command":"ls"}',
            state: "running",
            output: "",
            outputBytes: 0,
            durationMs: 0,
            startedAtMs: 200,
          },
        ],
        true,
        false,
      ),
    ).toBe(false);
  });
});

describe("trailingExploreGroupKey", () => {
  const explore = (key: string): StreamTailPiece => ({
    kind: "block",
    block: {
      kind: "file-explore",
      key,
      readCount: 1,
      searchCount: 0,
      paths: ["crates/laji-model/src/lib.rs"],
      hasRead: true,
      hasWrite: false,
      live: false,
      lines: [],
    },
  });
  const think = (key: string): StreamTailPiece => ({
    kind: "block",
    block: {
      kind: "line",
      line: { key, kind: "reasoning", words: 6, text: "读取完成，先确认渲染路径。", live: true },
    },
  });
  const delegate: StreamTailPiece = { kind: "delegate" };

  it("returns the key while the explore group is the last thing rendered", () => {
    expect(trailingExploreGroupKey([think("t1"), explore("explore-1")], true, false)).toBe("explore-1");
  });

  it("returns null once a Think row is rendered below the group", () => {
    expect(trailingExploreGroupKey([explore("explore-1"), think("t2")], true, false)).toBeNull();
  });

  it("returns null for an earlier group when a later group is the tail", () => {
    const pieces = [explore("explore-1"), think("t1"), explore("explore-2")];
    expect(trailingExploreGroupKey(pieces, true, false)).toBe("explore-2");
  });

  it("returns null when a delegate section or nothing is last", () => {
    expect(trailingExploreGroupKey([explore("explore-1"), delegate], true, false)).toBeNull();
    expect(trailingExploreGroupKey([], true, false)).toBeNull();
  });

  it("returns null for a terminal run or a run that is not live", () => {
    expect(trailingExploreGroupKey([explore("explore-1")], true, true)).toBeNull();
    expect(trailingExploreGroupKey([explore("explore-1")], false, false)).toBeNull();
  });

  /**
   * 截图回归：run 尾部本来就是一个已结束的 read（突发为真），旧的「本段最后一个 explore 组」
   * 判据会让上面那个组头在 Think 行和 Todos 面板都已经渲染的情况下继续挂「探索中…」。
   */
  it("keeps the group static once a Think row is rendered below it", () => {
    const burst = isExploreBurstActive(
      [{ kind: "tool", state: "ok", toolName: "builtin:read_file" } as unknown as RunItem],
      true,
      false,
    );
    expect(burst).toBe(true);
    expect(isExploreGroupPhaseLive(burst, trailingExploreGroupKey([explore("ex-1"), think("t-1")], true, false), "ex-1")).toBe(
      false,
    );
  });

  it("keeps the group head live while it is the feed tail of an explore burst", () => {
    const burst = isExploreBurstActive(
      [{ kind: "tool", state: "ok", toolName: "builtin:grep" } as unknown as RunItem],
      true,
      false,
    );
    expect(isExploreGroupPhaseLive(burst, trailingExploreGroupKey([think("t-1"), explore("ex-1")], true, false), "ex-1")).toBe(
      true,
    );
  });
});

describe("parsePlanSteps", () => {
  it("prefers checkboxes under ## Plan", () => {
    const md = "## Plan\nIntro prose\n\n- [ ] edit a.rs\n- [ ] run tests";
    expect(parsePlanSteps(md)).toEqual(["edit a.rs", "run tests"]);
  });

  it("parses numbered steps in plan section with a single item", () => {
    const md = "## Plan\n\n4. 新增 REST 接口\n5. 补测试";
    expect(parsePlanSteps(md)).toEqual(["新增 REST 接口", "补测试"]);
  });

  it("ignores confirmation tail after executable steps", () => {
    const md =
      "## Plan\n\n- [ ] edit handler\n\n## 需要你确认的点\n请回复确认后再执行。";
    expect(parsePlanSteps(md)).toEqual(["edit handler"]);
  });

  it("parses chinese numbered sections", () => {
    const md = "## Plan\n\n一、改接口\n二、补测试";
    expect(parsePlanSteps(md)).toEqual(["改接口", "补测试"]);
  });
});

describe("parsePlanDetailMarkdown", () => {
  it("keeps detailed sections and drops checkbox todos only", () => {
    const md = `## Plan

# API 改造

短摘要。

### 方案
- @GetMapping detail
1. 先改 Controller

- [ ] edit handler
- [ ] run tests`;
    const detail = parsePlanDetailMarkdown(md);
    expect(detail).toContain("@GetMapping detail");
    expect(detail).toContain("先改 Controller");
    expect(detail).toContain("### 方案");
    expect(detail).not.toContain("edit handler");
  });
});

describe("parsePlanTitle", () => {
  it("uses ### subheading under ## Plan", () => {
    const md = "## Plan\n\n### 新增联系人详情接口\n\n- [ ] 改 Controller\n- [ ] 补测试";
    expect(parsePlanTitle(md)).toBe("新增联系人详情接口");
  });

  it("falls back to the first todo when there is no prose title", () => {
    const md = "## Plan\n\n- [ ] 改 ContactController\n- [ ] 补集成测试";
    expect(parsePlanTitle(md)).toBe("改 ContactController");
  });
});

describe("parsePlanBlurb", () => {
  it("summarizes remaining todos when prose is absent", () => {
    const md = "## Plan\n\n- [ ] 改 ContactController\n- [ ] 补集成测试\n- [ ] 更新文档";
    expect(parsePlanBlurb(md)).toBe("补集成测试 · 更新文档");
  });

  it("uses only the short summary, not detailed sections", () => {
    const md = `## Plan

# 新增联系人接口

GET 路由 + 租户鉴权；仅改 module1。

### 方案
改 ContactController 与 QueryService，补集成测试。

- [ ] 改 Controller
- [ ] 补测试`;
    expect(parsePlanTitle(md)).toBe("新增联系人接口");
    expect(parsePlanBlurb(md)).toBe("GET 路由 + 租户鉴权；仅改 module1。");
  });

  it("keeps intro prose separate from todo fallback", () => {
    const md = "## Plan\nIntro prose\n\n- [ ] edit a.rs\n- [ ] run tests";
    expect(parsePlanTitle(md)).toBe("Intro prose");
    expect(parsePlanBlurb(md)).toBe("edit a.rs · run tests");
  });
});

describe("truncatePlanStepPreview", () => {
  it("collapses whitespace and truncates long steps", () => {
    const long = "a".repeat(80);
    expect(truncatePlanStepPreview(long, 72).endsWith("…")).toBe(true);
    expect(truncatePlanStepPreview("line one\nline two")).toBe("line one line two");
  });
});

describe("resolvePlanBuildState", () => {
  it("uses continuation run todos after plan build", () => {
    const agentRun = {
      runId: "agent-run",
      status: "completed",
      mode: "auto",
      parentRunId: null,
      todos: [],
      items: [],
    } as RunView;
    const planRun = {
      runId: "plan-run",
      status: "completed",
      mode: "plan",
      parentRunId: "agent-run",
      todos: [],
      items: [
        {
          kind: "plan",
          id: "p1",
          callId: "c1",
          planMarkdown: "# Demo\n\n- [ ] Step A\n- [ ] Step B",
          decision: "approved",
          continuationRunId: "exec-run",
        },
      ],
    } as RunView;
    const execRun = {
      runId: "exec-run",
      status: "executing",
      parentRunId: "plan-run",
      todos: [{ id: "t1", content: "Step A", status: "in_progress" }],
      items: [],
    } as RunView;
    const state = resolvePlanBuildState(planRun, [agentRun, planRun, execRun]);
    expect(state?.todos).toHaveLength(1);
    expect(state?.todos[0]?.status).toBe("in_progress");
    expect(state?.terminal).toBe(false);
  });

  it("seeds todos from plan steps until continuation emits update_todos", () => {
    const agentRun = {
      runId: "agent-run",
      status: "completed",
      mode: "auto",
      parentRunId: null,
      todos: [],
      items: [],
    } as RunView;
    const planRun = {
      runId: "plan-run",
      status: "completed",
      mode: "plan",
      parentRunId: "agent-run",
      todos: [],
      items: [
        {
          kind: "plan",
          id: "p1",
          callId: "c1",
          planMarkdown: "# Demo\n\n- [ ] Step A\n- [ ] Step B",
          decision: "approved",
          continuationRunId: "exec-run",
        },
      ],
    } as RunView;
    const execRun = {
      runId: "exec-run",
      status: "executing",
      parentRunId: "plan-run",
      todos: [],
      items: [],
    } as RunView;
    const state = resolvePlanBuildState(planRun, [agentRun, planRun, execRun]);
    expect(state?.todos).toHaveLength(2);
    expect(state?.todos[0]?.content).toBe("Step A");
  });

  it("seeds todos for composer Plan mode (same run after approve)", () => {
    const planRun = {
      runId: "plan-run",
      status: "executing",
      mode: "plan",
      parentRunId: null,
      todos: [],
      items: [
        {
          kind: "plan",
          id: "p1",
          callId: "c1",
          planMarkdown: "# Trip\n\n## Plan\n1. Step A\n2. Step B",
          decision: "approved",
          continuationRunId: null,
        },
      ],
    } as RunView;
    const state = resolvePlanBuildState(planRun, [planRun]);
    expect(state?.todos).toHaveLength(2);
    expect(state?.todos[0]?.content).toBe("Step A");
    expect(state?.terminal).toBe(false);
  });

  it("seeds todos after approve when run mode switched to auto", () => {
    const planRun = {
      runId: "plan-run",
      status: "executing",
      mode: "auto",
      parentRunId: null,
      todos: [],
      items: [
        {
          kind: "plan",
          id: "p1",
          callId: "c1",
          planMarkdown: "# Trip\n\n- [ ] Step A\n- [ ] Step B",
          decision: "approved",
          continuationRunId: null,
        },
      ],
    } as RunView;
    const state = resolvePlanBuildState(planRun, [planRun]);
    expect(state).not.toBeNull();
    expect(state?.todos).toHaveLength(2);
    expect(state?.title).toBe("Trip");
  });
});

describe("planningLiveLabelKey", () => {
  it("escalates slow labels by elapsed time", () => {
    expect(planningLiveLabelKey(0)).toBe("live.waitingModel");
    expect(planningLiveLabelKey(PLANNING_SLOW_MS)).toBe("live.waitingModelSlow");
    expect(planningLiveLabelKey(PLANNING_LONG_MS)).toBe("live.waitingModelLong");
  });
});

describe("planningLiveCopyKeys", () => {
  it("keeps the Next title fixed and puts slow copy in meta", () => {
    expect(planningLiveCopyKeys("live.waitingModel")).toEqual({
      nameKey: "live.waitingModel",
      metaKey: null,
    });
    expect(planningLiveCopyKeys("live.waitingModelSlow")).toEqual({
      nameKey: "live.waitingModel",
      metaKey: "live.waitingModelSlowMeta",
    });
    expect(planningLiveCopyKeys("live.waitingModelLong")).toEqual({
      nameKey: "live.waitingModel",
      metaKey: "live.waitingModelLongMeta",
    });
  });
});

describe("isPlanWorkflowTimeline", () => {
  it("is false for ordinary tool-only runs", () => {
    expect(
      isPlanWorkflowTimeline([
        {
          kind: "tool",
          id: "t1",
          callId: "c1",
          toolName: "builtin:write_file",
          argumentsJson: "{}",
          state: "ok",
          output: "",
          outputBytes: 0,
          durationMs: 1,
          startedAtMs: 0,
        },
      ]),
    ).toBe(false);
  });

  it("is true when questions appear on the timeline", () => {
    expect(
      isPlanWorkflowTimeline([
        {
          kind: "questions",
          id: "q1",
          callId: "c1",
          prompt: "P",
          options: [{ id: "a", label: "A" }],
          allowCustom: false,
          decision: "answered",
          answer: "A",
        },
      ]),
    ).toBe(true);
  });
});

describe("derivePlanModePhaseLabelKey", () => {
  it("prefers clarifying while ask_questions is running", () => {
    const ctx = buildPlanPhaseContext([
      {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "builtin:ask_questions",
        argumentsJson: "{}",
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 0,
      },
    ]);
    expect(derivePlanModePhaseLabelKey(ctx)).toBe("stream.planPhase.clarifying");
  });

  it("shows drafting after questions are resolved and before plan is proposed", () => {
    const ctx = buildPlanPhaseContext([
      {
        kind: "questions",
        id: "q1",
        callId: "c1",
        prompt: "Pick one",
        options: [{ id: "a", label: "A" }],
        allowCustom: false,
        decision: "answered",
        answer: "A",
      },
    ]);
    expect(derivePlanModePhaseLabelKey(ctx)).toBe("stream.planPhase.drafting");
  });

  it("shows creating todos while update_todos is running", () => {
    const ctx = buildPlanPhaseContext([
      {
        kind: "tool",
        id: "t2",
        callId: "c2",
        toolName: "builtin:update_todos",
        argumentsJson: '{"todos":[]}',
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 0,
      },
    ]);
    expect(derivePlanModePhaseLabelKey(ctx)).toBe("stream.planPhase.creatingTodos");
  });
});

describe("isPlanPhaseCueSuppressed", () => {
  it("suppresses while reasoning is the timeline tail", () => {
    const items = [
      {
        kind: "questions" as const,
        id: "q1",
        callId: "c1",
        prompt: "P",
        options: [{ id: "a", label: "A" }],
        allowCustom: false,
        decision: "answered" as const,
        answer: "A",
      },
      { kind: "reasoning" as const, id: "r1", text: "Still thinking…" },
    ];
    expect(isPlanPhaseCueSuppressed(items, false, null)).toBe(true);
    expect(isPlanPhaseCueSuppressed(items, false, { phase: "planning", labelKey: "live.waitingModel" })).toBe(true);
  });

  it("suppresses while assistant prose is streaming at the tail", () => {
    const items = [
      { kind: "assistant" as const, id: "a1", text: "Draft plan section…" },
    ];
    expect(isPlanPhaseCueSuppressed(items, false, null)).toBe(true);
  });

  it("allows plan phase cue after tools when waiting for model", () => {
    const items = [
      {
        kind: "tool" as const,
        id: "t1",
        callId: "c1",
        toolName: "builtin:grep",
        argumentsJson: "{}",
        state: "ok" as const,
        output: "ok",
        outputBytes: 2,
        durationMs: 1,
        startedAtMs: 0,
      },
    ];
    expect(isPlanPhaseCueSuppressed(items, false, { phase: "planning", labelKey: "live.waitingModel" })).toBe(false);
  });
});
