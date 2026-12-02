import * as fsp from "node:fs/promises";
import * as zlib from "node:zlib";
import { createHash } from "node:crypto";

import type { Segment } from "./update-download";
import { mergeSegments } from "./update-download";

/**
 * 差量下载的「哪些块必须下载」计算。
 *
 * electron-builder 的 `.blockmap` 就是 gzip 过的 JSON（v1 是明文），内容是新安装包
 * 按块切的 sha256。旧安装包尾部内嵌自己的 blockmap，但读它要解 NSIS 的载荷格式，
 * 这里换成更直接的办法：拿新包的块表，按**同一绝对偏移**去读旧包算 sha256，
 * 对不上才下载。偏移网格一致时命中率很高；不一致最多多下几块，结果永远正确。
 */

export interface BlockMapJson {
  version: string;
  files: Array<{
    name: string;
    offset?: number;
    checksums: string[];
    sizes: number[];
  }>;
}

export interface DifferentialPlan {
  /** 必须从服务器下载的区间（已按 chunkSize 切分，最长 chunkSize）。 */
  needs: Segment[];
  /** 旧包里直接可用的字节数，只用于进度起点。 */
  reusedBytes: number;
  /** 需要下载的字节数。 */
  missingBytes: number;
}

const DEFAULT_CHUNK = 4 * 1024 * 1024;

/** 解析 `.blockmap`：v2 是 gzip 包 JSON，v1 是明文 JSON。解析不出来返回 null。 */
export function parseBlockMap(data: Buffer): BlockMapJson | null {
  let text: string | null = null;
  if (data.length > 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      text = zlib.gunzipSync(data).toString("utf8");
    } catch {
      return null;
    }
  } else {
    text = data.toString("utf8");
  }
  try {
    const raw = JSON.parse(text) as BlockMapJson;
    const file = raw.files?.[0];
    if (!Array.isArray(file?.checksums) || !Array.isArray(file?.sizes)) return null;
    if (file.checksums.length === 0 || file.checksums.length !== file.sizes.length) return null;
    if (!file.sizes.every((n) => Number.isInteger(n) && n > 0)) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 块表覆盖的字节数（块长之和）。与清单里的 size 不一致说明不是这个包的 blockmap。 */
export function blockMapLength(map: BlockMapJson): number {
  const file = map.files[0];
  if (file === undefined) return 0;
  return file.sizes.reduce((sum, n) => sum + n, 0);
}

/**
 * 逐块比对旧安装包，算出必须下载的区间。
 *
 * `oldFile` 为 null（首次升级，本地没有上一版安装包）时退化成整份下载。
 */
export async function planDifferential(opts: {
  newBlockMap: BlockMapJson;
  oldFile: string | null;
  /** 新包的完整大小；块表覆盖长度对不上就不做差量。 */
  size: number;
  chunkSize?: number;
}): Promise<DifferentialPlan> {
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK;
  const file = opts.newBlockMap.files[0];
  const all: DifferentialPlan = {
    needs: mergeSegments([{ from: 0, to: Math.max(0, opts.size - 1) }], chunkSize),
    reusedBytes: 0,
    missingBytes: opts.size,
  };
  if (file === undefined || opts.size <= 0) return all;
  if (blockMapLength(opts.newBlockMap) + (file.offset ?? 0) !== opts.size) return all;
  if (opts.oldFile === null) return all;

  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(opts.oldFile, "r");
  } catch {
    return all;
  }

  try {
    const oldSize = (await handle.stat()).size;
    const base = file.offset ?? 0;
    const needs: Segment[] = [];
    let reusedBytes = 0;
    let position = base;
    for (let i = 0; i < file.sizes.length; i += 1) {
      const length = file.sizes[i]!;
      const from = position;
      const to = position + length - 1;
      position += length;
      if (to >= opts.size) {
        // 块跑出了文件末尾：包和块表对不上，整份重下。
        return all;
      }
      const reuse = from + length <= oldSize && (await hashRange(handle, from, length)) === file.checksums[i];
      if (reuse) {
        reusedBytes += length;
      } else {
        needs.push({ from, to });
      }
    }
    if (needs.length === 0) return { needs: [], reusedBytes, missingBytes: 0 };
    return {
      needs: mergeSegments(needs, chunkSize),
      reusedBytes,
      missingBytes: needs.reduce((sum, s) => sum + (s.to - s.from + 1), 0),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 把相邻（或相接）的区间合成一条，再按 chunkSize 切开。 */
export { mergeSegments };

async function hashRange(handle: fsp.FileHandle, from: number, length: number): Promise<string> {
  // 单块一般 4 MiB：一次读完比流式省事，峰值也只在几百 KiB～几 MiB。
  const buf = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buf, read, length - read, from + read);
    if (bytesRead <= 0) return "";
    read += bytesRead;
  }
  return createHash("sha256").update(buf).digest("hex");
}
