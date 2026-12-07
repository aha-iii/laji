// 本机 MLX Serve 的 HTTP 客户端：不用全局 `fetch`。
//
// 为什么另写一个：`fetch`（undici）默认 `headersTimeout` 是 5 分钟——本地模型出片时
// 服务端要先把整段视频算完才回第一个字节，MiniMax 一条 21:9 / 5s 要 20 分钟，于是在
// 第 300 秒被客户端掐断，界面看到的是「fetch failed」，服务端日志是 `job cancelled:
// the client left`，两边都像是对方的问题。undici 的这两个超时只能通过自定义
// dispatcher 改，而 dispatcher 得引 undici 包；直接走 `node:http` 更省事，也顺便
// 能把 ECONNREFUSED / ECONNRESET 这种原文带回来。
//
// 只做需要的那点事：POST 一次、收完整响应体。不跟随重定向，不自动解压——本机模型
// 服务两样都不做。云端那条路仍然走全局 `fetch`，见 `studio-generate*.ts` 里的分流。

import http from "node:http";
import https from "node:https";

/** `Response` 里我们真正用到的那几样，好让单测继续注入假实现。 */
export interface MlxResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface MlxInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | FormData;
  /** 界面上的「停止」和超时都走这个；本地请求不设自己的超时。 */
  signal?: AbortSignal;
}

export type MlxHttp = (url: string, init?: MlxInit) => Promise<MlxResponse>;

/**
 * `FormData` 要自己序列化：`node:http` 不认它，boundary 也只有 `Request` 会给。
 * 用 `Request` 只借它的序列化能力，不发请求。
 */
async function bodyOf(body: string | FormData | undefined): Promise<{ bytes: Buffer; contentType?: string }> {
  if (body === undefined) return { bytes: Buffer.alloc(0) };
  if (typeof body === "string") return { bytes: Buffer.from(body) };
  const req = new Request("http://mlx.invalid/", { method: "POST", body });
  const contentType = req.headers.get("content-type") ?? undefined;
  return { bytes: Buffer.from(await req.arrayBuffer()), contentType };
}

/**
 * 本机服务拒掉请求时把原因说人话。
 *
 * `out_of_memory` 是这台机器最常见的一种：服务端只留一个常驻模型，切模型时旧的那个
 * 还占着显存又没法赶走，它就回 503 英文原文——直接摆给用户看等于没说。
 */
export function mlxRefusal(status: number, text: string): string {
  if (text.includes("out_of_memory")) {
    return "本机显存被另一个模型占着，换不过去：先把它卸了（菜单栏托盘 > Models > eject）或等一分钟空闲，再点一次生成";
  }
  const detail = mlxMessage(text);
  // 显存不够的 400 自己会带一段「多少 GB 需要 / 多少 GB 可用」的英文长句：
  // 留着原话当依据，但前面先说清楚该怎么办。
  if (MEMORY_REFUSAL.test(detail)) {
    return `本机显存不够跑这一单（已经试过 turbo 和 480P 两档，只是当前这个画布和时长实在装不下）：${detail.slice(0, 400)}。把分辨率切到 480P、时长降到 3 秒左右再试`;
  }
  return `本地模型拒了这次请求（HTTP ${status}）：${detail.slice(0, 500)}`;
}

/** 显存不够的拒单：引擎会说「needs ~51.6 GB but 45.1 GB is available」。 */
const MEMORY_REFUSAL = /GB is available|free GPU memory|attention cache|needs ~/i;

/**
 * 从服务端的 JSON 信封里把真正那句话拆出来：`{error:{message}}`、`{error:"..."}`、
 * `{message:"..."}` 都见过，别再把一整坨 JSON 糊在界面上。
 */
function mlxMessage(text: string): string {
  try {
    const body = JSON.parse(text) as unknown;
    const pick = (v: unknown, depth = 0): string => {
      if (depth > 3) return "";
      if (typeof v === "string") return v;
      if (v === null || typeof v !== "object") return "";
      const rec = v as Record<string, unknown>;
      for (const key of ["message", "error", "detail", "reason"]) {
        const got = pick(rec[key], depth + 1);
        if (got !== "") return got;
      }
      return "";
    };
    const got = pick(body).trim();
    if (got !== "") return got;
  } catch {
    // 不是 JSON：就按原文截断，总比什么都不说强。
  }
  return text.trim();
}

function reasonOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const code = (e as NodeJS.ErrnoException).code;
  return code === undefined ? e.message : `${code}：${e.message}`;
}

export const mlxFetch: MlxHttp = async (input, init = {}) => {
  const url = new URL(input);
  const { bytes, contentType } = await bodyOf(init.body);
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (contentType !== undefined && headers["content-type"] === undefined) headers["content-type"] = contentType;
  if (bytes.byteLength > 0) headers["content-length"] = String(bytes.byteLength);

  const signal = init.signal;
  if (signal?.aborted === true) throw new Error("已取消");

  const send = url.protocol === "https:" ? https.request : http.request;

  return await new Promise<MlxResponse>((resolve, reject) => {
    const req = send(
      url,
      { method: init.method ?? "POST", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", (e) => reject(new Error(reasonOf(e))));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString("utf8");
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
            json: async () => JSON.parse(text) as unknown,
            arrayBuffer: async () => {
              // 复制一份再给出去：`Buffer` 底下的 ArrayBuffer 往往比实际内容大。
              const copy = new Uint8Array(raw.byteLength);
              copy.set(raw);
              return copy.buffer;
            },
          });
        });
      },
    );
    req.on("error", (e) => reject(new Error(reasonOf(e))));
    signal?.addEventListener(
      "abort",
      () => {
        req.destroy();
        reject(new Error("已取消"));
      },
      { once: true },
    );
    if (bytes.byteLength > 0) req.write(bytes);
    req.end();
  });
};
