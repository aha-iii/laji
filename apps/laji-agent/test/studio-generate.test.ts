// 创造模式「直连生成」的回归锁。
//
// 锁的是这条分界线：工作台参数必须真的进请求体。一旦有人把时长/画幅改回「拼进提示词的
// 一句话」，这里会红——那正是它退回壳的时候。

import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { setAvailableGb } from "../src/main/studio-budget";
import { studioGenerate } from "../src/main/studio-generate";
import type { MlxEncodeJob } from "../src/main/studio-generate-mlx";

interface Seen {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/** 假 provider：提交即排队，轮询即完成，下载返回 8 字节的假 mp4。 */
function fakeProvider(seen: Seen[], status = "completed") {
  return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = init?.method ?? "GET";
    seen.push({ url: u, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (method === "POST" && u.endsWith("/api/v1/videos")) {
      return new Response(JSON.stringify({ id: "job-1", status: "queued" }), { status: 200 });
    }
    if (u.includes("/api/v1/videos/job-1")) {
      return new Response(
        JSON.stringify({ id: "job-1", status, unsigned_urls: ["https://cdn.example/y.mp4"] }),
        { status: 200 },
      );
    }
    return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200 });
  };
}

async function workspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "laji-studio-gen-"));
}

const ENV = { OPENROUTER_API_KEY: "sk-test" };

describe("studioGenerate（工作台自己出片）", () => {
  // 可用显存是模块级状态：默认值要回到「谁也没说过」的状态，不然用例会互相影响。
  beforeEach(() => setAvailableGb(null));
  it("把工作台参数结构化送进请求体，产物落到工作区", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];

    const out = await studioGenerate(
      ws,
      { prompt: "雨夜街区的霓虹招牌", model: "Seedance 2.0", duration: 10, aspectRatio: "9:16" },
      ENV,
      fakeProvider(seen) as unknown as typeof fetch,
    );

    const submit = seen.find((r) => r.method === "POST");
    expect(submit?.body).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      prompt: "雨夜街区的霓虹招牌",
      duration: 10,
      aspect_ratio: "9:16",
    });

    expect(out.ok).toBe(true);
    expect(out.relPath).toBe(`产物/${out.relPath?.split("/").pop()}`);
    const written = await readdir(path.join(ws, "产物"));
    expect(written).toHaveLength(1);
    expect((await readFile(path.join(ws, "产物", written[0]!))).byteLength).toBe(8);
  }, 20_000);

  it("provider 报失败时把原文带回来，不假装成功", async () => {
    const ws = await workspace();
    const out = await studioGenerate(
      ws,
      { prompt: "x", model: "Seedance 2.0" },
      ENV,
      fakeProvider([], "failed") as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("失败");
  }, 20_000);

  it("挡住跳出工作区的输出路径", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "x", model: "Seedance 2.0", filename: "../evil.mp4" },
      ENV,
      fakeProvider(seen) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("跳出工作区");
    expect(seen).toHaveLength(0);
  });

  it("参考图按参考模式进 frame_images / input_references", async () => {
    const ws = await workspace();
    await mkdir(path.join(ws, "素材"), { recursive: true });
    // 1x1 透明 PNG，只要能被读成 data URL 就够。
    const tiny = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await writeFile(path.join(ws, "素材", "ref.png"), Buffer.from(tiny, "base64"));

    const first: Seen[] = [];
    await studioGenerate(
      ws,
      { prompt: "让这张图动起来", model: "Seedance 2.0", refs: ["素材/ref.png"], refMode: "首帧" },
      ENV,
      fakeProvider(first) as unknown as typeof fetch,
    );
    const firstBody = first.find((r) => r.method === "POST")?.body;
    expect(firstBody?.frame_images).toHaveLength(1);
    expect(firstBody?.frame_images).toMatchObject([{ frame_type: "first_frame", type: "image_url" }]);
    expect(firstBody?.input_references).toBeUndefined();

    const second: Seen[] = [];
    await studioGenerate(
      ws,
      { prompt: "保持人物一致", model: "Seedance 2.0", refs: ["素材/ref.png"], refMode: "全能参考" },
      ENV,
      fakeProvider(second) as unknown as typeof fetch,
    );
    const secondBody = second.find((r) => r.method === "POST")?.body;
    expect(secondBody?.input_references).toHaveLength(1);
    expect(secondBody?.frame_images).toBeUndefined();
  }, 30_000);

  it("参考图丢了就明确失败，不空着图去打请求", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "x", model: "Seedance 2.0", refs: ["素材/none.png"] },
      ENV,
      fakeProvider(seen) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("参考图");
    expect(seen).toHaveLength(0);
  });

  it("视频当图片参考就在本地拦下，不去打一段读不懂的 400", async () => {
    const ws = await workspace();
    await mkdir(path.join(ws, "素材"), { recursive: true });
    await writeFile(path.join(ws, "素材", "motion.mp4"), Buffer.from([0, 1]));
    const seen: Seen[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "x", model: "Seedance 2.0", refs: ["素材/motion.mp4"] },
      ENV,
      fakeProvider(seen) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("只把图片发给模型");
    expect(seen).toHaveLength(0);
  });

  it("认不出的模型名与缺失的 key 都给可操作的说明", async () => {
    const ws = await workspace();
    const fetchImpl = fakeProvider([]) as unknown as typeof fetch;

    const unknown = await studioGenerate(ws, { prompt: "x", model: "某个没接的模型" }, ENV, fetchImpl);
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("认不出");

    const noKey = await studioGenerate(ws, { prompt: "x", model: "Seedance 2.0" }, {}, fetchImpl);
    expect(noKey.ok).toBe(false);
    expect(noKey.error).toContain("OpenRouter API Key");
  });

  it("本地 MLX 模型走同步接口：不要 OpenRouter key，参数换成 width/height/num_frames", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    // 显存给足：这条锁的是「参数怎么进请求体」，不是预算怎么降档。
    setAvailableGb(200);
    const frames = 9;
    const width = 64;
    const height = 32;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      const data = Buffer.alloc(frames * width * height * 3, 7).toString("base64");
      return new Response(
        JSON.stringify({ created: 0, frames, width, height, fps: 24, format: "rgb8", data }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const encoded: MlxEncodeJob[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "一只猫在窗台上", model: "本地 · LTX（MLX）", duration: 5, aspectRatio: "16:9" },
      { LAJI_MLX_BASE_URL: "http://127.0.0.1:11234" },
      fetchImpl,
      async (job) => {
        encoded.push(job);
        await mkdir(path.dirname(job.out), { recursive: true });
        await writeFile(job.out, Buffer.from([0, 1, 2, 3]));
        return {};
      },
    );

    expect(out.ok).toBe(true);
    expect(out.relPath).toMatch(/^产物\/.+\.mp4$/);
    const submit = seen[0];
    expect(submit?.url).toBe("http://127.0.0.1:11234/v1/video/generations");
    expect(submit?.body).toMatchObject({
      model: "LTX-2.5-MLX-Serve-4bit",
      prompt: "一只猫在窗台上",
      width: 1280,
      height: 736,
      num_frames: 121,
    });
    expect(encoded).toHaveLength(1);
    expect(encoded[0]).toMatchObject({ width: 64, height: 32, fps: 24 });
    expect((await readFile(path.join(ws, "产物", path.basename(out.relPath ?? "")))).byteLength).toBe(4);
  }, 20_000);

  it("本地显存不够时退到 turbo 档重发一次，并把降级说明带回来", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    // 预算先认为装得下（否则会提前降到 3 秒，就测不到重试那一跳了）。
    setAvailableGb(60);
    const frames = 9;
    const width = 64;
    const height = 32;
    const refusal =
      "1120x480 x 243 frames needs ~51.6 GB (16.6 GB DiT + 34.9 GB for 39135 sequence rows with the fast recipe's attention cache) but 45.1 GB is available: use a smaller canvas or fewer frames, or 'turbo', which keeps no attention cache.";
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      if (seen.length === 1) return new Response(JSON.stringify({ error: refusal }), { status: 400 });
      const data = Buffer.alloc(frames * width * height * 3, 7).toString("base64");
      return new Response(
        JSON.stringify({ created: 0, frames, width, height, fps: 24, format: "rgb8", data }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const out = await studioGenerate(
      ws,
      { prompt: "雨夜的街", model: "本地 · MiniMax（MLX）", duration: 10, aspectRatio: "21:9", resolution: "480p" },
      { LAJI_MLX_BASE_URL: "http://127.0.0.1:11234" },
      fetchImpl,
      async (job) => {
        await mkdir(path.dirname(job.out), { recursive: true });
        await writeFile(job.out, Buffer.from([0, 1, 2, 3]));
        return {};
      },
    );

    expect(seen).toHaveLength(2);
    expect(seen[0]?.body?.turbo).toBeUndefined();
    expect(seen[1]?.body).toMatchObject({ num_frames: 243, width: 1120, height: 480, turbo: true, steps: 4 });
    expect(out.ok).toBe(true);
    expect(out.note ?? "").toContain("turbo");
  }, 20_000);

  it("超长到拆段也救不回来时当场拒，不发请求白等二十分钟", async () => {
    setAvailableGb(200);
    const ws = await workspace();
    const seen: Seen[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "雨夜的街", model: "本地 · MiniMax（MLX）", duration: 200 },
      { LAJI_MLX_BASE_URL: "http://127.0.0.1:11234" },
      fakeProvider(seen) as unknown as typeof fetch,
    );
    expect(seen).toHaveLength(0);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("90.5");
  }, 20_000);

  it("音频生成还没接：直接拒，不拿视频模型出一段无声 mp4", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    const out = await studioGenerate(
      ws,
      { prompt: "一段轻音乐", model: "Seedance 2.0", kind: "audio" },
      ENV,
      fakeProvider(seen) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("音频");
    expect(seen).toHaveLength(0);
  }, 20_000);
});
