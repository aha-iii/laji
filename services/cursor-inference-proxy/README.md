# Cursor 推理代理（Laji 专用）

Laji 把 Cursor **当 OpenAI/DeepSeek 一样用**：`lajid` 走 `openai_compatible` + Chat Completions + **本地 tool loop**；本目录的 HTTP 代理只负责 **推理**，不替 Laji 写盘或跑 shell。

```text
Laji (lajid Loop)
  │  POST /v1/chat/completions  + tools[]
  ▼
cursor-inference-proxy  (127.0.0.1:8787)
  │  Cursor SDK / 订阅
  ▼
Cursor 云端模型 (composer-2.5 等)
```

上游实现复用 [cursor-openai-api](https://github.com/Randomblock1/cursor-openai-api) 的 **client tool loop**：请求带 `tools` 时返回 OpenAI 形 `tool_calls`，由 Laji 执行后再回灌。

## 安装

```bash
bash Nerve-agent/scripts/setup-cursor-proxy.sh
```

## 启动

```bash
export CURSOR_API_KEY="..."   # Cursor Dashboard → Integrations
export CURSOR_CWD="/mnt/d/workspace/waf"   # 可选；Composer 上下文工作区
bash Nerve-agent/scripts/start-cursor-proxy.sh
```

默认监听 `http://127.0.0.1:8787/v1`。

## Laji 配置

桌面端：设置 → 模型 → **Cursor (Composer via local proxy)**，填入 `CURSOR_API_KEY`；应用会自动拉起代理。

CLI / `config.toml`：

```toml
[model]
provider = "openai_compatible"
model_id = "composer-2.5"
base_url = "http://127.0.0.1:8787/v1"
# API key：任意非空占位即可（代理未设 AUTH_KEY 时）；或 LAJI_API_KEY=laji-local

# 勿用 provider = "cursor" 跑 Auto/Ask — 那是 Cloud Agents API，不会转发本地 tools。
```

## 与 `provider = "cursor"` 的区别

| 方式 | 协议 | Laji 执行 tool |
|------|------|------------------|
| **本代理 + openai_compatible** | Chat Completions | ✅ |
| `provider = "cursor"`（内置） | Cloud Agents API | ❌ 纯文本 |

Plan 模式仍可用 `[planner] backend = "cursor"` 外包规划；执行 Loop 应走本代理或 Groq/OpenAI 等。
