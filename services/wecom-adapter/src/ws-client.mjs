// 最小 WebSocket 客户端（RFC 6455），只做企微长连接需要的事：
// 文本帧收发、ping/pong、close。
//
// 为什么不直接用 Node 内置的 `WebSocket`：企微 openws 对 undici 的握手直接
// 返回 1006（不带任何原因），而同样参数走 `node:https` 的 upgrade 能拿到
// 101 Switching Protocols（实测 2026-11-24）。用原生 https 我们能拿到真实
// 状态码，也能自己控制请求头。

import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import https from "node:https";
import http from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** 解析一个完整帧；数据不足返回 null。 */
function parseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  let payload = buf.subarray(offset, offset + len);
  if (masked) {
    payload = Buffer.from(payload);
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
  }
  return { fin, opcode, payload, size: offset + len };
}

export class MiniWebSocket extends EventEmitter {
  #url;
  #headers;
  #req = null;
  #socket = null;
  #buf = Buffer.alloc(0);
  #fragments = [];
  #fragmentsOpcode = 0;
  #closedByUs = false;
  readyState = 0; // 0 connecting, 1 open, 2 closing, 3 closed

  constructor(url, { headers = {} } = {}) {
    super();
    this.#url = new URL(url);
    this.#headers = headers;
  }

  connect() {
    const isTls = this.#url.protocol === "wss:";
    const mod = isTls ? https : http;
    const key = crypto.randomBytes(16).toString("base64");
    const expected = crypto.createHash("sha1").update(key + GUID).digest("base64");

    const req = mod.request({
      hostname: this.#url.hostname,
      port: this.#url.port || (isTls ? 443 : 80),
      path: `${this.#url.pathname}${this.#url.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...this.#headers,
      },
    });
    this.#req = req;

    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== expected) {
        socket.destroy();
        this.#fail(new Error("握手校验失败：Sec-WebSocket-Accept 不匹配"));
        return;
      }
      this.#socket = socket;
      this.readyState = 1;
      socket.setNoDelay(true);
      socket.on("data", (chunk) => this.#onData(chunk));
      socket.on("close", () => this.#onClose());
      socket.on("error", (e) => this.emit("error", e));
      this.emit("open");
      if (head && head.length > 0) this.#onData(head);
    });

    req.on("response", (res) => {
      // 没有 101：把状态码和 body 前 200 字节带进错误，便于排查（403/404 很常见）。
      let body = "";
      res.on("data", (c) => {
        if (body.length < 200) body += String(c);
      });
      res.on("end", () => this.#fail(new Error(`握手被拒 HTTP ${res.statusCode} ${body.slice(0, 200)}`)));
    });

    req.on("error", (e) => this.#fail(e));
    req.end();
    return this;
  }

  send(text) {
    if (this.readyState !== 1 || !this.#socket) throw new Error("WebSocket 未就绪");
    this.#writeFrame(OP_TEXT, Buffer.from(text, "utf8"));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.#closedByUs = true;
    this.readyState = 2;
    try {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2);
      this.#writeFrame(OP_CLOSE, payload);
    } catch {
      /* socket 已断开 */
    }
    const socket = this.#socket;
    setTimeout(() => {
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
    }, 50);
  }

  #fail(err) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("error", err);
    this.emit("close", { code: 1006, reason: err?.message ?? "" });
  }

  #writeFrame(opcode, payload) {
    const maskKey = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ maskKey[i % 4];
    this.#socket.write(Buffer.concat([header, maskKey, masked]));
  }

  #onData(chunk) {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    for (;;) {
      const frame = parseFrame(this.#buf);
      if (!frame) return;
      this.#buf = this.#buf.subarray(frame.size);
      this.#handleFrame(frame);
      if (this.readyState === 3) return;
    }
  }

  #handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP_PING:
        try {
          this.#writeFrame(OP_PONG, payload);
        } catch {
          /* ignore */
        }
        return;
      case OP_PONG:
        this.emit("pong");
        return;
      case OP_CLOSE: {
        this.readyState = 3;
        try {
          this.#socket?.end();
        } catch {
          /* ignore */
        }
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this.emit("close", { code, reason: payload.subarray(2).toString("utf8") });
        return;
      }
      case OP_TEXT:
      case OP_BINARY:
        this.#fragmentsOpcode = opcode;
        this.#fragments = [payload];
        break;
      case OP_CONT:
        this.#fragments.push(payload);
        break;
      default:
        return;
    }
    if (!fin) return;
    const data = Buffer.concat(this.#fragments);
    this.#fragments = [];
    if (this.#fragmentsOpcode === OP_TEXT) this.emit("message", data.toString("utf8"));
    else this.emit("binary", data);
  }

  #onClose() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: this.#closedByUs ? 1000 : 1006, reason: "" });
  }
}
