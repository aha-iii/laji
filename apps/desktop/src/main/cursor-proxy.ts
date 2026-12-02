// 本地 Cursor OpenAI 兼容推理代理生命周期：Laji 选 Cursor preset 时随 daemon 拉起。
// 推理在 proxy → Cursor；tool 执行仍在 lajid。

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  CURSOR_INFERENCE_BASE_URL,
  CURSOR_INFERENCE_DAEMON_API_KEY,
  CURSOR_INFERENCE_HOST,
  CURSOR_INFERENCE_PORT,
} from "../shared/cursor-inference";
import { resolveNodeBinary } from "./node-child";

const HEALTH_TIMEOUT_MS = 2_000;
const START_WAIT_MS = 120_000;
const POLL_MS = 400;

export interface CursorInferenceProxyOptions {
  /** Nerve-agent 产品根（含 services/cursor-inference-proxy）。 */
  lajiRoot: string;
  log: Logger;
  env?: NodeJS.ProcessEnv;
}

export class CursorInferenceProxy {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  /** Key used to spawn the current child; compared on ensureRunning to pick up Settings changes. */
  private activeKey: string | null = null;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: CursorInferenceProxyOptions) {
    this.env = opts.env ?? process.env;
  }

  get baseUrl(): string {
    return CURSOR_INFERENCE_BASE_URL;
  }

  /** 健康检查：GET /health */
  async isHealthy(): Promise<boolean> {
    return probeHealth(CURSOR_INFERENCE_HOST, CURSOR_INFERENCE_PORT, HEALTH_TIMEOUT_MS);
  }

  /**
   * 确保代理在跑；`cursorApiKey` 为 Cursor Dashboard Integrations key。
   * `workspaceRoot` 传给上游 `CURSOR_CWD`（可选）。
   */
  async ensureRunning(cursorApiKey: string, workspaceRoot?: string | null): Promise<void> {
    const key = cursorApiKey.trim();
    if (key === "") {
      throw new Error("Cursor API key is required for the Composer proxy (CURSOR_API_KEY)");
    }
    if (this.starting) {
      await this.starting;
      if (this.activeKey === key && (await this.isHealthy())) return;
    }
    this.starting = this.ensureRunningInner(key, workspaceRoot);
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async ensureRunningInner(
    key: string,
    workspaceRoot?: string | null,
  ): Promise<void> {
    if (this.activeKey !== null && this.activeKey !== key) {
      await this.stop();
      // 外部进程占 8787 时仍带着旧 CURSOR_API_KEY，必须清掉再拉起。
      if (this.child === null && (await this.isHealthy())) {
        this.opts.log.info("Cursor API key changed; stopping external proxy on 8787");
        await killPortListener(CURSOR_INFERENCE_HOST, CURSOR_INFERENCE_PORT);
      }
    }
    if (this.activeKey === key && (await this.isHealthy())) return;
    // 8787 已有实例：先探活上游 Key，无效则杀掉并自启，避免复用旧 Key 的残留进程。
    if (this.child === null && (await this.isHealthy())) {
      if (await probeProxyUpstream(CURSOR_INFERENCE_HOST, CURSOR_INFERENCE_PORT)) {
        this.activeKey = key;
        this.opts.log.info(
          `reusing Cursor inference proxy already listening on ${CURSOR_INFERENCE_BASE_URL}`,
        );
        return;
      }
      this.opts.log.warn("external Cursor proxy on 8787 failed upstream probe; restarting");
      await killPortListener(CURSOR_INFERENCE_HOST, CURSOR_INFERENCE_PORT);
      await sleep(500);
    }
    await this.start(key, workspaceRoot);
  }

  async stop(): Promise<void> {
    const proc = this.child;
    this.child = null;
    this.activeKey = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already dead */
        }
        resolve();
      }, 5_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private proxyDir(): string {
    return path.join(this.opts.lajiRoot, "services", "cursor-inference-proxy");
  }

  private async start(cursorApiKey: string, workspaceRoot?: string | null): Promise<void> {
    const dir = this.proxyDir();
    const startScript = path.join(dir, "start.mjs");
    if (!fs.existsSync(startScript)) {
      throw new Error(`Cursor proxy not found at ${startScript}; run bash Nerve-agent/scripts/setup-cursor-proxy.sh`);
    }
    if (!fs.existsSync(path.join(dir, "node_modules"))) {
      throw new Error(
        `Cursor proxy dependencies missing in ${dir}; run: bash Nerve-agent/scripts/setup-cursor-proxy.sh`,
      );
    }

    this.opts.log.info(`starting Cursor inference proxy on ${CURSOR_INFERENCE_BASE_URL}`);
    const { execPath: nodeBin, env: nodeEnv } = resolveNodeBinary(this.env);
    const spawnEnv: NodeJS.ProcessEnv = {
      ...nodeEnv,
      CURSOR_API_KEY: cursorApiKey,
      HOST: CURSOR_INFERENCE_HOST,
      PORT: String(CURSOR_INFERENCE_PORT),
      CURSOR_EMIT_TOOL_CALLS: "false",
    };
    delete spawnEnv.AUTH_KEY;
    const cwd = workspaceRoot?.trim();
    if (cwd) spawnEnv.CURSOR_CWD = cwd;

    const child = spawn(nodeBin, [startScript], {
      cwd: dir,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: false,
    });
    this.child = child;
    let lastProxyLog = "";

    child.stdout?.on("data", (buf: Buffer) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) {
          lastProxyLog = line.trim();
          this.opts.log.info(`[cursor-proxy] ${line}`);
        }
      }
    });
    child.stderr?.on("data", (buf: Buffer) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) {
          lastProxyLog = line.trim();
          this.opts.log.warn(`[cursor-proxy] ${line}`);
        }
      }
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.activeKey = null;
      }
      if (code !== 0 && code !== null) {
        this.opts.log.warn(`Cursor inference proxy exited code=${code} signal=${signal ?? ""}`);
      }
    });

    const deadline = Date.now() + START_WAIT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const detail = lastProxyLog.trim() !== "" ? `: ${lastProxyLog.trim()}` : "";
        throw new Error(`Cursor inference proxy exited before becoming healthy (code ${child.exitCode})${detail}`);
      }
      if (await this.isHealthy()) {
        this.activeKey = cursorApiKey;
        this.opts.log.info("Cursor inference proxy is healthy");
        return;
      }
      await sleep(POLL_MS);
    }
    throw new Error(`Cursor inference proxy did not respond on ${CURSOR_INFERENCE_BASE_URL} within ${START_WAIT_MS}ms`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function probeHealth(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: "/health", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

/** GET /v1/models：确认 proxy 内嵌的 CURSOR_API_KEY 对 Cursor 云端有效。 */
async function probeProxyUpstream(host: string, port: number, timeoutMs = 20_000): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ok = await probeProxyUpstreamOnce(host, port, timeoutMs);
    if (ok) return true;
    if (attempt < 2) await sleep(800);
  }
  return false;
}

function probeProxyUpstreamOnce(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: "/v1/models",
        timeout: timeoutMs,
        headers: { Authorization: `Bearer ${CURSOR_INFERENCE_DAEMON_API_KEY}` },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve(false);
            return;
          }
          resolve(!body.includes("Invalid User API Key") && !body.includes("Invalid API key"));
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function killPortListener(host: string, port: number): Promise<void> {
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return;
  if (process.platform === "win32") {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const ps = `$c=Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue;if($c){$c|ForEach-Object{Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue}}`;
    try {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", ps],
        { windowsHide: true },
      );
    } catch {
      /* best effort */
    }
    return;
  }
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  try {
    await execFileAsync("fuser", ["-k", `${port}/tcp`]);
  } catch {
    /* best effort */
  }
}
