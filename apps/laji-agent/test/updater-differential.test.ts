// 差量最容易静默失效：任何一环（旧包、blockmap、区间计算）出问题都会悄悄退回
// 整份 244MB 下载，用户只觉得「更新还是很慢」。这里断言服务层真的只下了缺的块。

import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpdaterService, type AutoUpdaterLike, type DownloadHelperLike } from "../src/main/updater";
import type { RangeFetch, RangeResponse } from "../src/main/update-download";
import type { UpdaterStatus } from "../src/shared/desktop-messages";

const CHUNK = 4 * 1024 * 1024;
const SIZE = CHUNK + 16;
const PAYLOAD = Buffer.allocUnsafe(SIZE);
for (let i = 0; i < SIZE; i += 1) PAYLOAD[i] = i & 0xff;
const SHA512 = createHash("sha512").update(PAYLOAD).digest("base64");
const EXT = process.platform === "darwin" ? "zip" : "exe";
const FILE_NAME = `LajiAgent Setup 2.1.0.${EXT}`;
const SEED_NAME = `previous-installer.${EXT}`;

let cacheDir = "";

beforeAll(async () => {
  cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "laji-diff-svc-"));
});

afterAll(async () => {
  await fsp.rm(cacheDir, { recursive: true, force: true });
});

function blockMapBody(): Buffer {
  const sizes = [CHUNK, 16];
  const checksums: string[] = [];
  let pos = 0;
  for (const size of sizes) {
    checksums.push(createHash("sha256").update(PAYLOAD.subarray(pos, pos + size)).digest("hex"));
    pos += size;
  }
  const json = { version: "2", files: [{ name: FILE_NAME, offset: 0, checksums, sizes }] };
  return zlib.gzipSync(Buffer.from(JSON.stringify(json)));
}

type Listener = (...args: unknown[]) => void;

/** 旧包：前一块与新包完全相同，尾部 16 字节不同。 */
async function writeSeed(): Promise<void> {
  await fsp.rm(cacheDir, { recursive: true, force: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const old = Buffer.concat([PAYLOAD.subarray(0, CHUNK), Buffer.from("stale-tail-bytes")]);
  await fsp.writeFile(path.join(cacheDir, SEED_NAME), old);
}

interface Harness {
  svc: UpdaterService;
  requests: string[];
  downloads: () => number;
}

function makeService(opts: { blockMapStatus?: number } = {}): Harness {
  const listeners = new Map<string, Listener[]>();
  const emit = (name: string, ...args: unknown[]): void => {
    for (const fn of listeners.get(name) ?? []) fn(...args);
  };
  const requests: string[] = [];
  let downloads = 0;

  const fetchRange: RangeFetch = async (url, headers, _signal) => {
    requests.push(url.endsWith(".blockmap") ? "blockmap" : (headers["Range"] ?? "full"));
    if (url.endsWith(".blockmap")) {
      if (opts.blockMapStatus !== undefined && opts.blockMapStatus !== 200) {
        return { status: opts.blockMapStatus, headers: {}, body: (async function* () {})() };
      }
      const body: RangeResponse = {
        status: 200,
        headers: {},
        body: (async function* () {
          yield blockMapBody();
        })(),
      };
      return body;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers["Range"] ?? "");
    const from = match === null ? 0 : Number(match[1]);
    const to = match === null ? SIZE - 1 : Number(match[2]);
    const res: RangeResponse = {
      status: match === null ? 200 : 206,
      headers: { etag: '"v1"' },
      body: (async function* () {
        yield PAYLOAD.subarray(from, to + 1);
      })(),
    };
    return res;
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
      emit("update-available", {
        version: "2.1.0",
        files: [{ url: FILE_NAME, path: FILE_NAME, sha512: SHA512, size: SIZE }],
      });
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

  return { svc, requests, downloads: () => downloads };
}

describe("UpdaterService 差量下载", () => {
  it("有上一版安装包时只下变化的块", async () => {
    await writeSeed();
    const h = makeService();
    await h.svc.check();
    await h.svc.download();

    expect(h.svc.current.state).toBe("downloaded");
    expect(h.requests).toContain("blockmap");
    // 第一块已经命中旧包，绝不能出现 bytes=0- 的整块请求。
    expect(h.requests.filter((r) => r !== "blockmap")).toEqual([`bytes=${CHUNK}-${SIZE - 1}`]);
    expect(h.downloads()).toBe(1);
    // 装完之后这一版就是我们保留的「上一版」。
    const preserved = await fsp.stat(path.join(cacheDir, SEED_NAME));
    expect(preserved.size).toBe(SIZE);
  });

  it("本地没有旧包时老实整份下载", async () => {
    await fsp.rm(cacheDir, { recursive: true, force: true });
    await fsp.mkdir(cacheDir, { recursive: true });
    const h = makeService();
    await h.svc.check();
    await h.svc.download();

    expect(h.svc.current.state).toBe("downloaded");
    expect(h.requests).not.toContain("blockmap");
    expect(h.requests[0]).toBe("bytes=0-4194303");
  });

  it("blockmap 404 时退回整份下载而不报错", async () => {
    await writeSeed();
    const h = makeService({ blockMapStatus: 404 });
    await h.svc.check();
    await h.svc.download();

    expect(h.svc.current.state).toBe("downloaded");
    // blockmap 被问过了（404），于是退回整份：第一块就是 bytes=0-。
    expect(h.requests).toEqual(["blockmap", "bytes=0-4194303", `bytes=${CHUNK}-${SIZE - 1}`]);
  });
});
