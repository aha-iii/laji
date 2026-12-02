import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";

/**
 * 可续传的安装包下载器。
 *
 * 为什么不复用 electron-updater 自带的下载：`httpExecutor.download` 用
 * `createWriteStream(destination)` 打开目标文件（默认 flags "w"），每次从 0 截断重写，
 * 不发 `Range`；而且 `DownloadedUpdateHelper` 只在**下载完成**时才写
 * `pending/update-info.json`，没有这个文件半成品就不被复用，下次直接重下。
 *
 * 这里按固定大小的块发 `Range` 请求，把已完成的块记进状态文件，
 * 暂停、断网、进程重启都能从断点接着下。写出的文件布局刻意与
 * `getValidCachedUpdateFile` 期望的一致（`pending/<fileName>` + `update-info.json`），
 * 于是库会认领它、直接进 downloaded，安装链路一行不用改。
 */

/** 闭区间，与 HTTP Range 语义一致。 */
export interface Segment {
  from: number;
  to: number;
}

export interface RangeResponse {
  status: number;
  /** 小写化的响应头；同名头取第一个值。 */
  headers: Record<string, string>;
  body: AsyncIterable<Buffer>;
}

/** 注入点：测试替换成假实现，主进程用 Electron `net`。 */
export type RangeFetch = (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<RangeResponse>;

/** 下载状态落盘格式。任何一项与本次待下文件不符就整份作废重来。 */
export interface DownloadState {
  url: string;
  sha512: string;
  size: number;
  chunkSize: number;
  /** 首次响应里的 ETag，用于 `If-Range`；服务器没给就留 null。 */
  etag: string | null;
  lastModified: string | null;
  /** 已完成块的下标（相对 `needs`）。 */
  done: number[];
  /** 本次真正要下的区间。同一个包才能复用 `done`。 */
  needs: Segment[];
}

export interface DownloadProgress {
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface DownloadOptions {
  url: string;
  /** 期望的完整文件大小（来自清单），用于预分配与进度。 */
  size: number;
  /** 期望的 sha512（base64，与 latest.yml 同格式）。 */
  sha512: string;
  /** 完成后的落点，通常是 `pending/<installer 文件名>`。 */
  targetFile: string;
  /** 半成品与状态文件所在目录，通常是 `pending/` 本身。 */
  stateDir: string;
  fetch: RangeFetch;
  signal: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  /** 测试用；默认 4 MiB。 */
  chunkSize?: number;
  /**
   * 差量：只需下载的区间（新文件坐标）。不传则整份按 chunkSize 切块下载。
   * 传空数组表示本地旧包已含全量内容，一块都不用下。
   */
  needs?: Segment[];
  /** 本地已有且与新包大概率重叠的旧安装包，充当 `.part` 的起始内容。 */
  seedFile?: string | null;
}

/** 下载被 signal 中断（暂停/取消都走这里，由调用方决定留不留状态）。 */
export class DownloadStopped extends Error {
  constructor() {
    super("download stopped");
    this.name = "DownloadStopped";
  }
}

/** 下载完成但 sha512 对不上：半成品已删除，调用方应回到「可重试」。 */
export class DownloadChecksumError extends Error {
  constructor(readonly expected: string, readonly actual: string) {
    super(`sha512 mismatch: expected ${expected}, got ${actual}`);
    this.name = "DownloadChecksumError";
  }
}

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

export function partFileFor(targetFile: string): string {
  return `${targetFile}.part`;
}

export function stateFileFor(stateDir: string): string {
  return path.join(stateDir, "download-state.json");
}

/** 把 [0, size) 切成闭区间块。size 为 0 时返回空数组。 */
/** 把相邻（或相接）的区间合成一条，再按 chunkSize 切开。幂等。 */
export function mergeSegments(segments: readonly Segment[], chunkSize = DEFAULT_CHUNK_SIZE): Segment[] {
  const step = Math.max(1, Math.floor(chunkSize));
  const sorted = [...segments].sort((a, b) => a.from - b.from);
  const merged: Segment[] = [];
  for (const seg of sorted) {
    if (seg.to < seg.from) continue;
    const last = merged[merged.length - 1];
    if (last !== undefined && seg.from <= last.to + 1) {
      last.to = Math.max(last.to, seg.to);
    } else {
      merged.push({ from: seg.from, to: seg.to });
    }
  }
  const out: Segment[] = [];
  for (const seg of merged) {
    for (let from = seg.from; from <= seg.to; from += step) {
      out.push({ from, to: Math.min(seg.to, from + step - 1) });
    }
  }
  return out;
}

export function planSegments(size: number, chunkSize = DEFAULT_CHUNK_SIZE): Segment[] {
  if (size <= 0) return [];
  const step = Math.max(1, Math.floor(chunkSize));
  const out: Segment[] = [];
  for (let from = 0; from < size; from += step) {
    out.push({ from, to: Math.min(size, from + step) - 1 });
  }
  return out;
}

export async function sha512File(file: string): Promise<string> {
  const hash = createHash("sha512");
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("base64");
}

/** 读状态；文件缺失、损坏或与本次待下文件不符都返回 null（调用方从头下）。 */
export async function readDownloadState(
  stateDir: string,
  key: { url: string; sha512: string; size: number; needs?: Segment[] },
): Promise<DownloadState | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(stateFileFor(stateDir), "utf8")) as Partial<DownloadState>;
    if (raw.url !== key.url || raw.sha512 !== key.sha512 || raw.size !== key.size) return null;
    if (!Array.isArray(raw.done) || typeof raw.chunkSize !== "number" || raw.chunkSize <= 0) return null;
    const needs = Array.isArray(raw.needs) ? raw.needs : [];
    // 待下区间变了（换了旧包、或差量计划不再一致）：旧完成下标全部作废。
    if (key.needs !== undefined && !sameSegments(needs, key.needs)) return null;
    return {
      url: key.url,
      sha512: key.sha512,
      size: key.size,
      chunkSize: raw.chunkSize,
      etag: typeof raw.etag === "string" ? raw.etag : null,
      lastModified: typeof raw.lastModified === "string" ? raw.lastModified : null,
      done: raw.done.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0),
      needs,
    };
  } catch {
    return null;
  }
}

export function sameSegments(a: readonly Segment[], b: readonly Segment[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((seg, i) => seg.from === b[i]?.from && seg.to === b[i]?.to);
}

/** 丢掉半成品与状态；取消下载、或校验失败时调用。 */
export async function clearDownloadArtifacts(targetFile: string, stateDir: string): Promise<void> {
  await Promise.all([fsp.rm(partFileFor(targetFile), { force: true }), fsp.rm(stateFileFor(stateDir), { force: true })]);
}

/** 已下字节数：完成块之和，不做额外 IO。 */
export function transferredOf(segments: Segment[], done: ReadonlySet<number>): number {
  let sum = 0;
  for (const i of done) {
    const seg = segments[i];
    if (seg) sum += seg.to - seg.from + 1;
  }
  return sum;
}

async function writeState(stateDir: string, state: DownloadState): Promise<void> {
  await fsp.mkdir(stateDir, { recursive: true });
  const file = stateFileFor(stateDir);
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state), "utf8");
  await fsp.rename(tmp, file);
}

/**
 * 下载并校验。返回时 `targetFile` 已是校验通过的完整文件。
 * 中断抛 {@link DownloadStopped}，校验失败抛 {@link DownloadChecksumError}，其余是网络或磁盘错误。
 */
export async function downloadUpdateFile(opts: DownloadOptions): Promise<void> {
  const { url, size, sha512, targetFile, stateDir, fetch, signal } = opts;
  const chunkSize = opts.chunkSize ?? 4 * 1024 * 1024;
  const partFile = partFileFor(targetFile);
  await fsp.mkdir(stateDir, { recursive: true });

  // 差量模式下 segments 是「真正缺的区间」；否则是整份按 chunkSize 切块。
  let segments = opts.needs === undefined ? planSegments(size, chunkSize) : mergeSegments(opts.needs, chunkSize);
  let baseline = opts.needs === undefined ? 0 : size - totalOf(segments);

  // 上一轮已经下完并校验通过：直接复用，不再发一个字节。
  if (await fileMatches(targetFile, sha512)) {
    await clearDownloadArtifacts(targetFile, stateDir);
    return;
  }

  // 状态里存的是归一化后的区间，续传比对的也必须是它；否则差量模式下永远对不上，每回都从头下。
  const stored = await readDownloadState(stateDir, {
    url,
    sha512,
    size,
    ...(opts.needs === undefined ? {} : { needs: segments }),
  });
  const state: DownloadState = stored ?? {
    url,
    sha512,
    size,
    chunkSize,
    etag: null,
    lastModified: null,
    done: [],
    needs: segments,
  };
  state.chunkSize = chunkSize;
  // 块大小改过就不认旧下标，避免把长度不同的块当成已完成。
  const done = new Set<number>(
    stored !== null && stored.chunkSize === chunkSize ? stored.done.filter((i) => i < segments.length) : [],
  );
  state.done = [...done];

  // 差量起点：把旧安装包垫进 .part，命中的块就不用下载了。
  if (stored === null && opts.needs !== undefined && opts.seedFile !== null && opts.seedFile !== undefined) {
    if (!(await seedPart(opts.seedFile, partFile, size))) {
      // 旧包读不了：差量作废，老老实实整份重下。
      segments = planSegments(size, chunkSize);
      baseline = 0;
      done.clear();
    }
  }
  state.needs = segments;

  const meter = new SpeedMeter(transferredOf(segments, done) + baseline);
  // force 用于收尾：节流会把最后一个点吞掉，进度条就会停在 8x% 然后突然跳到「就绪」。
  const report = (force = false) => {
    const progress = meter.snapshot(size, force);
    if (progress !== null) opts.onProgress?.(progress);
  };

  const fd = await openPart(partFile, size);
  try {
    let i = 0;
    while (i < segments.length) {
      if (done.has(i)) {
        i++;
        continue;
      }
      if (signal.aborted) throw new DownloadStopped();
      const seg = segments[i]!;
      const headers: Record<string, string> = { Range: `bytes=${seg.from}-${seg.to}` };
      // 暂停期间服务器换了包时，If-Range 让它回 200 全量，而不是把两个版本拼成坏包。
      const validator = state.etag ?? state.lastModified;
      if (validator !== null) headers["If-Range"] = validator;

      const res = await fetch(url, headers, signal);
      rememberValidators(state, res.headers);

      if (res.status === 206) {
        let offset = seg.from;
        for await (const chunk of res.body) {
          if (signal.aborted) throw new DownloadStopped();
          const room = seg.to - offset + 1;
          if (room <= 0) break;
          const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
          await writeFully(fd, slice, offset);
          offset += slice.length;
          meter.add(slice.length);
          report();
        }
        if (offset <= seg.to) throw new Error(`range ${seg.from}-${seg.to} ended early at ${offset}`);
        done.add(i);
      } else if (res.status === 200) {
        // 服务器不认 Range（或 If-Range 判定失效）：整份重写一遍。
        const length = Number(res.headers["content-length"] ?? "0");
        if (Number.isFinite(length) && length > 0 && length !== size) {
          throw new Error(`unexpected content-length ${length}, expected ${size}`);
        }
        await fd.truncate(0);
        done.clear();
        // 整份重写：差分区间作废，下标改成全量块。
        segments = planSegments(size, chunkSize);
        state.needs = segments;
        meter.reset(0);
        let offset = 0;
        for await (const chunk of res.body) {
          if (signal.aborted) throw new DownloadStopped();
          if (offset + chunk.length > size) break;
          await writeFully(fd, chunk, offset);
          offset += chunk.length;
          meter.add(chunk.length);
          report();
        }
        if (offset !== size) throw new Error(`short body ${offset}/${size}`);
        for (let j = 0; j < segments.length; j++) done.add(j);
        state.done = [...done];
        await writeState(stateDir, state);
        break;
      } else if (res.status === 416) {
        // 区间超出服务器上的文件：状态过期，整份重来一次。
        await fd.truncate(0);
        done.clear();
        segments = planSegments(size, chunkSize);
        meter.reset(0);
        state.etag = null;
        state.lastModified = null;
        state.needs = segments;
        state.done = [];
        await writeState(stateDir, state);
        i = 0;
        continue;
      } else {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }

      state.done = [...done];
      await writeState(stateDir, state);
      i++;
    }
  } finally {
    await fd.close().catch(() => undefined);
  }

  report(true);
  const actual = await sha512File(partFile);
  if (actual !== sha512) {
    await clearDownloadArtifacts(targetFile, stateDir);
    throw new DownloadChecksumError(sha512, actual);
  }
  await fsp.rename(partFile, targetFile);
  await fsp.rm(stateFileFor(stateDir), { force: true });
}

function rememberValidators(state: DownloadState, headers: Record<string, string>): void {
  if (state.etag === null) state.etag = headers["etag"] ?? null;
  if (state.lastModified === null) state.lastModified = headers["last-modified"] ?? null;
}

async function openPart(partFile: string, size: number): Promise<fsp.FileHandle> {
  try {
    const handle = await fsp.open(partFile, "r+");
    const stat = await handle.stat();
    if (stat.size !== size) await handle.truncate(size);
    return handle;
  } catch {
    const handle = await fsp.open(partFile, "w+");
    await handle.truncate(size);
    return handle;
  }
}

async function writeFully(fd: fsp.FileHandle, buf: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < buf.length) {
    const { bytesWritten } = await fd.write(buf, written, buf.length - written, position + written);
    if (bytesWritten <= 0) throw new Error("short write");
    written += bytesWritten;
  }
}

async function fileMatches(file: string, sha512: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size <= 0) return false;
    return (await sha512File(file)) === sha512;
  } catch {
    return false;
  }
}

function totalOf(segments: readonly Segment[]): number {
  return segments.reduce((sum, seg) => sum + (seg.to - seg.from + 1), 0);
}

/** 把旧安装包复制成 `.part` 的起始内容，供差量模式下命中块直接复用。 */
async function seedPart(seedFile: string, partFile: string, size: number): Promise<boolean> {
  try {
    // 已有半成品（上一轮暂停留下的）：它是更新的，不能覆盖。
    if ((await fsp.stat(partFile)).size > 0) return true;
  } catch {
    // 没有 .part，按下面的方式铺底。
  }
  try {
    const src = await fsp.stat(seedFile);
    if (!src.isFile() || src.size <= 0) return false;
    await fsp.copyFile(seedFile, partFile);
    const handle = await fsp.open(partFile, "r+");
    try {
      await handle.truncate(size);
    } finally {
      await handle.close().catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 主进程用的字节流入口：Electron `net`，因此沿用系统代理设置。
 * `net` 只在 app ready 后可用，所以延迟 require —— 单测不会碰它。
 */
export function createElectronRangeFetch(): RangeFetch {
  return async (url, headers, signal) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { net } = require("electron") as typeof import("electron");
    return new Promise<RangeResponse>((resolve, reject) => {
      const request = net.request({ url, method: "GET", redirect: "follow" });
      for (const [key, value] of Object.entries(headers)) request.setHeader(key, value);
      const onAbort = () => {
        request.abort();
        reject(new DownloadStopped());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      request.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      request.on("response", (response) => {
        const plain: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          plain[key.toLowerCase()] = Array.isArray(value) ? (value[0] ?? "") : String(value);
        }
        resolve({
          status: response.statusCode,
          headers: plain,
          body: (async function* () {
            // Electron 的 IncomingMessage 类型没带 asyncIterator，这里自己搭个数据队列。
            const queue: Buffer[] = [];
            let finished = false;
            let failure: unknown = null;
            let wake: (() => void) | null = null;
            const notify = () => {
              const resume = wake;
              wake = null;
              resume?.();
            };
            response.on("data", (chunk: Buffer) => {
              queue.push(Buffer.from(chunk));
              notify();
            });
            response.on("end", () => {
              finished = true;
              notify();
            });
            response.on("error", (err: Error) => {
              failure = err;
              finished = true;
              notify();
            });
            try {
              for (;;) {
                const next = queue.shift();
                if (next !== undefined) {
                  yield next;
                  continue;
                }
                if (failure !== null) throw failure;
                if (finished) return;
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          })(),
        });
      });
      request.end();
    });
  };
}

/** 每 250ms 出一个进度点，速度取最近 8 个点的平均。 */
class SpeedMeter {
  private transferred: number;
  private windowStart = Date.now();
  private windowAdded = 0;
  private readonly samples: number[] = [];
  private lastEmit = 0;

  constructor(initial: number) {
    this.transferred = initial;
  }

  reset(initial: number): void {
    this.transferred = initial;
    this.windowAdded = 0;
    this.windowStart = Date.now();
    this.samples.length = 0;
  }

  add(delta: number): void {
    this.transferred += delta;
    this.windowAdded += delta;
  }

  snapshot(total: number, force = false): DownloadProgress | null {
    const now = Date.now();
    const elapsed = now - this.windowStart;
    if (elapsed >= 250) {
      this.samples.push((this.windowAdded * 1000) / elapsed);
      if (this.samples.length > 8) this.samples.shift();
      this.windowStart = now;
      this.windowAdded = 0;
    }
    if (!force && now - this.lastEmit < 250) return null;
    this.lastEmit = now;
    const speed =
      this.samples.length === 0 ? 0 : Math.round(this.samples.reduce((a, b) => a + b, 0) / this.samples.length);
    return { transferred: Math.min(total, this.transferred), total, bytesPerSecond: Math.max(0, speed) };
  }
}
