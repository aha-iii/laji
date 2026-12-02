# 企业微信 ↔ laji 渠道适配器

把企微「智能机器人」的消息接到本机 laji 引擎上：**长连接模式**，由本机主动连出，
不需要公网 IP、不需要回调地址、不需要验签和 AES 解密。

```text
企微用户 → 企微服务器 ⇄ WebSocket(wss://openws.work.weixin.qq.com) ⇄ 本适配器
                                                                    ↓ gRPC（daemon.endpoint）
                                                              laji 引擎 CreateRun / StreamRun
```

## 你要做的（企微侧）

1. 企业微信管理后台 → **应用管理 → 智能机器人 → 创建机器人**，记下 `BotID` 和 `Secret`
   （`Secret` 只在创建时展示一次，务必存好）。
2. 机器人的接入方式选 **长连接 / API 模式**（**不要**同时再填回调 URL：两种模式互斥，
   来回切会让原通道失效）。
3. 把机器人加到内部群（群设置 → 添加成员 → 智能机器人）或直接单聊。
4. 本机起适配器（见下），看到 `订阅成功` 就算联通了。
5. 在群里 @ 机器人 或单聊发一句话，应该能收到回复。

> 若第 5 步没回复：先看适配器日志有没有 `errcode=...`。`853000 invalid bot_id or secret`
> 表示凭证不对（或 Secret 被重置过）。

## 你要做的（本机侧）

```powershell
cd services\wecom-adapter
$env:WECOM_BOT_ID   = "你的 BotID"
$env:WECOM_BOT_SECRET = "你的 Secret"
$env:LAJI_WORKSPACE = "D:\workspace\你的项目"   # 必填，见下方说明
node src/main.mjs
```

前置条件：laji 引擎在线（桌面端打开，或 `laji daemon start`）。适配器从
`<data>/run/daemon.endpoint` 发现引擎地址和 token，不自己拉起引擎。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `WECOM_BOT_ID` | — | 必填，智能机器人的 BotID |
| `WECOM_BOT_SECRET` | — | 必填，智能机器人的 Secret |
| `LAJI_WORKSPACE` | — | **必填**，agent 的工作区（gRPC 的 `workspace_root`）。不填直接报错退出；不要依赖启动目录 |
| `LAJI_APPROVAL_MODE` | `APPROVAL_MODE_ASK` | 写操作审批模式；`APPROVAL_MODE_AUTO` 可让企微端不再被打断 |
| `LAJI_TOOL_SURFACE` | `TOOL_SURFACE_AUTO` | 工具面，可设 `TOOL_SURFACE_CHAT` 只聊天 |
| `WECOM_REPLY_MAX_CHARS` | `3500` | 单条回复字数上限，超出截断 |
| `WECOM_WS_URL` | `wss://openws.work.weixin.qq.com` | 调试用，指向本地假服务 |
| `LAJI_ENDPOINT_FILE` / `LAJI_PROTO_DIR` | 自动 | 多引擎 / 测试时覆盖 |

## 会话与审批

- 每个「群 / 单聊对象」一条会话：下一条消息带 `parent_run_id`，复用上一轮上下文。
- 需要审批时，机器人回一条审批单（工具名 + 原因 + 预览），你回 **1** 同意、**0** 拒绝；
  适配器用 `after_event_seq` 续上事件流，不会重复已发过的正文。
- `/new` 开新会话，`/cancel` 取消当前 Run。
- 目前只处理**文本**消息，图片 / 语音 / 文件会收到一句提示。

## 自测

```powershell
npm test                       # 离线：编排逻辑（普通问答 / 审批往返 / 多轮 / 非文本 / 截断）
npm run smoke:agent            # 需要引擎在线：CreateRun + StreamRun 真实往返
npm run smoke:wecom            # 需要企微网络：握手 + 订阅帧（假凭证应回 853000）
```

## 已知限制 / 未验证

- **每条来信只回一条消息**：适配器对一条来信只发一帧回复（审批单或最终正文二选一），
  这是为了避开「一条用户消息能回几个气泡」的不确定性。图文混排、进度实时推送还没做。
- **长任务的回复窗口未验证**：一次 Run 跑几分钟时，企微是否还接受针对原 `req_id` 的回复，
  以及是否需要改走 `aibot_send_msg` 异步推送（官方有 24 小时异步回退的说明），需要拿到真
  凭证实测。超过约 1 分钟的任务建议先把 `LAJI_TOOL_SURFACE` 收到聊天的子集。
- **流式回复未实现**：`aibot_respond_msg` 的 stream 帧语义（content 是增量还是累积全文）
  官方文档我这侧抓取被导航截断、未逐字核对，所以先只发整段 markdown。
- **群聊 @ 识别未做**：帧里是否带「被 @」标志未验证；目前群里任何进入机器人的文本都会
  触发一轮 Run。上线前应按需要在 `adapter.mjs` 的 `handleFrame` 里加白名单 / @ 过滤。

## 实现备注

- WebSocket 用手写的 `src/ws-client.mjs`（基于 `node:https` 的 upgrade），
  不用 Node 内置 `WebSocket`：企微 openws 对 undici 的握手直接回 1006，且不带原因；
  原生 upgrade 能拿到 101 和真实状态码。
- 企微来信帧必须**原样带回 `headers.req_id`** 才能把回复关联到那条消息。
- 运行期不依赖额外 npm 包（`@grpc/grpc-js` / `@grpc/proto-loader` 复用仓库根 `node_modules`）。
