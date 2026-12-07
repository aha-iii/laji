import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { API_KEY_ENV } from "../src/main/daemon";
import { defaultShell, ensureSpawnHelperExecutable, nativeBuildHint, terminalEnv } from "../src/main/terminal";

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

describe("ensureSpawnHelperExecutable", () => {
  const withRoot = (layout: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "laji-pty-"));
    try {
      layout(root);
      return ensureSpawnHelperExecutable(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("gives a 0644 prebuild helper its exec bit back", () => {
    const root = mkdtempSync(join(tmpdir(), "laji-pty-"));
    const helper = join(root, "prebuilds", "darwin-arm64", "spawn-helper");
    mkdirSync(join(root, "prebuilds", "darwin-arm64"), { recursive: true });
    writeFileSync(helper, "#!/bin/sh\n");
    chmodSync(helper, 0o644);
    try {
      expect(ensureSpawnHelperExecutable(root)).toEqual([helper]);
      expect(statSync(helper).mode & 0o111).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves an executable helper alone", () => {
    const root = mkdtempSync(join(tmpdir(), "laji-pty-"));
    const helper = join(root, "build", "Release", "spawn-helper");
    mkdirSync(join(root, "build", "Release"), { recursive: true });
    writeFileSync(helper, "#!/bin/sh\n");
    chmodSync(helper, 0o755);
    try {
      expect(ensureSpawnHelperExecutable(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports nothing when the package has no helper for this platform", () => {
    expect(withRoot(() => {})).toEqual([]);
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
