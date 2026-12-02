import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cliNames, daemonNames, findOnPath, launcherFor, releaseDirsFor, resolveLauncher, spawnOptions, spawnStdio } from "../src/daemon/launcher";

const EXECUTABLE_MODE = 0o755;

let tmp: string;

function makeExe(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, "#!/bin/sh\n");
  fs.chmodSync(p, EXECUTABLE_MODE);
  return p;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-launcher-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("launcherFor", () => {
  it("runs the CLI with `daemon start`", () => {
    expect(launcherFor("/opt/bin/laji")).toEqual({
      command: "/opt/bin/laji",
      args: ["daemon", "start"],
      display: "/opt/bin/laji daemon start",
    });
    expect(launcherFor("C:\\bin\\laji.exe").args).toEqual(["daemon", "start"]);
  });
});

describe("win32", () => {
  it("prefers .exe names and finds them without PATHEXT", () => {
    expect(cliNames("win32")[0]).toBe("laji.exe");
    expect(daemonNames("win32")).toEqual([]);
    expect(cliNames("linux")[0]).toBe("laji");

    const binDir = path.join(tmp, "bin");
    const exe = makeExe(binDir, "laji.exe");
    expect(resolveLauncher("", { PATH: binDir }, [], "win32")).toEqual({
      command: exe,
      args: ["daemon", "start"],
      display: `${exe} daemon start`,
    });
  });

  it("spawns detached, without stdio, and hides the console window on win32", () => {
    expect(spawnOptions("win32")).toEqual({ detached: true, stdio: "ignore", windowsHide: true });
    expect(spawnOptions("linux")).toEqual({ detached: true, stdio: "ignore", windowsHide: false });
  });
});

describe("spawnStdio", () => {
  it("keeps daemon stderr in a log next to the endpoint file", () => {
    const endpointFile = path.join(tmp, "run", "daemon.endpoint");
    fs.mkdirSync(path.dirname(endpointFile), { recursive: true });

    const stdio = spawnStdio(endpointFile) as readonly unknown[];
    expect(Array.isArray(stdio)).toBe(true);
    expect(stdio[0]).toBe("ignore");
    expect(stdio[1]).toBe("ignore");

    const fd = stdio[2] as number;
    expect(typeof fd).toBe("number");
    fs.writeSync(fd, "daemon stderr line\n");
    expect(fs.readFileSync(path.join(tmp, "run", "daemon.stderr.log"), "utf8")).toContain("daemon stderr line");
  });

  it("falls back to ignoring stdio when the log cannot be opened", () => {
    const blocker = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blocker, "");
    expect(spawnStdio(path.join(blocker, "daemon.endpoint"))).toBe("ignore");
  });
});

describe("resolveLauncher", () => {
  it("prefers the configured path when it exists, else looks it up on PATH", () => {
    const configured = makeExe(path.join(tmp, "custom"), "my-agentd");
    expect(resolveLauncher(configured, { PATH: "" })).toEqual({
      command: configured,
      args: ["daemon", "start"],
      display: `${configured} daemon start`,
    });

    const binDir = path.join(tmp, "bin");
    const onPath = makeExe(binDir, "laji");
    expect(resolveLauncher("laji", { PATH: binDir })?.command).toBe(onPath);
    expect(resolveLauncher("/does/not/exist", { PATH: binDir })).toBeNull();
  });

  it("searches PATH for the CLI, then the workspace release dirs", () => {
    const binDir = path.join(tmp, "bin");
    makeExe(binDir, "lajid");
    expect(resolveLauncher("", { PATH: binDir })).toBeNull();

    const cliOnPath = makeExe(binDir, "laji");
    expect(resolveLauncher("", { PATH: binDir })?.command).toBe(cliOnPath);

    const ws = path.join(tmp, "ws");
    const release = makeExe(path.join(ws, "Nerve-agent", "target", "release"), "laji");
    const found = resolveLauncher("", { PATH: "" }, releaseDirsFor([ws]));
    expect(found?.command).toBe(release);
    expect(found?.args).toEqual(["daemon", "start"]);

    expect(resolveLauncher("", { PATH: "" }, releaseDirsFor([path.join(tmp, "empty")]))).toBeNull();
  });

  it("ignores directories and non-executable files", () => {
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(path.join(binDir, "laji"), { recursive: true });
    fs.writeFileSync(path.join(binDir, "laji-bin"), "");
    fs.chmodSync(path.join(binDir, "laji-bin"), 0o644);
    if (process.platform !== "win32") {
      expect(resolveLauncher("", { PATH: binDir })).toBeNull();
    }
    expect(findOnPath("laji", { PATH: binDir })).toBeNull();
  });
});

describe("releaseDirsFor", () => {
  it("expands both release locations per workspace folder", () => {
    const dirs = releaseDirsFor(["/w1", "/w2"], "linux");
    expect(dirs).toHaveLength(4);
    expect(dirs[0]).toBe(path.join("/w1", "target", "release"));
    expect(dirs[1]).toBe(path.join("/w1", "Nerve-agent", "target", "release"));
  });

  it("includes gnullvm cross-compile dirs on win32", () => {
    const dirs = releaseDirsFor(["/w1"], "win32");
    expect(dirs).toContain(path.join("/w1", "target", "x86_64-pc-windows-gnullvm", "release"));
  });
});
