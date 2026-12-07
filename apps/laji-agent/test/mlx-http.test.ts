// 本机 MLX 客户端：不设自己的超时、FormData 自己序列化、错误原文能带回来。
import http from "node:http";
import { describe, expect, it } from "vitest";

import { mlxFetch, mlxRefusal } from "../src/main/mlx-http";

/** 起一个只服务一次的本地服务，把收到的请求交给 `handle`。 */
async function withServer(
  handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handle(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("mlxFetch", () => {
  it("等到慢响应也不放弃——出片时服务端要算完才回第一个字节", async () => {
    await withServer(
      (_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ slow: true }));
        }, 600);
      },
      async (base) => {
        const res = await mlxFetch(`${base}/v1/video/generations`, { body: JSON.stringify({ prompt: "x" }) });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ slow: true });
      },
    );
  });

  it("FormData 自己补 boundary 和 content-type，服务端能收到字段", async () => {
    let seenType = "";
    let seenField = "";
    await withServer(
      (req, _res, body) => {
        seenType = String(req.headers["content-type"] ?? "");
        seenField = body.includes('name="image"') ? "image" : body.includes('name="prompt"') ? "prompt" : "";
        _res.writeHead(200, { "content-type": "application/json" });
        _res.end("{}");
      },
      async (base) => {
        const form = new FormData();
        form.append("prompt", "改红色");
        form.append("image", new Blob([Buffer.from("png")], { type: "image/png" }), "a.png");
        const res = await mlxFetch(`${base}/v1/images/edits`, { body: form });
        expect(res.status).toBe(200);
      },
    );
    expect(seenType).toContain("multipart/form-data");
    expect(seenType).toContain("boundary=");
    expect(seenField).toBe("image");
  });

  it("连不上时把系统错误码带回来，而不是一句 fetch failed", async () => {
    // 61112 上没有服务；端口刚放过，连接会被直接拒。
    await expect(mlxFetch("http://127.0.0.1:61112/v1/video/generations", { body: "{}" })).rejects.toThrow(/ECONNREFUSED/);
  });

  it("abort 之后立刻失败，不留悬挂请求", async () => {
    const ctrl = new AbortController();
    await withServer(
      () => {
        /* 永不响应 */
      },
      async (base) => {
        const p = mlxFetch(`${base}/v1/video/generations`, { body: "{}", signal: ctrl.signal });
        ctrl.abort();
        await expect(p).rejects.toThrow(/已取消/);
      },
    );
  });
});

describe("mlxRefusal", () => {
  it("显存不够时说人话", () => {
    expect(mlxRefusal(503, '{"error":{"type":"out_of_memory"}}')).toContain("显存");
  });

  it("其他拒绝带上状态码和原文", () => {
    expect(mlxRefusal(400, "bad size")).toBe("本地模型拒了这次请求（HTTP 400）：bad size");
  });
});
