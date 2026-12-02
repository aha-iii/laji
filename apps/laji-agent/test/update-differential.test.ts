import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  blockMapLength,
  mergeSegments,
  parseBlockMap,
  planDifferential,
  type BlockMapJson,
} from "../src/main/update-differential";

/** 造一个和 payload 对得上的块表。 */
function mapOf(payload: Buffer, sizes: number[]): BlockMapJson {
  const checksums: string[] = [];
  let pos = 0;
  for (const size of sizes) {
    checksums.push(createHash("sha256").update(payload.subarray(pos, pos + size)).digest("hex"));
    pos += size;
  }
  return { version: "2", files: [{ name: "LajiAgent Setup.exe", offset: 0, checksums, sizes }] };
}

const NEW = Buffer.from("AAAABBBBCCCCDDDD");
const SIZES = [4, 4, 4, 4];

let dir = "";

beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "laji-diff-"));
});

afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

async function oldFile(name: string, content: Buffer): Promise<string> {
  const file = path.join(dir, name);
  await fsp.writeFile(file, content);
  return file;
}

describe("parseBlockMap", () => {
  it("解开 gzip 过的 v2 块表", () => {
    const raw = zlib.gzipSync(Buffer.from(JSON.stringify(mapOf(NEW, SIZES))));
    const map = parseBlockMap(raw);
    expect(map?.files[0]?.sizes).toEqual(SIZES);
    expect(blockMapLength(map!)).toBe(NEW.length);
  });

  it("也认 v1 的明文 JSON", () => {
    const map = parseBlockMap(Buffer.from(JSON.stringify(mapOf(NEW, SIZES))));
    expect(map?.files[0]?.checksums).toHaveLength(4);
  });

  it("不是块表就返回 null，不抛", () => {
    expect(parseBlockMap(Buffer.from("<html>404</html>"))).toBeNull();
    expect(parseBlockMap(zlib.gzipSync(Buffer.from("not json")))).toBeNull();
    expect(parseBlockMap(Buffer.from(JSON.stringify({ version: "2", files: [] })))).toBeNull();
    // 校验和与块长数量对不上
    expect(
      parseBlockMap(Buffer.from(JSON.stringify({ version: "2", files: [{ name: "a", checksums: ["x"], sizes: [1, 2] }] }))),
    ).toBeNull();
  });
});

describe("planDifferential", () => {
  const map = mapOf(NEW, SIZES);

  it("只有变化的块需要下载", async () => {
    // 前两块的字节和新版一样，后两块是旧的。
    const old = await oldFile("v1.exe", Buffer.concat([NEW.subarray(0, 8), Buffer.from("ZZZZWWWW")]));
    const plan = await planDifferential({ newBlockMap: map, oldFile: old, size: NEW.length });
    expect(plan.reusedBytes).toBe(8);
    expect(plan.missingBytes).toBe(8);
    expect(plan.needs).toEqual([{ from: 8, to: 15 }]);
  });

  it("没有旧安装包时退回整份下载", async () => {
    const plan = await planDifferential({ newBlockMap: map, oldFile: null, size: NEW.length });
    expect(plan.reusedBytes).toBe(0);
    expect(plan.needs).toEqual([{ from: 0, to: 15 }]);
  });

  it("块表与清单 size 对不上时不做差量", async () => {
    const old = await oldFile("v2.exe", NEW);
    const plan = await planDifferential({ newBlockMap: map, oldFile: old, size: NEW.length + 1 });
    expect(plan.needs).toEqual([{ from: 0, to: NEW.length }]);
    expect(plan.reusedBytes).toBe(0);
  });

  it("旧包比新包短时，缺的尾部都要下", async () => {
    const old = await oldFile("v3.exe", NEW.subarray(0, 8));
    const plan = await planDifferential({ newBlockMap: map, oldFile: old, size: NEW.length });
    expect(plan.needs).toEqual([{ from: 8, to: 15 }]);
  });

  it("按 chunkSize 切分并且相邻区间合并", async () => {
    const old = await oldFile("v4.exe", Buffer.from("ZZZZZZZZZZZZZZZZ"));
    const plan = await planDifferential({ newBlockMap: map, oldFile: old, size: NEW.length, chunkSize: 5 });
    // 4 块全不同 → 合并成 0-15 再按 5 字节切
    expect(plan.needs).toEqual([
      { from: 0, to: 4 },
      { from: 5, to: 9 },
      { from: 10, to: 14 },
      { from: 15, to: 15 },
    ]);
  });
});

describe("mergeSegments", () => {
  it("合并相接与重叠的区间", () => {
    expect(
      mergeSegments(
        [
          { from: 8, to: 11 },
          { from: 0, to: 3 },
          { from: 4, to: 7 },
        ],
        100,
      ),
    ).toEqual([{ from: 0, to: 11 }]);
  });
});
