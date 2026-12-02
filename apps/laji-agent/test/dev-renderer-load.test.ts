import { describe, expect, it } from "vitest";

import { stalledDevLoadAction } from "../src/main/dev-renderer-load";

describe("stalledDevLoadAction", () => {
  it("retries a hung dev navigation before the attempt cap", () => {
    expect(stalledDevLoadAction(0)).toBe("retry");
    expect(stalledDevLoadAction(1)).toBe("retry");
  });

  it("falls back once the hung navigation has used every attempt", () => {
    expect(stalledDevLoadAction(2)).toBe("fallback");
  });
});
