// Loopback HTTP bridge that lets the Laji agent introspect its own renderer.
//
// Binds 127.0.0.1 only, requires a per-start bearer token, and publishes
// `{ addr, token }` to `<laji root>/run/host-bridge.endpoint` so the Rust tools
// (`builtin:app_eval` / `app_input` / `app_probe`) can discover it.
//
// Security: `/debug/eval` and `/debug/input` run arbitrary code / synthesize
// input inside the app renderer, so every route requires the token. This server
// is intentionally separate from the dev-only Vite `web-bridge-server` so that
// the dev bridge keeps its existing (unauthenticated) behaviour untouched.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import {
  HOST_DEBUG_ENDPOINT_FILE,
  HOST_DEBUG_ENDPOINT_VERSION,
  HOST_DEBUG_HOST,
  HOST_DEBUG_ROUTES,
  HOST_DEBUG_TOKEN_BYTES,
  type HostDebugEndpointFile,
  type HostDebugInputEvent,
  type HostDebugIpcCounters,
  type HostDebugProbeResult,
} from "../shared/host-debug";
import { lajiRoot } from "./laji-paths";

const BODY_MAX_BYTES = 4 * 1024 * 1024;

export interface HostDebugLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface HostDebugBackend {
  /** Ids of renderer targets that can be driven (for diagnostics). */
  listTargets(): string[];
  eval(target: string | undefined, expression: string): Promise<unknown>;
  input(target: string | undefined, event: HostDebugInputEvent): Promise<void>;
  probe(target: string | undefined, opts: { durationMs?: number; root?: string }): Promise<HostDebugProbeResult>;
  /** Cumulative `invoke` counters owned by the main process. */
  ipcCounters(): HostDebugIpcCounters;
}

export interface HostDebugServer {
  port: number;
  endpointFile: string;
  close(): void;
}

function endpointFilePath(): string {
  return path.join(lajiRoot(), "run", HOST_DEBUG_ENDPOINT_FILE);
}

function writeEndpointFile(port: number, token: string): string {
  const dir = path.join(lajiRoot(), "run");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, HOST_DEBUG_ENDPOINT_FILE);
  const payload: HostDebugEndpointFile = {
    version: HOST_DEBUG_ENDPOINT_VERSION,
    kind: "http",
    addr: `${HOST_DEBUG_HOST}:${port}`,
    token,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  return file;
}

function loopbackPeer(req: http.IncomingMessage): boolean {
  const addr = req.socket.remoteAddress;
  return addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";
}

function bearerToken(req: http.IncomingMessage): string {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return "";
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? "";
}

/** Constant-time compare; the token is fixed length, so length mismatch is a rejection. */
function tokenOk(expected: string, got: string): boolean {
  if (expected === "" || got === "") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(got, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function startHostDebugServer(
  backend: HostDebugBackend,
  log: HostDebugLog,
): Promise<HostDebugServer> {
  const token = crypto.randomBytes(HOST_DEBUG_TOKEN_BYTES).toString("hex");
  const server = http.createServer((req, res) => {
    void handle(req, res, backend, log, token).catch((err: unknown) => {
      log.error(`host-debug request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("internal error");
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, HOST_DEBUG_HOST, () => {
      const addr = server.address();
      const bound = addr && typeof addr !== "string" ? addr.port : 0;
      let endpointFile = "";
      try {
        endpointFile = writeEndpointFile(bound, token);
      } catch (err) {
        log.warn(`host-debug endpoint file not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      log.info(`host-debug bridge on http://${HOST_DEBUG_HOST}:${bound}`);
      resolve({
        port: bound,
        endpointFile,
        close() {
          try {
            if (endpointFile !== "" && fs.existsSync(endpointFile)) fs.rmSync(endpointFile);
          } catch {
            /* best effort */
          }
          server.close();
        },
      });
    });
  });
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  backend: HostDebugBackend,
  log: HostDebugLog,
  token: string,
): Promise<void> {
  if (!loopbackPeer(req)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  // No browser origin may drive this bridge — only the agent tools.
  if (typeof req.headers.origin === "string" && req.headers.origin !== "") {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  if (!tokenOk(token, bearerToken(req))) {
    res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("unauthorized");
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url ?? "/", `http://${HOST_DEBUG_HOST}`);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("bad request");
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("method not allowed");
    return;
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readJson(req);
    body = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch (e) {
    json(res, 400, { ok: false, error: e instanceof Error ? e.message : "bad request" });
    return;
  }

  const target = typeof body.target === "string" ? body.target : undefined;

  try {
    if (url.pathname === HOST_DEBUG_ROUTES.eval) {
      const expression = typeof body.expression === "string" ? body.expression : "";
      if (expression.trim() === "") {
        json(res, 400, { ok: false, error: "expression is required" });
        return;
      }
      json(res, 200, { ok: true, value: await backend.eval(target, expression) });
      return;
    }

    if (url.pathname === HOST_DEBUG_ROUTES.input) {
      const event = body.event;
      if (event === null || typeof event !== "object" || Array.isArray(event)) {
        json(res, 400, { ok: false, error: "event is required" });
        return;
      }
      await backend.input(target, event as HostDebugInputEvent);
      json(res, 200, { ok: true });
      return;
    }

    if (url.pathname === HOST_DEBUG_ROUTES.probe) {
      const durationMs = typeof body.duration_ms === "number" ? body.duration_ms : undefined;
      const root = typeof body.root === "string" ? body.root : undefined;
      const before = backend.ipcCounters();
      const result = await backend.probe(target, { durationMs, root });
      const after = backend.ipcCounters();
      result.ipcCalls = diffCounters(before, after);
      json(res, 200, { ok: true, value: result });
      return;
    }
  } catch (e) {
    log.warn(`host-debug ${url.pathname}: ${e instanceof Error ? e.message : String(e)}`);
    json(res, 200, { ok: false, error: e instanceof Error ? e.message : "failed" });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found");
}

function diffCounters(before: HostDebugIpcCounters, after: HostDebugIpcCounters): HostDebugIpcCounters {
  const out: HostDebugIpcCounters = {};
  for (const [k, v] of Object.entries(after)) {
    const delta = v - (before[k] ?? 0);
    if (delta > 0) out[k] = delta;
  }
  return out;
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

export { endpointFilePath as hostDebugEndpointFilePath };
