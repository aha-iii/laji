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
  });
});
