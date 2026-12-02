// 启动入口：读配置 → 连引擎 → 连企微长连接 → 交给 adapter 编排。

import fs from "node:fs";
import path from "node:path";

import { createAdapter } from "./adapter.mjs";
import { openAgent } from "./agent.mjs";
import { createLogger, DEFAULT_WS_URL, WecomLongConnection } from "./wecom.mjs";

const log = createLogger("adapter");

/** 读适配器目录下的 .env（零依赖）；已存在的环境变量优先。 */
function loadDotEnv() {
  const file = path.resolve(import.meta.dirname, "..", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
}

/** 读 config.local.json（便于 Windows 下免手动设环境变量）；已存在的环境变量优先。 */
function loadLocalConfig() {
  const file = path.resolve(import.meta.dirname, "..", "config.local.json");
  if (!fs.existsSync(file)) return;
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`config.local.json 解析失败: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const [key, value] of Object.entries(cfg ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    if (process.env[key] !== undefined) continue;
    process.env[key] = String(value);
  }
}

/**
 * 工作区必须显式指定。不能回落 process.cwd()：从 services/wecom-adapter 启动时那会把
 * 适配器自己的目录当成 agent 工作区，表现为「配了没生效」。
 */
function resolveWorkspace() {
  const raw = process.env.LAJI_WORKSPACE?.trim();
  if (!raw) {
    throw new Error(
      "缺少 LAJI_WORKSPACE（agent 要在哪个目录干活）。启动前设置，例如 PowerShell: " +
        '$env:LAJI_WORKSPACE="D:\\workspace\\one"；或写进 config.local.json。',
    );
  }
  const dir = path.resolve(raw);
  if (!fs.existsSync(dir)) throw new Error(`LAJI_WORKSPACE 指向的目录不存在: ${dir}`);
  return dir;
}

function config() {
  const botId = process.env.WECOM_BOT_ID?.trim();
  const secret = process.env.WECOM_BOT_SECRET?.trim();
  if (!botId || !secret) {
    throw new Error("缺少 WECOM_BOT_ID / WECOM_BOT_SECRET（企微后台「智能机器人」里获取）");
  }
  return {
    botId,
    secret,
    wsUrl: process.env.WECOM_WS_URL?.trim() || DEFAULT_WS_URL,
    workspace: resolveWorkspace(),
    approvalMode: process.env.LAJI_APPROVAL_MODE?.trim() || "APPROVAL_MODE_ASK",
    toolSurface: process.env.LAJI_TOOL_SURFACE?.trim() || "TOOL_SURFACE_AUTO",
    maxReplyChars: Number(process.env.WECOM_REPLY_MAX_CHARS ?? 3500),
    // 开启后：收到消息先回一句「正在处理」，避免长任务时端上长时间静默。
    ackFirst: process.env.WECOM_ACK_FIRST === "1",
  };
}

function main() {
  const cfg = config();
  const agent = openAgent();
  const ep = agent.endpoint;
  log.info(`引擎端点 ${ep.kind} ${ep.kind === "tcp" ? ep.addr : ep.path ?? ep.name}`);
  log.info(`工作区 ${cfg.workspace}`);
  log.info(`审批模式 ${cfg.approvalMode} / 工具面 ${cfg.toolSurface}`);

  const conn = new WecomLongConnection({ botId: cfg.botId, secret: cfg.secret, url: cfg.wsUrl, log });
  const adapter = createAdapter({ cfg, agent, conn, log });
  conn.onMessage((frame) => adapter.handleFrame(frame));
  conn.start();

  const shutdown = () => {
    log.info("收到退出信号，断开长连接");
    conn.stop();
    try {
      agent.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

try {
  loadDotEnv();
  loadLocalConfig();
  main();
} catch (e) {
  log.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
