import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bundledSidecar,
  devReleaseDirs,
  devResourcesBinDir,
  effectiveDaemonPath,
  resolveSidecarLauncher,
} from "../src/main/sidecar";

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
  it("finds the CLI in the resources directory and ignores legacy lajid", () => {
    const bin = path.join(tmp, "resources", "bin");
    executable(bin, "lajid");
    expect(bundledSidecar(bin, "linux")).toBeNull();
    executable(bin, "laji");
    expect(bundledSidecar(bin, "linux")).toBe(path.join(bin, "laji"));
  });

  it("finds the .exe names on Windows and nothing in an empty or absent directory", () => {
    const bin = path.join(tmp, "win", "bin");
    executable(bin, "laji.exe");
    expect(bundledSidecar(bin, "win32")).toBe(path.join(bin, "laji.exe"));
    executable(bin, "lajid.exe");
    expect(bundledSidecar(bin, "win32", true)).toBe(path.join(bin, "laji.exe"));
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

describe("devResourcesBinDir", () => {
  it("honours LAJI_SIDECAR_BIN_DIR", () => {
    const binDir = path.join(tmp, "explicit-bin");
    executable(binDir, "laji.exe");
    expect(
      devResourcesBinDir(path.join(tmp, "no-local-bin"), { LAJI_SIDECAR_BIN_DIR: binDir }, "win32"),
    ).toBe(binDir);
  });

  it("falls back to LOCALAPPDATA laji-dev mirror", () => {
    const mirror = path.join(tmp, "laji-dev", "apps", "laji-agent", "resources", "bin");
    executable(mirror, "laji.exe");
    expect(
      devResourcesBinDir(path.join(tmp, "repo", "apps", "laji-agent"), { LOCALAPPDATA: tmp }, "win32"),
    ).toBe(mirror);
  });
});

describe("resolveSidecarLauncher", () => {
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

  it("launches the CLI with `daemon start`", () => {
    const bin = path.join(tmp, "bin");
    executable(bin, "laji");
    const cli = resolveSidecarLauncher({ resourcesBinDir: bin, configuredPath: "", devReleaseDirs: [], platform: "linux", env: {}, log: quiet });
    expect(cli?.args).toEqual(["daemon", "start"]);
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
