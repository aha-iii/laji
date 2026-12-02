import { describe, expect, it } from "vitest";

import { API_KEY_ENV } from "../src/main/daemon";
import { defaultShell, nativeBuildHint, terminalEnv } from "../src/main/terminal";

describe("defaultShell", () => {
  it("uses PowerShell on Windows and the login shell elsewhere", () => {
    expect(defaultShell("win32", {})).toEqual({ file: "powershell.exe", args: ["-NoLogo"] });
    expect(defaultShell("linux", { SHELL: "/bin/zsh" })).toEqual({ file: "/bin/zsh", args: ["-l"] });
    expect(defaultShell("darwin", { SHELL: "/bin/bash" })).toEqual({ file: "/bin/bash", args: ["-l"] });
  });

  it("falls back to /bin/sh when SHELL is unset or empty", () => {
    expect(defaultShell("linux", {}).file).toBe("/bin/sh");
    expect(defaultShell("linux", { SHELL: "" }).file).toBe("/bin/sh");
  });
});

describe("terminalEnv", () => {
  it("strips the model credential injected for the daemon", () => {
    const env = terminalEnv({ PATH: "/usr/bin", [API_KEY_ENV]: "sk-secret", HOME: "/home/u" });
    expect(env[API_KEY_ENV]).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/u");
  });

  it("sets TERM when absent, keeps an existing one, and identifies the app", () => {
    expect(terminalEnv({}).TERM).toBe("xterm-256color");
    expect(terminalEnv({ TERM: "screen" }).TERM).toBe("screen");
    expect(terminalEnv({}).TERM_PROGRAM).toBe("laji-desktop");
  });

  it("drops undefined values so the record is a valid env for spawn", () => {
    const env = terminalEnv({ A: undefined, B: "b" });
    expect("A" in env).toBe(false);
    expect(env.B).toBe("b");
  });
});

describe("nativeBuildHint", () => {
  it("names the toolchain per platform and always the rebuild command", () => {
    expect(nativeBuildHint("linux")).toMatch(/python3 make g\+\+/);
    expect(nativeBuildHint("win32")).toMatch(/Build Tools/);
    expect(nativeBuildHint("darwin")).toMatch(/xcode-select/);
    for (const p of ["linux", "win32", "darwin"] as const) {
      expect(nativeBuildHint(p)).toContain("npm run rebuild:native");
    }
  });
});
