import { describe, expect, it } from "vitest";

import { isPidAlive, trackLajiCodePid } from "../src/main/laji-code-process";

describe("laji-code-process", () => {
  it("isPidAlive returns true for the current process", () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it("isPidAlive returns false for a non-existent pid", () => {
    expect(isPidAlive(2_000_000_000)).toBe(false);
  });

  it("trackLajiCodePid ignores invalid ids", () => {
    trackLajiCodePid(undefined);
    trackLajiCodePid(0);
    trackLajiCodePid(-1);
    expect(isPidAlive(process.pid)).toBe(true);
  });
});
