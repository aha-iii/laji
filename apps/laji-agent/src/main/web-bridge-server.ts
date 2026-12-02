// Loopback HTTP bridge so a browser tab can drive the same IpcHub as the Electron window.
// Bind address is 127.0.0.1 only. Callers start this only in the Vite dev session.

import * as http from "node:http";

import type { InvokeResponse } from "../shared/desktop-messages";
import { WEB_BRIDGE_HOST, WEB_BRIDGE_ORIGIN, WEB_BRIDGE_PORT, type WebBridgeFrame, type WebBridgeMeta } from "../shared/web-bridge";

const BODY_MAX_BYTES = 32 * 1024 * 1024;

export interface WebBridgeBackend {
  meta(): WebBridgeMeta;
  dispatchInvoke(raw: unknown): Promise<InvokeResponse<unknown>>;
  dispatchSession(raw: unknown): void;
  subscribe(listener: (frame: WebBridgeFrame) => void): () => void;
}

export interface WebBridgeLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface WebBridgeServer {
  port: number;
  close(): void;
}

export function startWebBridgeServer(
  backend: WebBridgeBackend,
  log: WebBridgeLog,
  opts?: { port?: number },
): Promise<WebBridgeServer> {
  const port = opts?.port ?? WEB_BRIDGE_PORT;
  const server = http.createServer((req, res) => {
    void handle(req, res, backend, log).catch((err: unknown) => {
      log.error(`bridge request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("internal error");
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, WEB_BRIDGE_HOST, () => {
      const addr = server.address();
      const bound = addr && typeof addr !== "string" ? addr.port : port;
      log.info(`browser bridge on http://${WEB_BRIDGE_HOST}:${bound} (Vite page uses the desktop host)`);
      resolve({
        port: bound,
        close() {
          server.close();
        },
      });
    });
  });
}

function loopbackPeer(req: http.IncomingMessage): boolean {
  const addr = req.socket.remoteAddress;
  return addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";
}

/** Browser pages must be loopback. Missing Origin is allowed for same-machine tools. */
function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const hostOk = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return hostOk && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

function applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === "string" && originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  backend: WebBridgeBackend,
  log: WebBridgeLog,
): Promise<void> {
  if (!loopbackPeer(req)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (!originAllowed(origin)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url ?? "/", WEB_BRIDGE_ORIGIN);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("bad request");
    return;
  }

  if (req.method === "GET" && url.pathname === "/meta") {
    json(res, 200, backend.meta());
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    res.write(": open\n\n");
    const off = backend.subscribe((frame) => {
      res.write(`event: ${frame.channel}\ndata: ${JSON.stringify(frame.payload)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
    }, 15_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      off();
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/invoke") {
    try {
      const raw = await readJson(req);
      const result = await backend.dispatchInvoke(raw);
      json(res, 200, result);
    } catch (e) {
      log.warn(`invoke bridge: ${e instanceof Error ? e.message : String(e)}`);
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : "bad request" });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/session") {
    try {
      const raw = await readJson(req);
      backend.dispatchSession(raw);
      json(res, 200, { ok: true });
    } catch (e) {
      log.warn(`session bridge: ${e instanceof Error ? e.message : String(e)}`);
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : "bad request" });
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found");
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_MAX_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text === "") {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}
