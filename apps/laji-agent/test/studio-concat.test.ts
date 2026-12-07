// 成片拼接的落盘层回归：路径归一、缺镜跳过、单镜直出、没有 ffmpeg 时说清原因。
//
// 真正的 ffmpeg 拼接不在这里跑（那要一段真视频），只验「外壳」——它决定
// 界面拿到的是 ok 还是 error，错了用户只会看到一句没头没尾的失败。

import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { concatShots, insideWorkspace } from "../src/main/studio-concat";

let workspace = "";

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "laji-concat-"));
});

afterEach(async () => {
  if (workspace !== "") await rm(workspace, { recursive: true, force: true });
});

async function fakeShot(rel: string, bytes = "not-a-real-mp4"): Promise<void> {
  const abs = path.join(workspace, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
}

describe("insideWorkspace", () => {
  it("去绝对前缀，保留正常相对路径", () => {
    expect(insideWorkspace("/产物/a.mp4")).toBe("产物/a.mp4");
    expect(insideWorkspace("产物/b.mp4")).toBe("产物/b.mp4");
  });

  it("空串和往上的路径一律判逃逸", () => {
    expect(insideWorkspace("")).toBeNull();
    expect(insideWorkspace("  ")).toBeNull();
    expect(insideWorkspace("../outside.mp4")).toBeNull();
    expect(insideWorkspace("产物/../../x.mp4")).toBeNull();
  });
});

describe("concatShots", () => {
  it("一镜没出片就直说，不生成空文件", async () => {
    const out = await concatShots(workspace, { parts: ["", ""] }, {});
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toContain("还没有出片的镜头");
    expect(out.skipped).toEqual([]);
  });

  it("只有一镜就直接当整集，不为一段白跑转码", async () => {
    await fakeShot("产物/shot-01.mp4", "bytes-of-one");
    const out = await concatShots(workspace, { parts: ["产物/shot-01.mp4"] }, {});
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.parts).toBe(1);
    expect(out.relPath.endsWith(".mp4")).toBe(true);
    expect(await readFile(path.join(workspace, out.relPath), "utf8")).toBe("bytes-of-one");
  });

  it("没出片的那几镜跳过，并带回名字", async () => {
    await fakeShot("产物/shot-01.mp4", "one");
    const out = await concatShots(workspace, { parts: ["", "产物/缺.mp4", "产物/shot-01.mp4"] }, {});
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.parts).toBe(1);
    expect(out.skipped).toEqual(["产物/缺.mp4"]);
  });

  it("多镜找不到 ffmpeg 时把原因说清，而不是只报失败", async () => {
    await fakeShot("产物/shot-01.mp4", "one");
    await fakeShot("产物/shot-02.mp4", "two");
    const out = await concatShots(
      workspace,
      { parts: ["产物/shot-01.mp4", "产物/shot-02.mp4"] },
      { LAJI_FFMPEG: "/nonexistent/ffmpeg" },
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toContain("拼不起来");
  });

  it("输出名不给就跑产物目录，给了就按给的落", async () => {
    await fakeShot("产物/shot-01.mp4", "one");
    const out = await concatShots(
      workspace,
      { parts: ["产物/shot-01.mp4"], filename: "产物/第1集-成片" },
      {},
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.relPath).toBe("产物/第1集-成片.mp4");
  });
});
