// `main/plugin-proxy.ts` 的单元测试：起一个真的回环 HTTP 服务，走真的 fetch。
// 不断言 electron 那一层 —— 那是 plugin-protocol.ts 的 wiring，代理逻辑本身在这里覆盖。

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proxyToPluginServer, readPluginRuntime } from "../src/main/plugin-proxy";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const seen: Seen[] = [];
let server: http.Server;
let port = 0;
let root = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if ((req.url ?? "").startsWith("/dsh-whale/sound/")) {
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from([0x49, 0x44, 0x33]));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, url: req.url, method: req.method }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  port = typeof addr === "object" && addr !== null ? addr.port : 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-plugin-proxy-"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function writeRuntime(value: unknown): void {
  fs.writeFileSync(path.join(root, "runtime.json"), typeof value === "string" ? value : JSON.stringify(value));
}

describe("readPluginRuntime", () => {
  it("reads port and pid", async () => {
    writeRuntime({ port, pid: process.pid });
    await expect(readPluginRuntime(root)).resolves.toEqual({ port, pid: process.pid });
  });

  it("returns null for missing or malformed runtime.json", async () => {
    fs.rmSync(path.join(root, "runtime.json"), { force: true });
    await expect(readPluginRuntime(root)).resolves.toBeNull();
    writeRuntime("{not json");
    await expect(readPluginRuntime(root)).resolves.toBeNull();
    writeRuntime({ port: 0, pid: process.pid });
    await expect(readPluginRuntime(root)).resolves.toBeNull();
  });
});

describe("proxyToPluginServer", () => {
  it("forwards path and query, and passes the upstream content-type through", async () => {
    writeRuntime({ port, pid: process.pid });
    seen.length = 0;
    const res = await proxyToPluginServer(root, "dsh-whale/balance.json?fresh=1", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.json()).toEqual({ ok: true, url: "/dsh-whale/balance.json?fresh=1", method: "GET" });
  });

  it("keeps audio content-types the plugin asset allowlist would refuse", async () => {
    writeRuntime({ port, pid: process.pid });
    const res = await proxyToPluginServer(root, "dsh-whale/sound/press.mp3", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0x49, 0x44, 0x33]));
  });

  it("forwards a POST body and strips the renderer Origin header", async () => {
    writeRuntime({ port, pid: process.pid });
    seen.length = 0;
    const res = await proxyToPluginServer(
      root,
      "dsh-whale/usage-settings.json",
      new Request("laji-plugin://x/__proxy/y", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "laji-app://renderer", referer: "laji-app://renderer/" },
        body: JSON.stringify({ bubble: 1 }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toBe('{"bubble":1}');
    expect(seen[0]?.headers.origin).toBeUndefined();
    expect(seen[0]?.headers.referer).toBeUndefined();
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
  });

  it("answers 503 instead of hanging when the plugin server is not announced", async () => {
    fs.rmSync(path.join(root, "runtime.json"), { force: true });
    const res = await proxyToPluginServer(root, "dsh-whale/balance.json", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("plugin server not started");
  });

  it("answers 503 when the announced process is gone", async () => {
    // pid 1 的系统进程在测试机上不会被我们占用，用 max+1 之类不可靠；直接用一个
    // 已结束的子进程 pid 更确定。
    const child = spawn(process.execPath, ["-e", "0"]);
    await new Promise((resolve) => child.on("exit", resolve));
    writeRuntime({ port, pid: child.pid });
    const res = await proxyToPluginServer(root, "dsh-whale/balance.json", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("plugin server not running");
  });

  it("refuses parent-directory hops", async () => {
    writeRuntime({ port, pid: process.pid });
    const res = await proxyToPluginServer(root, "dsh-whale/../../etc/passwd", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(403);
  });

  it("answers 502 when the announced port refuses connections", async () => {
    // 端口能写进 runtime.json 但没人听：取一个刚释放的端口。
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const addr = probe.address();
    const dead = typeof addr === "object" && addr !== null ? addr.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    writeRuntime({ port: dead, pid: process.pid });
    const res = await proxyToPluginServer(root, "dsh-whale/balance.json", new Request("laji-plugin://x/__proxy/y"));
    expect(res.status).toBe(502);
  });
});
