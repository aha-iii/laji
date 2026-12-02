import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { isPackaged: true },
}));

import { isPackagedInstall } from "../src/main/runtime-mode";

describe("isPackagedInstall", () => {
  it("treats laji-dev mirror as dev even when electron reports packaged", () => {
    const appRoot = "C:\\Users\\u\\AppData\\Local\\laji-dev\\apps\\laji-agent";
    expect(isPackagedInstall(appRoot)).toBe(false);
  });

  it("honours LAJI_DEV_SHELL", () => {
    vi.stubEnv("LAJI_DEV_SHELL", "1");
    expect(isPackagedInstall("C:\\Program Files\\Laji Agent")).toBe(false);
    vi.unstubAllEnvs();
  });
});
