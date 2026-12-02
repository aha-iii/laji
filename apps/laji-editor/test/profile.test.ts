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
        baseUrl: "http://127.0.0.1:8787/v1",
        modelId: "composer-2.5",
      }),
    ).toBe("Cursor Composer");
    expect(
      profilePlanLabel({
        provider: "openai_compatible",
        baseUrl: "https://api.groq.com/openai/v1",
        modelId: "qwen/qwen3.6-27b",
      }),
    ).toBe("qwen3.6-27b");
  });
});
