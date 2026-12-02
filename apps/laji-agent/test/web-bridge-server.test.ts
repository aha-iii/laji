import * as http from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import type { WebBridgeBackend, WebBridgeServer } from "../src/main/web-bridge-server";
import { startWebBridgeServer } from "../src/main/web-bridge-server";
import type { WebBridgeFrame } from "../src/shared/web-bridge";

const log = { info() {}, warn() {}, error() {} };

describe("web bridge server", () => {
  let server: WebBridgeServer | null = null;
  const listeners = new Set<(frame: WebBridgeFrame) => void>();
  const sessions: unknown[] = [];

  const backend: WebBridgeBackend = {
    meta: () => ({ platform: "win32", displayScale: 1.25, rendererZoom: 1 }),
    dispatchInvoke: (raw) => Promise.resolve({ ok: true, result: { echo: raw } }),
    dispatchSession: (raw) => {
      sessions.push(raw);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  afterEach(() => {
    server?.close();
    server = null;
    listeners.clear();
    sessions.length = 0;
  });

  it("serves meta, invoke, and session on loopback", async () => {
    server = await startWebBridgeServer(backend, log, { port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    const headers = { Origin: "http://127.0.0.1:5174", "Content-Type": "application/json" };

    const meta = await fetch(`${origin}/meta`, { headers });
    expect(meta.status).toBe(200);
    expect(meta.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5174");
    expect(await meta.json()).toEqual({ platform: "win32", displayScale: 1.25, rendererZoom: 1 });

    const invoked = await fetch(`${origin}/invoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "app:info", params: {} }),
    });
    expect(await invoked.json()).toEqual({
      ok: true,
      result: { echo: { method: "app:info", params: {} } },
    });

    const posted = await fetch(`${origin}/session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "ready" }),
    });
    expect(posted.status).toBe(200);
    expect(sessions).toEqual([{ type: "ready" }]);
  });

  it("rejects a non-loopback browser origin", async () => {
    server = await startWebBridgeServer(backend, log, { port: 0 });
    const res = await fetch(`http://127.0.0.1:${server.port}/meta`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });

  it("pushes desktop frames to event-stream clients", async () => {
    server = await startWebBridgeServer(backend, log, { port: 0 });
    const body = await new Promise<string>((resolve, reject) => {
      const headersTimer = setTimeout(() => reject(new Error("headers timeout")), 800);
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port: server!.port,
          path: "/events",
          headers: { Origin: "http://127.0.0.1:5174" },
        },
        (res) => {
          clearTimeout(headersTimer);
          res.setEncoding("utf8");
          let buf = "";
          const fail = setTimeout(() => {
            req.destroy();
            reject(new Error(`no frame status=${res.statusCode} listeners=${listeners.size} buf=${JSON.stringify(buf)}`));
          }, 500);
          res.on("data", (chunk: string) => {
            buf += chunk;
            if (buf.includes("hello-web")) {
              clearTimeout(fail);
              req.destroy();
              resolve(buf);
            }
          });
          setImmediate(() => {
            for (const listener of listeners) {
              listener({ channel: "desktop", payload: { type: "command", command: "hello-web" } });
            }
          });
        },
      );
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ECONNRESET") return;
        reject(err);
      });
    });
    expect(body).toContain("event: desktop");
    expect(body).toContain("hello-web");
  });
});
