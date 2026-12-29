// 暂停 / 继续 / 取消是三个新按钮，它们的价值全在一个断言上：继续之后不能从 0 重下。
// 用假的 autoUpdater + 可控的 Range 假实现跑真实的 UpdaterService。

import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpdaterService, type AutoUpdaterLike, type DownloadHelperLike } from "../src/main/updater";
import { DownloadStopped, partFileFor, stateFileFor, type RangeFetch } from "../src/main/update-download";
import type { UpdaterStatus } from "../src/shared/desktop-messages";

const CHUNK = 4 * 1024 * 1024;
const SIZE = CHUNK + 16;
const PAYLOAD = Buffer.allocUnsafe(SIZE);
for (let i = 0; i < SIZE; i += 1) PAYLOAD[i] = i & 0xff;
const SHA512 = createHash("sha512").update(PAYLOAD).digest("base64");
const EXT = process.platform === "darwin" ? "zip" : "exe";
const FILE_NAME = `LajiAgent Setup 2.1.0.${EXT}`;

let cacheDir = "";

beforeAll(async () => {
  cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "laji-pause-"));
});

afterAll(async () => {
  await fsp.rm(cacheDir, { recursive: true, force: true });
});

type Listener = (...args: unknown[]) => void;

interface Harness {
  svc: UpdaterService;
  ranges: string[];
  downloads: number;
  statuses: UpdaterStatus[];
  /** 让第二个 Range 请求永远不返回，直到暂停把它 abort 掉。 */
  stall: () => void;
}

function makeService(): Harness {
  const listeners = new Map<string, Listener[]>();
  const emit = (name: string, ...args: unknown[]): void => {
    for (const fn of listeners.get(name) ?? []) fn(...args);
  };

  const ranges: string[] = [];
  let downloads = 0;
  let stalled = false;

  const fetchRange: RangeFetch = async (_url, headers, signal) => {
    const range = headers["Range"] ?? "";
    ranges.push(range);
    if (stalled && ranges.length === 2) {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DownloadStopped()), { once: true });
      });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const from = match === null ? 0 : Number(match[1]);
    const to = match === null ? PAYLOAD.length - 1 : Number(match[2]);
    const slice = PAYLOAD.subarray(from, to + 1);
    return {
      status: match === null ? 200 : 206,
      headers: { etag: '"v1"' },
      body: (async function* () {
        yield slice;
      })(),
    };
  };

  const helper: DownloadHelperLike = { cacheDir, cacheDirForPendingUpdate: path.join(cacheDir, "pending") };

  const updater: AutoUpdaterLike = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null,
    setFeedURL: () => undefined,
    on: (name: string, fn: Listener) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    checkForUpdates: async () => {
      emit("update-available", { version: "2.1.0", files: [{ url: FILE_NAME, path: FILE_NAME, sha512: SHA512, size: PAYLOAD.length }] });
    },
    downloadUpdate: async () => {
      downloads += 1;
      emit("update-downloaded", { version: "2.1.0" });
    },
    quitAndInstall: () => undefined,
    getOrCreateDownloadHelper: async () => helper,
  };

  const statuses: UpdaterStatus[] = [];
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const svc = new UpdaterService(true, "C:/does-not-exist/app-update.yml", log as never, (s) => statuses.push(s), () => ({
    autoUpdater: updater,
  }), fetchRange);
  expect(svc.init()).toBe(true);

  return {
    svc,
    ranges,
    get downloads() {
      return downloads;
    },
    statuses,
    stall: () => {
      stalled = true;
    },
  };
}

async function waitFor(check: () => boolean, detail: () => string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${detail()}`);
}

const target = () => path.join(cacheDir, "pending", FILE_NAME);

describe("UpdaterService 暂停 / 继续 / 取消", () => {
  it("暂停停在断点，继续只请求剩下的块", async () => {
    const h = makeService();
    await h.svc.check();
    expect(h.svc.current.state).toBe("available");
    await fsp.rm(path.join(cacheDir, "pending"), { recursive: true, force: true });

    h.stall();
    const running = h.svc.download();
    await waitFor(
      () => h.svc.current.state === "downloading" && h.ranges.length >= 2,
      () => `downloading; state=${h.svc.current.state} ranges=${JSON.stringify(h.ranges)} downloads=${h.downloads} status=${JSON.stringify(h.statuses.at(-1))}`,
    );

    expect(h.svc.pause().state).toBe("paused");
    const afterPause = await running;
    expect(afterPause.state).toBe("paused");
    // 中断不是失败：既不发 update-downloaded，也不进 error。
    expect(h.downloads).toBe(0);
    // 断点真的落盘了：块 0 已记录完成，块 1 一个字节没写。（.part 是预分配的，看大小没用。）
    const raw = JSON.parse(await fsp.readFile(stateFileFor(path.join(cacheDir, "pending")), "utf8")) as { done: number[] };
    expect(raw.done).toEqual([0]);

    const resumed = await h.svc.resume();
    expect(resumed.state).toBe("downloaded");
    expect(h.downloads).toBe(1);
    // 续传证据：第二轮只请求第二块，不从 0 重来。
    expect(h.ranges.at(-1)).toBe(`bytes=${CHUNK}-${SIZE - 1}`);
    expect((await fsp.readFile(target())).equals(PAYLOAD)).toBe(true);
    await expect(fsp.stat(stateFileFor(path.join(cacheDir, "pending")))).rejects.toThrow();
  });

  it("取消丢掉半成品并回到「发现新版本」", async () => {
    const h = makeService();
    await h.svc.check();
    await fsp.rm(path.join(cacheDir, "pending"), { recursive: true, force: true });

    h.stall();
    const running = h.svc.download();
    await waitFor(
      () => h.svc.current.state === "downloading" && h.ranges.length >= 2,
      () => `downloading; state=${h.svc.current.state} ranges=${JSON.stringify(h.ranges)} downloads=${h.downloads}`,
    );

    expect(h.svc.cancel().state).toBe("available");
    await running;

    expect(h.downloads).toBe(0);
    await expect(fsp.stat(partFileFor(target()))).rejects.toThrow();
    await expect(fsp.stat(stateFileFor(path.join(cacheDir, "pending")))).rejects.toThrow();
    await expect(fsp.stat(target())).rejects.toThrow();
  });

  it("非下载态下的暂停与取消都不改变状态", async () => {
    const h = makeService();
    await h.svc.check();
    expect(h.svc.pause().state).toBe("available");
    expect(h.svc.cancel().state).toBe("available");
  });

  it("回退到不可中止的库下载时，暂停不会假装切到 paused", async () => {
    const listeners = new Map<string, Listener[]>();
    const emit = (name: string, ...args: unknown[]): void => {
      for (const fn of listeners.get(name) ?? []) fn(...args);
    };
    const download: { resolve?: () => void } = {};
    const updater: AutoUpdaterLike = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      logger: null,
      setFeedURL: () => undefined,
      on: (name: string, fn: Listener) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      checkForUpdates: async () => {
        // 缺少 sha512：迫使 UpdaterService 回退到 downloadWithLibrary()
        emit("update-available", { version: "2.1.0", files: [{ url: FILE_NAME, size: SIZE }] });
      },
      downloadUpdate: async () => {
        emit("download-progress", { percent: 25, bytesPerSecond: 1024, transferred: 256, total: 1024 });
        await new Promise<void>((resolve) => {
          download.resolve = resolve;
        });
      },
      quitAndInstall: () => undefined,
    };
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const svc = new UpdaterService(true, "C:/does-not-exist/app-update.yml", log as never, () => undefined, () => ({
      autoUpdater: updater,
    }));
    expect(svc.init()).toBe(true);
    await svc.check();
    const running = svc.download();
    await waitFor(() => svc.current.state === "downloading", () => `downloading; state=${svc.current.state}`);

    expect(svc.pause().state).toBe("downloading");
    expect(download.resolve).toBeDefined();
    download.resolve?.();
    await running;
  });

  it("Squirrel.Mac 签名校验失败标记为 code=signature 且不带 transferred", async () => {
    const listeners = new Map<string, Listener[]>();
    const emit = (name: string, ...args: unknown[]): void => {
      for (const fn of listeners.get(name) ?? []) fn(...args);
    };
    const updater: AutoUpdaterLike = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      logger: null,
      setFeedURL: () => undefined,
      on: (name: string, fn: Listener) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      checkForUpdates: async () => {
        emit("update-available", { version: "2.1.0", files: [{ url: FILE_NAME, size: SIZE }] });
      },
      downloadUpdate: async () => undefined,
      quitAndInstall: () => undefined,
    };
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const svc = new UpdaterService(true, "C:/does-not-exist/app-update.yml", log as never, () => undefined, () => ({
      autoUpdater: updater,
    }));
    expect(svc.init()).toBe(true);
    emit("download-progress", { percent: 100, bytesPerSecond: 1024, transferred: 1024, total: 1024 });
    emit(
      "error",
      new Error("Code signature at URL file:///Users/test/Caches/ShipIt/Laji.app did not pass validation: code failed to satisfy specified code requirement(s)"),
    );
    expect(svc.current.state).toBe("error");
    if (svc.current.state === "error") {
      expect(svc.current.code).toBe("signature");
      expect(svc.current.transferred).toBeUndefined();
    }
  });
});
