import { describe, expect, it } from "vitest";

import { listTerminalProfiles, resolveTerminalProfile } from "../src/main/terminal-profiles";

describe("terminal-profiles", () => {
  it("lists PowerShell and Command Prompt on Windows", () => {
    const view = listTerminalProfiles("win32", {});
    expect(view.profiles.some((p) => p.id === "powershell")).toBe(true);
    expect(view.profiles.some((p) => p.id === "cmd")).toBe(true);
    expect(view.defaultProfileId).toBe("powershell");
  });

  it("resolves unknown profile id to default", () => {
    const p = resolveTerminalProfile("does-not-exist", "win32", {});
    expect(p.id).toBe("powershell");
  });

  it("lists login shell on Unix", () => {
    const view = listTerminalProfiles("linux", { SHELL: "/bin/bash" });
    expect(view.profiles[0]?.file).toBe("/bin/bash");
    expect(view.defaultProfileId).toBe("default");
  });
});
