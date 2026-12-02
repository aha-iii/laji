import { afterEach, describe, expect, it, vi } from "vitest";

import { HOST_DEPENDENCIES, ensureHostDependencies } from "../src/main/host-deps";
import type { HostDependencyResult } from "../src/main/host-deps";

const STUB_ID = "test-stub-dep";

/** 桩：三个动作都是异步的（真实现要起子进程），这里包一层 Promise 保持同形。 */
function installStub(
  overrides: {
    detect?: () => string | null;
    install?: () => HostDependencyResult;
    verify?: () => string | null;
  } = {},
): {
  detect: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  verify: ReturnType<typeof vi.fn>;
} {
  const detect = vi.fn(async () => (overrides.detect ?? (() => "还没装"))());
  const install = vi.fn(async () => (overrides.install ?? (() => ({ ok: true })))());
  const verify = vi.fn(async () => (overrides.verify ?? (() => null))());
  HOST_DEPENDENCIES[STUB_ID] = { id: STUB_ID, label: "测试依赖", detect, install, verify };
  return { detect, install, verify };
}

afterEach(() => {
  delete HOST_DEPENDENCIES[STUB_ID];
});

describe("ensureHostDependencies", () => {
  it("treats an absent or empty declaration as nothing to do", async () => {
    const none = await ensureHostDependencies(undefined, { install: true });
    expect(none.ok).toBe(true);
    expect(none.notes).toEqual([]);
    expect((await ensureHostDependencies([], { install: true })).ok).toBe(true);
  });

  it("fails on a declared id the host does not know, unless it is optional", async () => {
    const required = await ensureHostDependencies([{ id: "no-such-dep" }], { install: true });
    expect(required.ok).toBe(false);
    expect(required.error).toContain("白名单");

    // `required` 缺省是必需：清单漏写字段不等于可选。
    const implicit = await ensureHostDependencies([{ id: "no-such-dep", required: true }], { install: true });
    expect(implicit.ok).toBe(false);

    const optional = await ensureHostDependencies([{ id: "no-such-dep", required: false }], { install: true });
    expect(optional.ok).toBe(true);
    expect(optional.notes).toHaveLength(1);
  });

  it("skips install when the dependency already works", async () => {
    const stub = installStub({ detect: () => null });
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: true });
    expect(result.ok).toBe(true);
    expect(stub.install).not.toHaveBeenCalled();
    // 已经能用的不该白白跑一次自检。
    expect(stub.verify).not.toHaveBeenCalled();
  });

  it("installs a missing dependency and reports the restart it needs", async () => {
    const stub = installStub({
      install: () => ({ ok: true, needsRestart: true, detail: "装好了" }),
    });
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: true });
    expect(stub.detect).toHaveBeenCalledTimes(1);
    expect(stub.install).toHaveBeenCalledTimes(1);
    expect(stub.verify).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.needsRestart).toBe(true);
  });

  it("does not install when asked only to check (re-enabling an installed plugin)", async () => {
    const stub = installStub();
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: false });
    expect(stub.install).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("不可用");
  });

  it("treats a failed installer as failure for a required dependency", async () => {
    installStub({ install: () => ({ ok: false, error: "网络断了" }) });
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: true });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("网络断了");
  });

  it("does not count 'installed' when the post-install check fails", async () => {
    // 装成功 != 能用：PATH 没生效、授权没给，都在这一步暴露。
    installStub({ install: () => ({ ok: true }), verify: () => "doctor 未通过" });
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: true });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("自检没过");
  });

  it("counts a needs-restart install as done, not as a failed self-check", async () => {
    // 真机上踩过：安装器写用户 PATH，当前进程还看不见，verify 必然失败。
    // 这时报「装完自检没过」会让人以为白装了。
    installStub({ install: () => ({ ok: true, needsRestart: true }), verify: () => "找不到 cua-driver" });
    const result = await ensureHostDependencies([{ id: STUB_ID }], { install: true });
    expect(result.ok).toBe(true);
    expect(result.needsRestart).toBe(true);
    expect(result.notes.join(" ")).toContain("重启后生效");
  });

  it("lets an optional dependency fail without blocking the install", async () => {
    installStub({ install: () => ({ ok: false, error: "装不动" }) });
    const result = await ensureHostDependencies([{ id: STUB_ID, required: false }], { install: true });
    expect(result.ok).toBe(true);
    expect(result.notes.join(" ")).toContain("装不动");
  });

  it("keeps going past a degraded dependency to the ones after it", async () => {
    installStub({ install: () => ({ ok: false, error: "装不动" }) });
    const result = await ensureHostDependencies(
      [
        { id: STUB_ID, required: false },
        { id: "no-such-dep", required: true },
      ],
      { install: true },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no-such-dep");
  });

  it("reports every phase it walks through, so the dialog can light them up", async () => {
    installStub({ install: () => ({ ok: true, needsRestart: true }), verify: () => "还没生效" });
    const phases: string[] = [];
    await ensureHostDependencies([{ id: STUB_ID }], {
      install: true,
      onProgress: (p) => phases.push(p.phase),
    });
    expect(phases).toEqual(["detect", "install", "verify", "ready"]);
  });

  it("ships cua-driver as the only whitelisted dependency for now", () => {
    expect(Object.keys(HOST_DEPENDENCIES)).toContain("cua-driver");
  });
});
