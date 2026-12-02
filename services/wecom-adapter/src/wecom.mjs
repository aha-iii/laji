// 企业微信「智能机器人」长连接客户端。
//
// 与回调模式相反：本服务主动连到企微，不要求公网地址、不需要验签和 AES 解密。
// 帧结构（JSON over WebSocket）：
//
//   上行订阅   {"cmd":"aibot_subscribe","headers":{"req_id":…},"body":{"bot_id":…,"secret":…}}
//   上行心跳   {"cmd":"ping","headers":{"req_id":…}}
//   下行消息   {"cmd":"aibot_msg_callback","headers":{"req_id":…},"body":{…}}
//   下行事件   {"cmd":"aibot_event_callback","headers":{"req_id":…},"body":{…}}
//   下行回复   {"cmd":"aibot_respond_msg","headers":{与来信相同的 headers},"body":{…}}
//
// 默认地址 wss://openws.work.weixin.qq.com（官方文档「智能机器人长连接」）。
// 长连接里回复必须带回**来信帧的 headers**，否则企微无法把回复关联到那条消息。

import { randomUUID } from "node:crypto";

import { MiniWebSocket } from "./ws-client.mjs";

export const DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";

const HEARTBEAT_MS = 30_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const USER_AGENT = "laji-wecom-adapter/0.1";
const RESPOND_ACK_TIMEOUT_MS = 10_000;

/** 普通 logger；测试里可替换。 */
export function createLogger(prefix = "wecom") {
  const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
  return {
    info: (m) => console.log(`[${stamp()}] [${prefix}] ${m}`),
    warn: (m) => console.warn(`[${stamp()}] [${prefix}] WARN ${m}`),
    error: (m) => console.error(`[${stamp()}] [${prefix}] ERROR ${m}`),
  };
}

export class WecomLongConnection {
  #botId;
  #secret;
  #url;
  #log;
  #ws = null;
  #closed = false;
  #heartbeat = null;
  #backoff = RECONNECT_MIN_MS;
  #subscribed = false;
  #handlers = new Set();
  #lastPingAt = 0;
  #pingAcks = 0;

  constructor({ botId, secret, url = DEFAULT_WS_URL, log = createLogger() }) {
    if (!botId || !secret) throw new Error("WecomLongConnection 需要 botId 与 secret");
    this.#botId = botId;
    this.#secret = secret;
    this.#url = url;
    this.#log = log;
  }

  get subscribed() {
    return this.#subscribed;
  }

  /** 注册来信处理器：`(frame) => Promise<void> | void`，frame 为解析后的 JSON。 */
  onMessage(handler) {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  start() {
    this.#closed = false;
    this.#connect();
  }

  stop() {
    this.#closed = true;
    this.#stopHeartbeat();
    if (this.#ws) {
      try {
        this.#ws.close();
      } catch {
        /* already closed */
      }
      this.#ws = null;
    }
  }

  // 回复帧的应答追踪：企微收到 aibot_respond_msg 会回一帧 errcode 0，
  // 没有它就只能猜「到底发出去了没」。
  #respondPending = 0;
  #respondTimer = null;

  /** 用一条消息的 headers 回一条 markdown。 */
  replyMarkdown(headers, content) {
    const reqId = headers?.req_id ?? randomUUID();
    const sent = this.#send({
      cmd: "aibot_respond_msg",
      headers: { req_id: reqId },
      body: { msgtype: "markdown", markdown: { content } },
    });
    this.#log.info(`发送回复 req_id=${reqId} 长度=${content.length}`);
    this.#respondPending += 1;
    if (this.#respondTimer) clearTimeout(this.#respondTimer);
    this.#respondTimer = setTimeout(() => {
      if (this.#respondPending > 0) {
        this.#log.warn(`回复帧 ${RESPOND_ACK_TIMEOUT_MS}ms 内未收到应答（企微可能已丢弃或忽略）`);
      }
    }, RESPOND_ACK_TIMEOUT_MS);
    this.#respondTimer.unref?.();
    return sent;
  }

  #connect() {
    if (this.#closed) return;
    this.#log.info(`连接 ${this.#url}`);
    let ws;
    try {
      ws = new MiniWebSocket(this.#url, { headers: { "User-Agent": USER_AGENT } }).connect();
    } catch (e) {
      this.#log.error(`建连失败: ${e instanceof Error ? e.message : String(e)}`);
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;

    ws.on("open", () => {
      this.#log.info("WebSocket 已连接，发送订阅");
      this.#subscribe();
    });
    ws.on("message", (text) => {
      this.#onFrame(text);
    });
    // 长连接下行理论上都是文本帧，但这层不笃定：二进制帧也当 JSON 试一次。
    ws.on("binary", (buf) => {
      this.#log.warn(`收到二进制帧 ${buf.length}B，按 JSON 尝试解析`);
      this.#onFrame(buf.toString("utf8"));
    });
    ws.on("error", (err) => {
      this.#log.warn(`WebSocket 错误: ${err instanceof Error ? err.message : String(err)}`);
    });
    ws.on("close", (info) => {
      this.#subscribed = false;
      this.#stopHeartbeat();
      this.#ws = null;
      if (this.#closed) return;
      this.#log.warn(`WebSocket 关闭 code=${info?.code ?? "?"} reason=${info?.reason || "-"}`);
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect() {
    if (this.#closed) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, RECONNECT_MAX_MS);
    this.#log.info(`${delay}ms 后重连`);
    setTimeout(() => this.#connect(), delay);
  }

  #subscribe() {
    this.#send({
      cmd: "aibot_subscribe",
      headers: { req_id: randomUUID() },
      body: { bot_id: this.#botId, secret: this.#secret },
    });
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.#heartbeat = setInterval(() => {
      this.#lastPingAt = Date.now();
      this.#send({ cmd: "ping", headers: { req_id: randomUUID() } });
      this.#log.info(`心跳 ping 已发送（累计应答 ${this.#pingAcks} 次）`);
    }, HEARTBEAT_MS);
  }

  #stopHeartbeat() {
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
  }

  #send(frame) {
    if (!this.#ws || this.#ws.readyState !== 1) {
      const err = new Error("长连接未建立，无法发送");
      this.#log.warn(err.message);
      throw err;
    }
    this.#ws.send(JSON.stringify(frame));
    return true;
  }

  #onFrame(raw) {
    const text = typeof raw === "string" ? raw : String(raw);
    // 开发阶段保留原始帧（截断）：订阅应答、心跳应答的实际形状官方文档里没写全。
    this.#log.info(`下行帧 ${text.slice(0, 400)}`);
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      this.#log.warn("收到非 JSON 帧，已忽略");
      return;
    }
    if (!frame || typeof frame !== "object") return;

    // 企微的应答帧不一定带 cmd：成功是 {errcode:0}，失败只给 errcode/errmsg。
    if (frame.errcode !== undefined && frame.errcode !== 0) {
      this.#log.error(`企微返回 errcode=${frame.errcode} errmsg=${frame.errmsg ?? ""}`);
      this.#subscribed = false;
      return;
    }

    if (frame.cmd === "aibot_subscribe") {
      this.#onSubscribed();
      return;
    }

    if (frame.cmd === "aibot_msg_callback" || frame.cmd === "aibot_event_callback") {
      for (const handler of this.#handlers) {
        Promise.resolve()
          .then(() => handler(frame))
          .catch((e) => this.#log.error(`处理器异常: ${e instanceof Error ? e.stack : String(e)}`));
      }
      return;
    }

    // 心跳应答 / 其它成功应答（errcode 0 且无 cmd）：未订阅时视为订阅成功。
    if (frame.cmd === "ping" || frame.cmd === "pong") return;
    if (frame.errcode === 0) {
      if (!this.#subscribed) {
        this.#onSubscribed();
        return;
      }
      if (this.#respondPending > 0) {
        this.#respondPending -= 1;
        this.#log.info("回复应答 ok（企微已接收）");
        return;
      }
      if (this.#lastPingAt) {
        this.#pingAcks += 1;
        this.#log.info(`心跳应答 ok (rtt ${Date.now() - this.#lastPingAt}ms)`);
        this.#lastPingAt = 0;
        return;
      }
      this.#log.info("收到成功应答（无 cmd）");
      return;
    }
    this.#log.warn(`未识别的帧 cmd=${String(frame.cmd)}`);
  }

  #onSubscribed() {
    this.#log.info("订阅成功");
    this.#subscribed = true;
    this.#backoff = RECONNECT_MIN_MS;
    this.#startHeartbeat();
  }
}
