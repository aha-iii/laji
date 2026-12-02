import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DownloadChecksumError,
  DownloadStopped,
  downloadUpdateFile,
  partFileFor,
  planSegments,
  readDownloadState,
  stateFileFor,
  type RangeFetch,
  type RangeResponse,
} from "../src/main/update-download";

const tmpDirs: string[] = [];

async function workdir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "laji-update-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function sha512Of(buf: Buffer): string {
  return createHash("sha512").update(buf).digest("base64");
}

/** 把 buffer 切成小块，模拟分片到达。 */
async function* body(buf: Buffer, step = 3): AsyncIterable<Buffer> {
  for (let i = 0; i < buf.length; i += step) yield buf.subarray(i, Math.min(buf.length, i + step));
}

interface FakeServer {
  fetch: RangeFetch;
  calls: Record<string, string>[];
}

function server(payload: Buffer, opts: { ignoreRange?: boolean } = {}): FakeServer {
  const calls: Record<string, string>[] = [];
  const fetch: RangeFetch = async (_url, headers, _signal) => {
    calls.push({ ...headers });
    const range = headers["Range"];
    const match = range === undefined ? null : /^bytes=(\d+)-(\d+)$/.exec(range);
    if (opts.ignoreRange !== true && match !== null) {
      const from = Number(match[1]);
      const to = Number(match[2]);
      const res: RangeResponse = {
        status: 206,
        headers: { etag: '"v1"', "last-modified": "Thu, 20 Nov 2025 00:00:00 GMT" },
        body: body(payload.subarray(from, to + 1)),
      };
      return res;
    }
    const res: RangeResponse = {
      status: 200,
      headers: { etag: '"v1"', "content-length": String(payload.length) },
      body: body(payload),
    };
    return res;
  };
  return { fetch, calls };
}

const PAYLOAD = Buffer.from("0123456789abcdef");
const URL_ = "https://www.ahatec.com.cn/laji/win/setup.exe";

function optionsFor(targetFile: string, fetch: RangeFetch, signal: AbortSignal) {
  return {
    url: URL_,
    size: PAYLOAD.length,
    sha512: sha512Of(PAYLOAD),
    targetFile,
    stateDir: path.dirname(targetFile),
    fetch,
    signal,
    chunkSize: 4,
  };
}

describe("planSegments", () => {
  it("按块切分，最后一块闭合到 size-1", () => {
    expect(planSegments(10, 4)).toEqual([
      { from: 0, to: 3 },
      { from: 4, to: 7 },
      { from: 8, to: 9 },
    ]);
    expect(planSegments(0, 4)).toEqual([]);
  });
});

describe("downloadUpdateFile", () => {
  it("逐块 Range 下载，校验通过后落到 targetFile", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const { fetch, calls } = server(PAYLOAD);
    const seen: number[] = [];

    await downloadUpdateFile({
      ...optionsFor(target, fetch, new AbortController().signal),
      onProgress: (p) => seen.push(p.transferred),
    });

    expect(await fsp.readFile(target)).toEqual(PAYLOAD);
    expect(calls.map((c) => c["Range"])).toEqual(["bytes=0-3", "bytes=4-7", "bytes=8-11", "bytes=12-15"]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(PAYLOAD.length);
    // 完成后状态文件必须清掉，否则下次会把旧进度当成有效断点。
    await expect(fsp.stat(stateFileFor(path.dirname(target)))).rejects.toThrow();
  });

  it("暂停时保留断点，继续只请求剩下的块（真续传）", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const first = server(PAYLOAD);
    const controller = new AbortController();
    let seen = 0;
    // 第二个请求发起时中断：此时块 0 已落盘，块 1 还没写任何字节。
    const pausingFetch: RangeFetch = (url, headers, signal) => {
      seen += 1;
      if (seen === 2) controller.abort();
      return first.fetch(url, headers, signal);
    };

    await expect(
      downloadUpdateFile(optionsFor(target, pausingFetch, controller.signal)),
    ).rejects.toBeInstanceOf(DownloadStopped);

    const state = await readDownloadState(path.dirname(target), {
      url: URL_,
      sha512: sha512Of(PAYLOAD),
      size: PAYLOAD.length,
    });
    expect(state?.done).toEqual([0]);
    expect(state?.etag).toBe('"v1"');

    const second = server(PAYLOAD);
    await downloadUpdateFile(optionsFor(target, second.fetch, new AbortController().signal));

    // 关键断言：不再从 0 开始，而且带上 If-Range 防止文件在暂停期间被换掉。
    expect(second.calls.map((c) => c["Range"])).toEqual(["bytes=4-7", "bytes=8-11", "bytes=12-15"]);
    expect(second.calls.every((c) => c["If-Range"] === '"v1"')).toBe(true);
    expect(await fsp.readFile(target)).toEqual(PAYLOAD);
  });

  it("服务器忽略 Range 返回 200 时整份重写", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const { fetch } = server(PAYLOAD, { ignoreRange: true });

    await downloadUpdateFile(optionsFor(target, fetch, new AbortController().signal));

    expect(await fsp.readFile(target)).toEqual(PAYLOAD);
  });

  it("sha512 不符时删掉半成品与状态", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const { fetch } = server(PAYLOAD);

    await expect(
      downloadUpdateFile({
        ...optionsFor(target, fetch, new AbortController().signal),
        sha512: sha512Of(Buffer.from("something else")),
      }),
    ).rejects.toBeInstanceOf(DownloadChecksumError);

    await expect(fsp.stat(partFileFor(target))).rejects.toThrow();
    await expect(fsp.stat(stateFileFor(path.dirname(target)))).rejects.toThrow();
  });

  it("目标文件已完整时不再发请求", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, PAYLOAD);
    const { fetch, calls } = server(PAYLOAD);

    await downloadUpdateFile(optionsFor(target, fetch, new AbortController().signal));

    expect(calls).toEqual([]);
    expect(await fsp.readFile(target)).toEqual(PAYLOAD);
  });

  it("差分：旧包垫底，只下缺的块", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const seed = path.join(dir, "previous-installer.exe");
    // 前 4 字节和新版一致，后面是上一版的旧字节。
    await fsp.writeFile(seed, Buffer.concat([PAYLOAD.subarray(0, 4), Buffer.from("ZZZZZZZZZZZZ")]));
    const { fetch, calls } = server(PAYLOAD);
    const seen: number[] = [];

    await downloadUpdateFile({
      ...optionsFor(target, fetch, new AbortController().signal),
      needs: [{ from: 4, to: 15 }],
      seedFile: seed,
      onProgress: (p) => seen.push(p.transferred),
    });

    expect(calls.map((c) => c["Range"])).toEqual(["bytes=4-7", "bytes=8-11", "bytes=12-15"]);
    expect((await fsp.readFile(target)).equals(PAYLOAD)).toBe(true);
    // 进度从「已复用」的位置起步，不是从 0 重新爬。
    expect(seen[0]).toBeGreaterThan(4);
  });

  it("差分：全部命中时一个请求都不发", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const seed = path.join(dir, "seed.exe");
    await fsp.writeFile(seed, PAYLOAD);
    const { fetch, calls } = server(PAYLOAD);

    await downloadUpdateFile({
      ...optionsFor(target, fetch, new AbortController().signal),
      needs: [],
      seedFile: seed,
    });

    expect(calls).toEqual([]);
    expect((await fsp.readFile(target)).equals(PAYLOAD)).toBe(true);
  });

  it("差分：暂停后续传不从头来", async () => {
    const dir = await workdir();
    const target = path.join(dir, "pending", "setup.exe");
    const seed = path.join(dir, "seed.exe");
    // 旧包只在需要下载的两个区间上是旧字节，其余字节已经命中。
    const stale = Buffer.from(PAYLOAD);
    stale.fill(0, 4, 8);
    stale.fill(0, 12, 16);
    await fsp.writeFile(seed, stale);
    const needs = [
      { from: 4, to: 7 },
      { from: 12, to: 15 },
    ];

    const first = server(PAYLOAD);
    const controller = new AbortController();
    let seen = 0;
    const pausing: RangeFetch = (url, headers, signal) => {
      seen += 1;
      if (seen === 2) controller.abort();
      return first.fetch(url, headers, signal);
    };

    await expect(
      downloadUpdateFile({ ...optionsFor(target, pausing, controller.signal), needs, seedFile: seed }),
    ).rejects.toBeInstanceOf(DownloadStopped);

    const second = server(PAYLOAD);
    await downloadUpdateFile({ ...optionsFor(target, second.fetch, new AbortController().signal), needs, seedFile: seed });

    // 第一段已完成：续传只补第二段。
    expect(second.calls.map((c) => c["Range"])).toEqual(["bytes=12-15"]);
    expect((await fsp.readFile(target)).equals(PAYLOAD)).toBe(true);
  });
});
