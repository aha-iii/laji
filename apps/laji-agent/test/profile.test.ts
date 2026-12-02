import { describe, expect, it } from "vitest";

import { formatProfileDisplayName, profileInitials, profilePlanLabel } from "../src/shared/profile";

describe("profile helpers", () => {
  it("formats OS username for display", () => {
    expect(formatProfileDisplayName("lu_congming")).toBe("lu congming");
    expect(formatProfileDisplayName("EDY")).toBe("edy");
  });

  it("derives two-letter initials", () => {
    expect(profileInitials("lu congming")).toBe("LC");
    expect(profileInitials("edy")).toBe("ED");
  });

  it("maps model settings to plan subtitle", () => {
    expect(
      profilePlanLabel({
        provider: "openai_compatible",
        baseUrl: "https://api.groq.com/openai/v1",
        modelId: "qwen/qwen3.6-27b",
      }),
    ).toBe("qwen3.6-27b");
    expect(
      profilePlanLabel({
        provider: "openai_compatible",
        baseUrl: "https://api.deepseek.com/v1",
        modelId: "deepseek-chat",
      }),
    ).toBe("deepseek-chat");
  });

  it("labels an unset model as Auto (2.0.2 seeds no local model)", () => {
    expect(profilePlanLabel({ provider: "", baseUrl: "", modelId: "" })).toBe("Auto");
  });
});
