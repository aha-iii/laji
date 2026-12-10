import { describe, expect, it } from "vitest";

import {
  attachRunUsageFallback,
  buildToModelStep,
  classifyModelRequestMessages,
  extractModelResponseMeta,
  mergeTimelinesWithModelInteractions,
  mergeToModelPlaceholderSteps,
  mergeToModelSteps,
  parseModelInteractionJsonl,
  sessionModelLogBasename,
} from "@laji/ui/model-interaction-log";
import type { InspectorStep } from "@laji/ui/session-inspector-model";

describe("model-interaction-log", () => {
  it("sanitizes session log basename like Rust", () => {
    expect(sessionModelLogBasename("run-abc_1")).toBe("run-abc_1.jsonl");
    expect(sessionModelLogBasename("a/b:c")).toBe("a_b_c.jsonl");
    expect(sessionModelLogBasename("")).toBe("_orphan.jsonl");
  });

  it("classifies static, dynamic, history, and media", () => {
    const grouped = classifyModelRequestMessages([
      { role: "system", content: "rules" },
      { role: "user", content: "[Context]\nrepo map" },
      { role: "user", content: "fix bug" },
      {
        role: "user",
        content: "see screenshot",
        parts: [{ type: "image", mime_type: "image/png", source: "workspace_path", path: "a.png" }],
      },
      { role: "assistant", content: "ok" },
      { role: "tool", content: "output", tool_call_id: "tc1" },
    ]);
    expect(grouped.staticSystem).toHaveLength(1);
    expect(grouped.dynamicContext).toHaveLength(1);
    expect(grouped.history).toHaveLength(4);
    expect(grouped.media).toHaveLength(1);
  });

  it("inserts TO MODEL before each model-return step", () => {
    const steps: InspectorStep[] = [
      {
        n: 1,
        cls: "info",
        status: "info",
        statusText: "CONTEXT",
        time: "",
        title: "上下文处理 · 组装本回合输入",
        sub: "",
        bind: "",
        fields: [],
        itemId: "ctx",
      },
      {
        n: 2,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回",
        sub: "",
        bind: "",
        fields: [],
        itemId: "m1",
      },
      {
        n: 3,
        cls: "tool",
        status: "ok",
        statusText: "ok",
        time: "",
        title: "read_file",
        sub: "",
        bind: "",
        fields: [],
        itemId: "t1",
      },
      {
        n: 4,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回 · 结论",
        sub: "",
        bind: "",
        fields: [],
        itemId: "m2",
      },
    ];

    const merged = mergeToModelSteps(steps, [
      {
        ts_ms: 1000,
        seq: 1,
        session_root: "sess",
        run_id: "run-1",
        request: {
          model: { model_id: "m" },
          messages: [{ role: "system", content: "s" }],
          tools: [{ name: "builtin:read_file" }],
        },
      },
      {
        ts_ms: 2000,
        seq: 2,
        session_root: "sess",
        run_id: "run-1",
        request: {
          model: { model_id: "m" },
          messages: [{ role: "user", content: "u" }],
          tools: [],
        },
      },
    ]);

    expect(merged.map((s) => s.title)).toEqual([
      "上下文处理 · 组装本回合输入",
      "发给模型的数据",
      "模型返回",
      "read_file",
      "发给模型的数据",
      "模型返回 · 结论",
    ]);
    expect(merged[1]?.statusText).toBe("TO MODEL");
    expect(merged[1]?.fields.some((f) => f.k === "Static system")).toBe(true);
  });

  it("anchors tool-call-only replies by call_id instead of piling them after the final answer", () => {
    const step = (itemId: string, title: string, bind: string): InspectorStep => ({
      n: 0,
      cls: title.startsWith("模型返回") ? "think" : "tool",
      status: title.startsWith("模型返回") ? "think" : "ok",
      statusText: "",
      time: "",
      title,
      sub: "",
      bind,
      fields: [],
      itemId,
    });
    const steps: InspectorStep[] = [
      step("m1", "模型返回", "assistant · a1 · call_id=c1"),
      step("t1", "list_dir", "call_id=c1"),
      step("t2", "read_file", "call_id=c2"),
      step("t3", "read_file", "call_id=c3"),
      step("m2", "模型返回 · 结论", "assistant · a2"),
    ];
    const rec = (seq: number, chunks: unknown[]) => ({
      ts_ms: seq,
      seq,
      session_root: "s",
      run_id: "r",
      request: { model: {}, messages: [], tools: [] },
      response: { latency_ms: 1, chunks },
    });
    const merged = mergeToModelSteps(steps, [
      rec(1, [{ type: "text", text: "hi" }, { type: "tool_call", id: "c1" }]),
      rec(2, [{ type: "tool_call", id: "c2" }]),
      rec(3, [{ type: "tool_call", id: "c3" }]),
      rec(4, [{ type: "text", text: "done" }]),
    ]);
    expect(merged.map((s) => s.itemId)).toEqual([
      "to-model:r:1",
      "m1",
      "t1",
      "to-model:r:2",
      "t2",
      "to-model:r:3",
      "t3",
      "to-model:r:4",
      "m2",
    ]);
  });

  it("inserts placeholder TO MODEL cards when JSONL is unavailable", () => {
    const steps: InspectorStep[] = [
      {
        n: 1,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回",
        sub: "",
        bind: "",
        fields: [],
        itemId: "m1",
      },
      {
        n: 2,
        cls: "tool",
        status: "ok",
        statusText: "ok",
        time: "",
        title: "read_file",
        sub: "",
        bind: "",
        fields: [],
        itemId: "t1",
      },
    ];

    const merged = mergeToModelPlaceholderSteps(steps, "无法读取：malformed request", "/tmp/run.jsonl");
    expect(merged.map((s) => s.title)).toEqual([
      "发给模型的数据",
      "模型返回",
      "read_file",
    ]);
    expect(merged[0]?.fields[0]?.v).toContain("malformed request");
    expect(merged[0]?.fields.some((f) => f.k === "日志路径")).toBe(true);

    const timelines = mergeTimelinesWithModelInteractions(
      [{ key: "root", steps, pill: { stepCount: steps.length } }],
      {
        mergeEnabled: true,
        runId: "run-1",
        unavailableReason: "日志不存在",
      },
    );
    expect(timelines[0]?.steps).toHaveLength(3);
    expect(timelines[0]?.pill.stepCount).toBe(3);
  });

  it("parses jsonl lines", () => {
    const row = buildToModelStep(
      {
        ts_ms: 1,
        seq: 1,
        session_root: "s",
        run_id: "r",
        request: { model: {}, messages: [], tools: [] },
      },
      1,
    );
    expect(row.title).toBe("发给模型的数据");

    const records = parseModelInteractionJsonl(
      `${JSON.stringify({
        ts_ms: 1,
        seq: 1,
        session_root: "s",
        run_id: "r",
        request: { model: {}, messages: [{ role: "system", content: "x" }], tools: [] },
      })}\n\n{broken`,
    );
    expect(records).toHaveLength(1);
  });

  it("attaches Done.usage onto the paired 模型返回 step", () => {
    const steps: InspectorStep[] = [
      {
        n: 1,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回",
        sub: "",
        bind: "assistant · a1 · call_id=c1",
        fields: [
          { k: "正文", v: "I'll explore", out: true },
          { k: "模型返回 · tool_calls", v: "[{}]", out: true },
        ],
        itemId: "m1",
      },
    ];
    const merged = mergeToModelSteps(steps, [
      {
        ts_ms: 1,
        seq: 1,
        session_root: "s",
        run_id: "r",
        request: { model: {}, messages: [], tools: [] },
        response: {
          latency_ms: 28400,
          chunks: [
            { type: "text", text: "I'll explore" },
            { type: "tool_call", id: "c1", name: "builtin:list_dir", arguments: {} },
            {
              type: "done",
              usage: {
                input_tokens: 301400,
                output_tokens: 4800,
                cache_read_tokens: 282000,
              },
            },
          ],
        },
      },
    ]);
    const modelReturn = merged.find((s) => s.title === "模型返回");
    const usage = modelReturn?.fields.find((f) => f.k === "用量");
    expect(usage?.v).toContain("301400");
    expect(usage?.v).toContain("4800");
    expect(usage?.v).toContain("282000");
    expect(usage?.v).toContain("28400");
  });

  it("reads snake_case TokenUsage from JSONL Done chunk", () => {
    const meta = extractModelResponseMeta({
      ts_ms: 1,
      seq: 1,
      session_root: "s",
      run_id: "r",
      request: { model: {}, messages: [], tools: [] },
      response: {
        latency_ms: 12,
        chunks: [
          { type: "done", usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 8, estimated: false } },
        ],
      },
    });
    expect(meta.usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      cache_read_tokens: 8,
      estimated: false,
      cached: false,
    });
    expect(meta.latencyMs).toBe(12);
  });

  it("falls back to run totals on every 模型返回 when JSONL has no usage", () => {
    const steps: InspectorStep[] = [
      {
        n: 1,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回",
        sub: "",
        bind: "",
        fields: [],
        itemId: "m1",
      },
      {
        n: 2,
        cls: "think",
        status: "think",
        statusText: "MODEL TURN",
        time: "",
        title: "模型返回 · 结论",
        sub: "",
        bind: "",
        fields: [],
        itemId: "m2",
      },
    ];
    const out = attachRunUsageFallback(steps, {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 40,
      wallMs: 28400,
    });
    expect(out[0]?.fields.find((f) => f.k === "用量")?.v).toContain("run_total");
    expect(out[1]?.fields.find((f) => f.k === "用量")?.v).toContain("40");
    expect(out[1]?.fields.find((f) => f.k === "用量")?.v).toContain("28400");
  });
});
