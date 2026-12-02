// 把渲染层的 `laji-plugin://<id>/__proxy/<path>` 转给插件自己的本地 HTTP 服务。
//
// 为什么需要代理，而不是让渲染层直连 `http://127.0.0.1:<port>`：
//   • 生产 CSP 的 `connect-src` 里没有回环 http（只有 'self' / laji-plugin: / data: / blob:）；
//   • 从 DSH 移植过来的服务端多半自带跨站栅栏，收到带 `Origin` 的浏览器请求会直接拒绝；
//   • 这类服务发布的音频等类型落在 `pluginAssetMime` 白名单之外，走文件分支会被拒。
//
// 端口来源是插件自己写在安装目录里的 `runtime.json`（`{ "port": 51234, "pid": 4321 }`）。
// 目标永远只有回环 + 插件自己的目录，渲染层无法借这条通道指向任意主机。
//
// 本文件不 import electron（纯 node + 全局 fetch），单元测试直接起一个真回环服务来验证。

import * as fs from "node:fs/promises";
import * as path from "node:path";

/** 转发前缀；其后同路径与 query 原样送给插件服务。 */
export const PROXY_PREFIX = "__proxy/";
/** `runtime.json` 很小且每次重读，插件重启后不需要重载窗口。 */
const RUNTIME_FILE = "runtime.json";
const PROXY_TIMEOUT_MS = 30_000;
/** 不该让本地服务看到的请求头：渲染层自己的来源，以及我们已经缓冲过的长度。 */
const DROPPED_HEADERS = new Set(["origin", "referer", "host", "content-length", "connection"]);

export interface PluginRuntime {
  port: number;
  pid: number | null;
}

/** 插件服务在安装目录里公布的端口；缺失或格式不对视为「没起」。 */
export async function readPluginRuntime(root: string): Promise<PluginRuntime | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(root, RUNTIME_FILE), "utf8")) as {
      port?: unknown;
      pid?: unknown;
    };
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port >= 65_536) return null;
    const pid = Number(parsed.pid);
    return { port, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
  } catch {
    return null;
  }
}

/** pid 还活着吗。`runtime.json` 残留时先挡掉，别让渲染层等一次连接超时。 */
export function runtimeAlive(runtime: PluginRuntime): boolean {
  if (runtime.pid === null) return true;
  try {
    process.kill(runtime.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 转发一次请求。返回值总是 `Response`（失败也带状态码），方便协议处理器直接透传。
 *
 * `rest` 是 `__proxy/` 之后的路径（可含 `?query`），只做 `..` 拒绝；真正的路径校验在
 * 插件服务自己那一侧，因为它才是路径语义的拥有者。
 */
export async function proxyToPluginServer(root: string, rest: string, request: Request): Promise<Response> {
  const cut = rest.search(/[?#]/);
  const bare = cut >= 0 ? rest.slice(0, cut) : rest;
  const suffix = cut >= 0 ? rest.slice(cut) : "";
  if (bare.includes("..") || bare.includes("\\")) return new Response("forbidden", { status: 403 });
  const runtime = await readPluginRuntime(root);
  if (runtime === null) return new Response("plugin server not started", { status: 503 });
  if (!runtimeAlive(runtime)) return new Response("plugin server not running", { status: 503 });

  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!DROPPED_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? Buffer.from(await request.arrayBuffer()) : undefined;

  let upstream: Response;
  try {
    upstream = await fetch(`http://127.0.0.1:${runtime.port}/${bare}${suffix}`, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    return new Response(`plugin server unreachable: ${(err as Error).message}`, { status: 502 });
  }

  const bytes = Buffer.from(await upstream.arrayBuffer());
  const out = new Headers();
  for (const name of ["content-type", "content-length", "location"]) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return new Response(bytes, { status: upstream.status, headers: out });
}
