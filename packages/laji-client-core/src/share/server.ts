// Local HTTP server for read-only session share links (GET /s/:token).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";

import { renderShareHtml, type SessionShareSnapshot } from "../shared/export";

export interface ShareServerOptions {
  /** Listen address; default 127.0.0.1. Use 0.0.0.0 for LAN sharing. */
  host?: string;
  /** TCP port; default 8798. */
  port?: number;
}

export interface PublishedShare {
  token: string;
  url: string;
}

interface StoredShare {
  snapshot: SessionShareSnapshot;
  createdAtMs: number;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8798;

export class SessionShareServer {
  private server: Server | null = null;
  private shares = new Map<string, StoredShare>();
  private host = DEFAULT_HOST;
  private port = DEFAULT_PORT;
  private listenPromise: Promise<void> | null = null;

  async ensureStarted(opts?: ShareServerOptions): Promise<void> {
    this.host = opts?.host?.trim() || DEFAULT_HOST;
    this.port = opts?.port ?? DEFAULT_PORT;
    if (this.server) return;
    if (this.listenPromise) return this.listenPromise;

    this.listenPromise = new Promise((resolve, reject) => {
      const srv = createServer((req, res) => this.handle(req, res));
      srv.on("error", (err) => {
        this.server = null;
        this.listenPromise = null;
        reject(err);
      });
      srv.listen(this.port, this.host, () => {
        this.server = srv;
        resolve();
      });
    });
    return this.listenPromise;
  }

  async publish(snapshot: SessionShareSnapshot, opts?: ShareServerOptions): Promise<PublishedShare> {
    await this.ensureStarted(opts);
    const token = randomBytes(16).toString("hex");
    this.shares.set(token, { snapshot, createdAtMs: Date.now() });
    const hostForUrl = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    const url = `http://${hostForUrl}:${this.port}/s/${token}`;
    return { token, url };
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.listenPromise = null;
    if (!srv) return;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const htmlMatch = url.pathname.match(/^\/s\/([a-f0-9]{32})$/);
    if (req.method === "GET" && htmlMatch) {
      const stored = this.shares.get(htmlMatch[1]!);
      if (!stored) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Share not found or expired.");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(renderShareHtml(stored.snapshot));
      return;
    }

    const jsonMatch = url.pathname.match(/^\/s\/([a-f0-9]{32})\.json$/);
    if (req.method === "GET" && jsonMatch) {
      const stored = this.shares.get(jsonMatch[1]!);
      if (!stored) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(stored.snapshot));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

export const sessionShareServer = new SessionShareServer();
