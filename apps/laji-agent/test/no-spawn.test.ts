import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { blockedSpawnSyncResult, installBlockedProgramGuard, programBlocked } from "../src/main/no-spawn";

const KEY = "LAJI_BLOCKED_PROGRAMS";

describe("programBlocked", () => {
  afterEach(() => {
    delete process.env[KEY];
  });

  it("is off unless the env switch is set", () => {
    expect(programBlocked("reg.exe")).toBe(false);
    process.env[KEY] = "   ";
    expect(programBlocked("reg.exe")).toBe(false);
  });

  it("matches with or without the .exe suffix, case-insensitively", () => {
    process.env[KEY] = "REG.exe, WSL";
    expect(programBlocked("reg.exe")).toBe(true);
    expect(programBlocked("reg")).toBe(true);
    expect(programBlocked("wsl.exe")).toBe(true);
    expect(programBlocked("C:\\Windows\\System32\\wsl.exe")).toBe(true);
    expect(programBlocked("git.exe")).toBe(false);
  });

  it("ignores empty entries instead of blocking everything", () => {
    process.env[KEY] = ",,reg.exe,";
    expect(programBlocked("powershell.exe")).toBe(false);
    expect(programBlocked("reg.exe")).toBe(true);
  });
});

describe("blockedSpawnSyncResult", () => {
  // 关键契约：被拦时的返回值必须能被调用方现有的降级分支吃下。
  // secrets.ts 判断 `res.status !== 0`、terminal-profiles 判断 `res.error` —— 两者都要成立。
  it("looks like a failed spawnSync so callers fall back instead of crashing", () => {
    const res = blockedSpawnSyncResult("reg.exe");
    expect(res.status).toBeNull();
    expect(res.stdout).toBeNull();
    expect((res.error as { code?: string }).code).toBe("EBLOCKED");
    expect(res.pid).toBe(-1);
  });
});

describe("installBlockedProgramGuard", () => {
  afterEach(() => {
    delete process.env[KEY];
  });

  // 静态检查曾经骗过我一次：bundle 里字符串在，但写入的是 __toESM 只读副本，闸门形同虚设。
  // 所以这里真的调用一次，看它有没有在那一步之前被拦下。
  it("stops a blocked program before it reaches the OS, and lets others through", () => {
    process.env[KEY] = "reg.exe";
    installBlockedProgramGuard();

    // 走 require 而不是 import：import 拿到的是只读命名空间副本，
    // 而闸门恰恰是在这个可变的 exports 对象上生效的。
    const cp = createRequire(join(process.cwd(), "no-spawn.test.cjs"))(
      "node:child_process",
    ) as typeof import("node:child_process");

    const blocked = cp.spawnSync("reg.exe", ["query", "HKCU\\Environment"], { encoding: "utf8" });
    expect(blocked.status).toBeNull();
    expect((blocked.error as { code?: string } | null)?.code).toBe("EBLOCKED");

    const allowed = cp.spawnSync(process.execPath, ["-e", "process.stdout.write('ok')"], {
      encoding: "utf8",
    });
    expect(allowed.stdout).toBe("ok");
  });
});
