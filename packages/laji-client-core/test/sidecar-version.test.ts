import { describe, expect, it } from "vitest";

import { normalizeVersionToken, versionsCompatible } from "../src/daemon/sidecar-version";

describe("sidecar version", () => {
  it("normalizes CLI version output", () => {
    expect(normalizeVersionToken("lajid 0.1.0")).toBe("0.1.0");
    expect(normalizeVersionToken("v0.2.3-beta.1")).toBe("0.2.3-beta.1");
  });

  it("treats matching semver prefixes as compatible", () => {
    expect(versionsCompatible("0.1.0", "0.1.0")).toBe(true);
    expect(versionsCompatible("0.1.0", "0.1.0+build")).toBe(true);
    expect(versionsCompatible("0.1.0", "0.2.0")).toBe(false);
  });
});
