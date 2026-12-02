import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { preflightSidecarLauncher } from "../src/daemon/sidecar-preflight";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-preflight-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("preflightSidecarLauncher", () => {
  it("fails when the path is missing", () => {
    expect(preflightSidecarLauncher(path.join(tmp, "missing.exe"), "win32")).toEqual({
      ok: false,
      code: "missing_binary",
      detail: expect.stringContaining("not a file"),
    });
  });

  it("fails when laji exists but sibling DLL is missing (win32)", () => {
    const dir = path.join(tmp, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, "laji.exe");
    fs.writeFileSync(exe, "");
    expect(preflightSidecarLauncher(exe, "win32")).toMatchObject({
      ok: false,
      code: "missing_runtime_dll",
    });
  });

  it("passes when both DLLs sit beside laji (win32)", () => {
    const dir = path.join(tmp, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, "laji.exe");
    fs.writeFileSync(exe, "");
    fs.writeFileSync(path.join(dir, "libc++.dll"), "");
    fs.writeFileSync(path.join(dir, "libunwind.dll"), "");
    expect(preflightSidecarLauncher(exe, "win32")).toEqual({ ok: true });
  });

  it("skips DLL checks on non-win32", () => {
    const dir = path.join(tmp, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, "laji");
    fs.writeFileSync(exe, "");
    expect(preflightSidecarLauncher(exe, "linux")).toEqual({ ok: true });
  });
});
