// 创造模式「生图」的回归锁。
//
// 锁三件事：参数必须真的进请求体、产物必须是图而不是 mp4、失败必须把 provider 原文带回。
// 第三件尤其重要——图片接口是同步的，一次失败就是一次失败，界面不能假装在跑。

import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { studioGenerate } from "../src/main/studio-generate";
import { studioGenerateImage } from "../src/main/studio-generate-image";

interface Seen {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  /** multipart 请求（本机图生图）把表单原样留下来；JSON 请求这里是 null。 */
  form?: FormData | null;
}

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");

/** 假 provider：一次往返回 b64 图，和真接口一样不给 job id、不用轮询。 */
function fakeImage(seen: Seen[], item: Record<string, unknown> = { b64_json: PNG_B64, media_type: "image/png" }) {
  return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = init?.method ?? "GET";
    seen.push({
      url: u,
      method,
      body: init?.body && !(init.body instanceof FormData) ? JSON.parse(String(init.body)) : null,
      ...(init?.body instanceof FormData ? { form: init.body } : {}),
    });
    return new Response(JSON.stringify({ data: [item] }), { status: 200 });
  };
}

async function workspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "laji-studio-img-"));
}

const ENV = { OPENROUTER_API_KEY: "sk-test" };

describe("studioGenerateImage（工作台自己出图）", () => {
  it("参数结构化送进请求体，产物按 png 落进工作区", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];

    const out = await studioGenerateImage(
      ws,
      { prompt: "分镜关键帧：雨夜霓虹街区", model: "Seedream 4.5", resolution: "1080p", aspectRatio: "9:16" },
      ENV,
      fakeImage(seen) as unknown as typeof fetch,
    );

    const submit = seen.find((r) => r.method === "POST");
    expect(submit?.url).toBe("https://openrouter.ai/api/v1/images");
    expect(submit?.body).toMatchObject({
      model: "bytedance-seed/seedream-4.5",
      prompt: "分镜关键帧：雨夜霓虹街区",
      n: 1,
      response_format: "b64_json",
      aspect_ratio: "9:16",
      resolution: "2K",
    });

    expect(out.ok).toBe(true);
    expect(out.relPath).toMatch(/^产物\/.+\.png$/);
    const written = await readdir(path.join(ws, "产物"));
    expect(written).toHaveLength(1);
    expect((await readFile(path.join(ws, "产物", written[0]!))).equals(Buffer.from(PNG_BYTES))).toBe(true);
  }, 20_000);

  it("kind=image 从生成入口分出去，不会打到视频接口", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];

    const out = await studioGenerate(
      ws,
      { prompt: "一张海报", kind: "image", model: "GPT-Image 1" },
      ENV,
      fakeImage(seen) as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(seen.every((r) => !r.url.includes("/api/v1/videos"))).toBe(true);
    expect(seen[0]?.body).toMatchObject({ model: "openai/gpt-image-1" });
    expect(out.relPath?.endsWith(".png")).toBe(true);
  }, 20_000);

  it("只发模型真吃的参数：不认得分档就取最近的一档", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];

    // Seedream 最小只到 1K，工作台选 480p 不能把 768 这种档位直接挺过去换 400。
    await studioGenerateImage(
      ws,
      { prompt: "x", model: "Seedream 4.5", resolution: "480p", aspectRatio: "21:9" },
      ENV,
      fakeImage(seen) as unknown as typeof fetch,
    );
    expect(seen[0]?.body).toMatchObject({ resolution: "1K", aspect_ratio: "21:9" });

    // gpt-image 不吃 resolution；分辨率选项换成画质档，16:9 也不在它比例表里，退到 auto。
    const seen2: Seen[] = [];
    await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1", resolution: "1080p", aspectRatio: "16:9" },
      ENV,
      fakeImage(seen2) as unknown as typeof fetch,
    );
    expect(seen2[0]?.body).not.toHaveProperty("resolution");
    expect(seen2[0]?.body).toMatchObject({ aspect_ratio: "auto", quality: "high" });

    const seen2b: Seen[] = [];
    await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1", resolution: "480p" },
      ENV,
      fakeImage(seen2b) as unknown as typeof fetch,
    );
    expect(seen2b[0]?.body).toMatchObject({ quality: "low" });

    // 自己填的陌生 slug：能力未知，只发最小必填字段。
    const seen3: Seen[] = [];
    await studioGenerateImage(
      ws,
      { prompt: "x", model: "some-vendor/unknown-image-1", resolution: "1080p", aspectRatio: "9:16" },
      ENV,
      fakeImage(seen3) as unknown as typeof fetch,
    );
    expect(seen3[0]?.body).not.toHaveProperty("resolution");
    expect(seen3[0]?.body).not.toHaveProperty("aspect_ratio");
  }, 20_000);

  it("本机 Qwen-Image 走本地端点：不要 key，尺寸按画幅算", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];

    const out = await studioGenerateImage(
      ws,
      { prompt: "一只红苹果", model: "本地 · Qwen-Image（MLX）", resolution: "1080p", aspectRatio: "9:16" },
      {},
      fakeImage(seen) as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1:11234/v1/images/generations");
    expect(seen[0]?.body).toMatchObject({
      model: "Qwen-Image-2.1-MLX-Serve-4bit",
      prompt: "一只红苹果",
      size: "1088x1920",
      n: 1,
    });
    expect(out.relPath?.endsWith(".png")).toBe(true);
  }, 20_000);

  it("本机出图带参考图：走 edits 的 multipart，多张一起送", async () => {
    const ws = await workspace();
    await writeFile(path.join(ws, "ref.png"), PNG_BYTES);
    const seen: Seen[] = [];

    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "本地 · Qwen-Image（MLX）", refs: ["ref.png"] },
      {},
      fakeImage(seen) as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(seen[0]?.url).toBe("http://127.0.0.1:11234/v1/images/edits");
    expect(seen[0]?.method).toBe("POST");
    const form = seen[0]?.form;
    expect(form?.getAll("image") ?? []).toHaveLength(1);
    expect(form?.get("model")).toBe("Qwen-Image-2.1-MLX-Serve-4bit");
    expect(form?.get("n")).toBe("1");
    expect(form?.has("size")).toBe(true);
  }, 20_000);

  it("provider 只给 url 时自己去下载", async () => {
    const ws = await workspace();
    const seen: Seen[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === "https://cdn.example/i.png") {
        seen.push({ url: u, method: "GET", body: null });
        return new Response(PNG_BYTES, { status: 200 });
      }
      return fakeImage(seen, { url: "https://cdn.example/i.png", media_type: "image/png" })(url, init);
    }) as unknown as typeof fetch;

    const out = await studioGenerateImage(ws, { prompt: "x", model: "GPT-Image 1" }, ENV, fetchImpl);

    expect(out.ok).toBe(true);
    expect(seen.some((r) => r.method === "GET" && r.url === "https://cdn.example/i.png")).toBe(true);
  }, 20_000);

  it("参考图进 input_references；视频当参考在本地就拦下", async () => {
    const ws = await workspace();
    await writeFile(path.join(ws, "ref.png"), PNG_BYTES);
    await writeFile(path.join(ws, "clip.mp4"), new Uint8Array([0, 0, 0, 24]));
    const seen: Seen[] = [];

    const ok = await studioGenerateImage(
      ws,
      { prompt: "换风格", model: "Seedream 4.5", refs: ["ref.png"] },
      ENV,
      fakeImage(seen) as unknown as typeof fetch,
    );
    expect(ok.ok).toBe(true);
    const refs = seen[0]?.body?.input_references as { image_url: { url: string } }[];
    expect(refs).toHaveLength(1);
    expect(refs[0]!.image_url.url.startsWith("data:image/png;base64,")).toBe(true);

    const blocked = await studioGenerateImage(
      ws,
      { prompt: "换风格", model: "Seedream 4.5", refs: ["clip.mp4"] },
      ENV,
      fakeImage([]) as unknown as typeof fetch,
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("只把图片发给模型");
  }, 20_000);

  it("provider 报失败时把原文带回来，不假装成功", async () => {
    const ws = await workspace();
    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1" },
      ENV,
      (async () => new Response("content_policy_violation", { status: 400 })) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("HTTP 400");
    expect(out.error).toContain("content_policy_violation");
  }, 20_000);

  it("没图可写时明确报错，不落一个空文件", async () => {
    const ws = await workspace();
    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1" },
      ENV,
      fakeImage([], {}) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("既没有 b64_json 也没有 url");
    expect(await readdir(ws)).toHaveLength(0);
  }, 20_000);

  it("认不出的模型名与缺失的 key 都给可操作的说明", async () => {
    const ws = await workspace();
    const wrongModel = await studioGenerateImage(ws, { prompt: "x", model: "DALL·E 9" }, ENV);
    expect(wrongModel.ok).toBe(false);
    expect(wrongModel.error).toContain("认不出图片模型");
    expect(wrongModel.error).toContain("gpt-image 1");

    const noKey = await studioGenerateImage(ws, { prompt: "x", model: "GPT-Image 1" }, {});
    expect(noKey.ok).toBe(false);
    expect(noKey.error).toContain("OPENROUTER_API_KEY");
  }, 20_000);

  it("挡住跳出工作区的输出路径", async () => {
    const ws = await workspace();
    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1", filename: "../escape.png" },
      ENV,
      fakeImage([]) as unknown as typeof fetch,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toContain("不能跳出工作区");
  }, 20_000);

  it("用户点停止时是 canceled，不是失败", async () => {
    const ws = await workspace();
    const gate = new AbortController();
    gate.abort();
    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "GPT-Image 1" },
      ENV,
      (async () => {
        throw new DOMException("aborted", "AbortError");
      }) as unknown as typeof fetch,
      gate.signal,
    );
    expect(out.ok).toBe(false);
    expect(out.canceled).toBe(true);
    expect(out.error).toBeUndefined();
  }, 20_000);

  it("多张参考图一起送进 edits", async () => {
    const ws = await workspace();
    await writeFile(path.join(ws, "a.png"), PNG_BYTES);
    await writeFile(path.join(ws, "b.png"), PNG_BYTES);
    const seen: Seen[] = [];

    const out = await studioGenerateImage(
      ws,
      { prompt: "合成一张海报", model: "本地 · Qwen-Image（MLX）", refs: ["a.png", "b.png"] },
      {},
      fakeImage(seen) as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(seen[0]?.form?.getAll("image")).toHaveLength(2);
  }, 20_000);

  it("超过模型参考上限：发请求之前就拦下", async () => {
    const ws = await workspace();
    const names = ["1", "2", "3", "4", "5"].map((n) => `r${n}.png`);
    for (const name of names) await writeFile(path.join(ws, name), PNG_BYTES);
    const seen: Seen[] = [];

    const out = await studioGenerateImage(
      ws,
      { prompt: "x", model: "本地 · Qwen-Image（MLX）", refs: names },
      {},
      fakeImage(seen) as unknown as typeof fetch,
    );

    expect(out.ok).toBe(false);
    expect(out.error).toContain("最多 4 张");
    expect(seen).toHaveLength(0);
  }, 20_000);
});
