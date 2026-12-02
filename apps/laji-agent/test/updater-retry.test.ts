// 「重试」按钮在失败态下必须真的重新拉一次清单并再次下载。否则用户点它时
// 界面既没有进度也没有新错误，看起来就是按钮坏了。
//
// 这条链路的两个门槛都在这一个服务里：`download()` 只认 `available`，而失败态是
// `error`。测试直接驱动 `UpdaterService`，用假的 autoUpdater 数调用次数。

import { describe, expect, it } from "vitest";

import { UpdaterService, type AutoUpdaterLike } from "../src/main/updater";
import type { UpdaterStatus } from "../src/shared/desktop-messages";

type Listener = (...args: unknown[]) => void;

interface Ctl {
  checks: number;
  downloads: number;
  failDownload: boolean;
  hasUpdate: boolean;
}

function makeUpdater() {
  const listeners = new Map<string, Listener[]>();
  const ctl: Ctl = { checks: 0, downloads: 0, failDownload: true, hasUpdate: true };

  const emit = (name: string, ...args: unknown[]): void => {
    for (const fn of listeners.get(name) ?? []) fn(...args);
  };

  const updater: AutoUpdaterLike = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null,
    forceDevUpdateConfig: false,
    setFeedURL: () => undefined,
    on: (name: string, fn: Listener) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    checkForUpdates: async () => {
      ctl.checks += 1;
      emit("checking-for-update");
      emit(ctl.hasUpdate ? "update-available" : "update-not-available", { version: "9.9.9", files: [{ size: 1024 }] });
    },
    downloadUpdate: async () => {
      ctl.downloads += 1;
      if (ctl.failDownload) throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
      emit("update-downloaded", { version: "9.9.9" });
    },
    quitAndInstall: () => undefined,
  };

  return { updater, ctl };
}

const log = { info: () => undefined, warn: () => undefined, error: () => undefined };

function newService(packaged = true) {
  const { updater, ctl } = makeUpdater();
  const statuses: UpdaterStatus[] = [];
  const svc = new UpdaterService(packaged, "C:/does-not-exist/app-update.yml", log as never, (s) => statuses.push(s), () => ({
    autoUpdater: updater,
  }));
  expect(svc.init()).toBe(true);
  return { svc, ctl, statuses };
}

describe("UpdaterService.download", () => {
  it("失败后点「重试」重新检查清单并再次下载", async () => {
    const { svc, ctl } = newService();

    await svc.check();
    expect(svc.current.state).toBe("available");
    await svc.download();
    expect(svc.current.state).toBe("error");

    // 用户在失败条上点「重试」。
    await svc.download();
    expect(ctl.checks).toBe(2);
    expect(ctl.downloads).toBe(2);
    // 代理仍然不通：再失败一次，但这次是真的尝试过。
    expect(svc.current.state).toBe("error");
  });

  it("重试成功时进入 downloading/downloaded，而不是停在 error", async () => {
    const { svc, ctl } = newService();
    await svc.check();
    await svc.download();
    expect(svc.current.state).toBe("error");

    ctl.failDownload = false;
    await svc.download();
    expect(svc.current.state).toBe("downloaded");
    expect(ctl.downloads).toBe(2);
  });

  it("重试时清单已没有新版本就停在 none，不再发下载", async () => {
    const { svc, ctl } = newService();
    await svc.check();
    await svc.download();
    expect(svc.current.state).toBe("error");

    ctl.hasUpdate = false;
    await svc.download();
    expect(ctl.downloads).toBe(1);
    expect(svc.current.state).toBe("none");
  });

  it("非失败态的 download 仍然被忽略", async () => {
    const { svc, ctl } = newService();
    expect(svc.current.state).toBe("none");
    await svc.download();
    expect(ctl.downloads).toBe(0);
    expect(svc.current.state).toBe("none");
  });
});
