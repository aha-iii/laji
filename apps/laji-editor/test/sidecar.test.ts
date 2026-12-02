import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bundledSidecar, devReleaseDirs, effectiveDaemonPath, resolveSidecarLauncher } from "../src/main/sidecar";

let tmp: string;

function executable(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, "#!/bin/sh\n");
  fs.chmodSync(p, 0o755);
  return p;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-sidecar-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("bundledSidecar", () => {
  it("prefers the CLI over the daemon binary in the resources directory", () => {
    const bin = path.join(tmp, "resources", "bin");
    executable(bin, "lajid");
    expect(bundledSidecar(bin, "linux")).toBe(path.join(bin, "lajid"));
    executable(bin, "laji");
    expect(bundledSidecar(bin, "linux")).toBe(path.join(bin, "laji"));
  });

  it("finds the .exe names on Windows and nothing in an empty or absent directory", () => {
    const bin = path.join(tmp, "win", "bin");
    executable(bin, "laji.exe");
    expect(bundledSidecar(bin, "win32")).toBe(path.join(bin, "laji.exe"));
    expect(bundledSidecar(path.join(tmp, "empty"), "linux")).toBeNull();
    expect(bundledSidecar(null, "linux")).toBeNull();
  });
});

describe("effectiveDaemonPath", () => {
  it("uses the bundled sidecar when present, otherwise the configured override", () => {
    const bin = path.join(tmp, "bin");
    const bundled = executable(bin, "laji");
    expect(effectiveDaemonPath({ resourcesBinDir: bin, configuredPath: "/custom/laji", devReleaseDirs: [], platform: "linux" })).toBe(bundled);
    expect(effectiveDaemonPath({ resourcesBinDir: null, configuredPath: " /custom/laji ", devReleaseDirs: [], platform: "linux" })).toBe("/custom/laji");
    expect(effectiveDaemonPath({ resourcesBinDir: null, configuredPath: "", devReleaseDirs: [], platform: "linux" })).toBe("");
  });
});

describe("resolveSidecarLauncher", () => {
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

  it("launches the CLI with `daemon start` and the daemon binary directly", () => {
    const bin = path.join(tmp, "bin");
    executable(bin, "laji");
    const cli = resolveSidecarLauncher({ resourcesBinDir: bin, configuredPath: "", devReleaseDirs: [], platform: "linux", env: {}, log: quiet });
    expect(cli?.args).toEqual(["daemon", "start"]);

    const daemonOnly = path.join(tmp, "bin2");
    executable(daemonOnly, "lajid");
    const direct = resolveSidecarLauncher({ resourcesBinDir: daemonOnly, configuredPath: "", devReleaseDirs: [], platform: "linux", env: {}, log: quiet });
    expect(direct?.args).toEqual([]);
  });

  it("falls back to the development release directory when nothing else matches", () => {
    const release = path.join(tmp, "target", "release");
    const built = executable(release, "laji");
    const found = resolveSidecarLauncher({
      resourcesBinDir: null,
      configuredPath: "/does/not/exist",
      devReleaseDirs: [release],
      platform: "linux",
      env: { PATH: path.join(tmp, "empty") },
      log: quiet,
    });
    expect(found?.command).toBe(built);
  });

  it("returns null when no binary exists anywhere", () => {
    expect(
      resolveSidecarLauncher({ resourcesBinDir: null, configuredPath: "", devReleaseDirs: [path.join(tmp, "nope")], platform: "linux", env: { PATH: "" }, log: quiet }),
    ).toBeNull();
  });

  it("derives the development release directory from the app root", () => {
    expect(devReleaseDirs("/repo/Nerve-agent/apps/desktop", "linux")).toEqual([
      path.resolve("/repo/Nerve-agent/target/release"),
      path.resolve("/repo/Nerve-agent/Nerve-agent/target/release"),
    ]);
    expect(devReleaseDirs("/repo/Nerve-agent/apps/desktop", "win32")).toEqual([
      path.resolve("/repo/Nerve-agent/target/release"),
      path.resolve("/repo/Nerve-agent/Nerve-agent/target/release"),
      path.resolve("/repo/Nerve-agent/target/x86_64-pc-windows-gnullvm/release"),
      path.resolve("/repo/Nerve-agent/Nerve-agent/target/x86_64-pc-windows-gnullvm/release"),
    ]);
  });
});
