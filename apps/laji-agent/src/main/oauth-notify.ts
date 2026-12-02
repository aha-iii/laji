// Localhost callback for MCP OAuth success pages — avoids relying on `laji-agent://`
// from the browser (Windows dev often registers electron.exe incorrectly).

import * as http from "node:http";

import type { DeepLink } from "../shared/deep-link";

const NOTIFY_PATH = "/oauth/callback";

export type OAuthNotifyServer = {
  port: number;
  close(): void;
};

/** Start loopback server; daemon reads `LAJI_OAUTH_NOTIFY_PORT` when rendering OAuth HTML. */
export function startOAuthNotifyServer(
  onOAuth: (link: Extract<DeepLink, { action: "oauth" }>) => void,
  log: { info(m: string): void; warn(m: string): void },
): Promise<OAuthNotifyServer> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method !== "GET" || !req.url?.startsWith(NOTIFY_PATH)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url, "http://127.0.0.1");
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("bad request");
        return;
      }
      const status = url.searchParams.get("status") === "error" ? "error" : "success";
      const serverName = (url.searchParams.get("server") ?? "").trim();
      const detail = url.searchParams.get("detail")?.trim() || undefined;
      onOAuth({ action: "oauth", status, server: serverName, detail });
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("ok");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("oauth notify: no address"));
        return;
      }
      process.env.LAJI_OAUTH_NOTIFY_PORT = String(addr.port);
      log.info(`MCP OAuth UI notify on 127.0.0.1:${addr.port}`);
      resolve({
        port: addr.port,
        close() {
          server.close();
        },
      });
    });
  });
}
