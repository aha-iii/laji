import assert from "node:assert/strict";
import test from "node:test";

import { formatQuestionAnswers, isDuplicateCustomOption } from "../src/shared/questions.js";

test("isDuplicateCustomOption filters model-provided other rows", () => {
  assert.equal(isDuplicateCustomOption({ id: "other", label: "foo" }, "other"), true);
  assert.equal(isDuplicateCustomOption({ id: "O", label: "其他路径 (我来说明)" }, "other"), true);
  assert.equal(isDuplicateCustomOption({ id: "C", label: "用 GET /contacts/{id}/brief" }, "other"), false);
});

test("formatQuestionAnswers keeps page indices when earlier pages were never answered", () => {
  // 两页提问在浮窗里答了第 1 页、时间线上直接跳到第 2 页点「继续」：两个实例各只有一半答案。
  // 交付给模型的载荷必须仍按总页数对位，而不是把第 2 页的答案当成唯一答案。
  assert.equal(formatQuestionAnswers(["", "B"], 2), '{"0":"","1":"B"}');
  assert.equal(formatQuestionAnswers(["保留", "A、B"], 2), '{"0":"保留","1":"A、B"}');
  assert.equal(formatQuestionAnswers(["单页"], 1), "单页");
});
import { describe, expect, it } from "vitest";
import { normalizeRunEvent } from "../src/shared/events";

const envelope = { run_id: "run-1", event_seq: "8", timestamp_ms: "42" };

describe("question events", () => {
  it("normalizes questions with steps even without a payload discriminator", () => {
    expect(normalizeRunEvent({
      ...envelope,
      questions_proposed: {
        call_id: "question-1",
        steps: [
          {
            prompt: "Choose the files",
            options: [{ id: "docs", label: "Docs" }],
            allow_custom: false,
            multi_select: true,
          },
          { prompt: "Choose a format" },
        ],
      },
    })).toMatchObject({
      kind: "questionsProposed",
      seq: 8,
      timestampMs: 42,
      callId: "question-1",
      steps: [
        { prompt: "Choose the files", options: [{ id: "docs", label: "Docs" }], allowCustom: false, multiSelect: true },
        { prompt: "Choose a format", options: [], allowCustom: true, customOptionId: "other", multiSelect: false },
      ],
    });
  });

  it("keeps the legacy single question and the resolution tied to the same call", () => {
    expect(normalizeRunEvent({
      ...envelope,
      payload: "questions_proposed",
      questions_proposed: {
        call_id: "question-1",
        prompt: "Continue?",
        options: [{ id: "yes", label: "Yes" }],
      },
    })).toMatchObject({
      kind: "questionsProposed",
      callId: "question-1",
      prompt: "Continue?",
      options: [{ id: "yes", label: "Yes" }],
      steps: undefined,
    });
    expect(normalizeRunEvent({
      ...envelope,
      questions_resolved: { call_id: "question-1", skipped: true },
    })).toMatchObject({
      kind: "questionsResolved",
      callId: "question-1",
      skipped: true,
      answer: "",
    });
  });
});
