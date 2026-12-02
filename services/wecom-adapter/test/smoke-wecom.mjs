// 长连接冒烟：用假凭证连官方地址，只为验证
//   1) WS 地址可达 / TLS 正常
//   2) 订阅帧结构能被服务端解析（预期回 errcode 鉴权失败）
//   3) 断线 / 错误日志路径不炸
//
//   node test/smoke-wecom.mjs
//
// 有真凭证时把 WECOM_BOT_ID / WECOM_BOT_SECRET 设进环境，就会打印「订阅成功」。

import { createLogger, WecomLongConnection } from "../src/wecom.mjs";

const log = createLogger("smoke-wecom");
const conn = new WecomLongConnection({
  botId: process.env.WECOM_BOT_ID?.trim() || "smoke-test-bot-id",
  secret: process.env.WECOM_BOT_SECRET?.trim() || "smoke-test-secret",
  url: process.env.WECOM_WS_URL?.trim() || undefined,
  log,
});

let frames = 0;
conn.onMessage((frame) => {
  frames += 1;
  console.log(`下行帧 cmd=${frame.cmd} ${JSON.stringify(frame).slice(0, 300)}`);
});

conn.start();

setTimeout(() => {
  log.info(`12s 观察结束：subscribed=${conn.subscribed} 下行消息帧=${frames}`);
  conn.stop();
  process.exit(0);
}, 12_000);
