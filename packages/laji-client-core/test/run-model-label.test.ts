import { describe, expect, it } from "vitest";

import { formatRunErrorModelLabel, isModelRelatedErrorCode, shouldShowModelOnError } from "../src/shared/run-model-label";
import type { RunView } from "../src/shared/model";

const base = (): Pick<RunView, "modelId" | "metrics" | "items"> => ({
  modelId: null,
  metrics: null,
  items: [],
});

describe("formatRunErrorModelLabel", () => {
  it("returns profile picker id", () => {
    expect(formatRunErrorModelLabel({ ...base(), modelId: "profile:deepseek" })).toBe("profile:deepseek");
  });

  it("shows AUTO routing arrow when metrics profile differs", () => {
    expect(
      formatRunErrorModelLabel({
        ...base(),
        modelId: "auto",
        metrics: { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "deepseek", modelCalls: 0 },
      }),
    ).toBe("AUTO → profile:deepseek");
  });

  it("prefers model fallback wire model", () => {
    expect(
      formatRunErrorModelLabel({
        ...base(),
        modelId: "auto",
        metrics: { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "cheap", modelCalls: 1 },
        items: [
          {
            kind: "modelFallback",
            id: "mf-1",
            fromProfile: "default",
            toProfile: "backup",
            fromModel: "openai/gpt-4o",
            toModel: "anthropic/claude-sonnet-4-5",
            reason: "429",
          },
        ],
      }),
    ).toBe("AUTO → anthropic/claude-sonnet-4-5");
  });

  it("resolves display names via resolveLabel", () => {
    const resolve = (id: string) => (id === "profile:deepseek-deepseek-chat" ? "lucongming-ds" : undefined);
    const run = {
      ...base(),
      modelId: "profile:deepseek-deepseek-chat",
      metrics: { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "deepseek-deepseek-chat", modelCalls: 0 },
    };
    expect(formatRunErrorModelLabel(run, resolve)).toBe("lucongming-ds");
  });

  it("resolves AUTO arrow with display names on both sides", () => {
    const resolve = (id: string) => (id === "profile:deepseek-deepseek-chat" ? "lucongming-ds" : undefined);
    expect(
      formatRunErrorModelLabel(
        {
          ...base(),
          modelId: "auto",
          metrics: { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "deepseek-deepseek-chat", modelCalls: 0 },
        },
        resolve,
      ),
    ).toBe("AUTO → lucongming-ds");
  });

  it("falls back to raw id when resolveLabel misses", () => {
    expect(formatRunErrorModelLabel({ ...base(), modelId: "profile:deepseek" }, () => undefined)).toBe("profile:deepseek");
  });
});

describe("shouldShowModelOnError", () => {
  it("flags model_error", () => {
    expect(isModelRelatedErrorCode("model_error")).toBe(true);
    expect(shouldShowModelOnError("model_error", "run.error.generic.title")).toBe(true);
  });

  it("flags formatted network errors on stream_error", () => {
    expect(shouldShowModelOnError("stream_error", "run.error.network.title")).toBe(true);
    expect(shouldShowModelOnError("internal", "run.error.generic.title")).toBe(false);
  });
});
