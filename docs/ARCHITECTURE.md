# 架构

Laji 是一个本机运行的 AI 编码 agent：一个 Rust daemon 持有全部 Agent 逻辑，若干客户端
（CLI、Electron 应用）只通过本机 gRPC 与它对话。**领域层不含 IO**，所有外部能力
（模型 HTTP、SQLite、文件系统、MCP）都在 crate 边界的 Port 后面。

## 进程与边界

```mermaid
flowchart LR
    subgraph clients["客户端（只调用 gRPC）"]
        cli["apps/laji<br/>CLI"]
        agent["apps/laji-agent<br/>发版桌面产品"]
        desk["apps/desktop<br/>Electron 客户端"]
        editor["apps/laji-editor<br/>Workbench 预览"]
    end

    subgraph daemon["laji-host（daemon 进程）"]
        grpc["私有 gRPC<br/>AgentDaemon / AgentSession"]
        exec["RunExecutor 装配"]
        loop["laji-runtime<br/>Loop + Run 控制面"]
    end

    subgraph ports["Port 实现"]
        model["laji-model<br/>HTTP 适配器"]
        tools["laji-tools + laji-mcp<br/>内置工具 / MCP"]
        store["laji-store<br/>SQLite"]
        ctx["laji-context<br/>上下文组装"]
    end

    cli --> grpc
    agent --> grpc
    desk --> grpc
    editor --> grpc
    grpc --> exec --> loop
    loop --> ports
```

传输层三选一：Unix socket、回环 TCP + token、Windows 命名管道。端点信息写在端点文件里
（`unix` 用 `path`、`pipe` 用 `name`、`tcp` 额外带 `token`），客户端只读这个文件，不猜端口。
TCP 只绑定回环，token 每次启动重新生成，文件权限 0600 / 用户目录 ACL；每个 RPC 必须带
`authorization: Bearer <token>`，否则 `UNAUTHENTICATED`。Unix socket 与命名管道由文件系统
ACL 控制，不校验 token。

## crate 分层

| 层 | crate | 职责 |
|---|---|---|
| 领域 | `laji-core` | 领域类型与 Port traits（`ModelClient`、`SessionStore`、`PolicyEngine`、`Tool`…），不含 HTTP / gRPC / SQL |
| 协议 | `laji-protocol` | gRPC / protobuf 类型，`proto/` 的 Rust 侧 |
| 引擎 | `laji-runtime` | Loop 编排、Run 控制面、Hook、事件 egress |
| 宿主 | `laji-host` | RunExecutor 装配、私有 gRPC 服务、给 Electron 的 C ABI |
| 模型 | `laji-model` | `ModelClient` 的 HTTP 实现：OpenAI 兼容与 Anthropic |
| 上下文 | `laji-context` | 分层预算，把规则 / 仓库骨架 / 附件 / 检索片段装进 system prompt |
| 提示词 | `laji-system-prompt` | 静态 section 正文、Section 注册表、`DefaultComposer` |
| 工具 | `laji-tools` | 内置 `Tool` 实现与 `ToolRegistry` 路由 |
| MCP | `laji-mcp` | MCP 客户端（stdio + Streamable HTTP），把外部工具 / 资源 / prompt 接成 `Tool` |
| 编辑 | `laji-edit` | 多文件 PatchSet 事务、模糊 hunk 匹配、diff 预览、checkpoint 还原 |
| 治理 | `laji-policy` | `PolicyEngine` 默认实现：模式 + 规则 → 放行 / 需审批 / 拒绝 |
| 安全 | `laji-security` | 与权限链分离的一层：回答「这个动作本身危险吗」（保护区、硬拒、供应链、出网） |
| 检索 | `laji-rag` | Retrieval Plane：memory recall / web / doc 的多后端编排 |
| 记忆 | `laji-memory` | Memory 领域逻辑：写入门控、recall 注入、抽取 / 归纳、markdown 导入 |
| 媒体 | `laji-media` | 附件分类、workspace 内 resolve、Vision 预算与降级 |
| 规划 | `laji-planner` | 可插拔 Plan 后端，当前实现为本文 Loop + `ModelClient` |
| 意图 | `laji-intent` | 规则 + LLM 合并的意图路由，产出 `ToolSurface` |
| 子 agent | `laji-subagent` | 参数解析、spec 组装、结果格式化（不创建 Run，不含 IO） |
| 协作 | `laji-orchestration` | subagent handoff pack 序列化 |
| 扩展 | `laji-plugin` | `laji.plugin.toml` manifest 解析与本地插件目录 |
| 扩展聚合 | `laji-extensions` | `ExtensionRegistry`：把插件钩子聚合给 runtime |
| 专家 | `laji-expert` | 专家能力包：persona + tools + MCP + skills 的解析 |
| 存储 | `laji-store` | `SessionStore` 的 SQLite 实现，唯一持有 DDL（迁移从 `migrations/` 嵌入） |
| 索引 | `laji-index` | tree-sitter 分块 + BM25 + 符号表 + 可选向量，写 `index.db` |
| 评测 | `laji-eval` | 进程内跑 fixture，聚合通过率 / token / 耗时 |
| 集成 | `laji-mens0` | 与 mens0 的进程内适配 |

`laji-context` **不依赖** `laji-index`：repo map 与检索片段以字符串 / 结构体注入，仓库检索由
`builtin:grep` 在模型侧按需发起，保持领域层无 IO 依赖。索引仍是可 rebuild 的派生数据，
两条路径的遍历规则一致（尊重 `.gitignore`，跳过 `.git` / `target` / `node_modules` / `.laji`）。

## 一次 Run 的生命周期

1. 客户端 `CreateRun` / `SendMessage`，带上 workspace、模式（`ask` / `auto` / `plan` / `readonly`）、
   模型与上下文提示（显式路径、选区、打开文件、诊断、终端）。
2. `laji-host` 装配 `RunExecutor`，写 `RunRecord`，向客户端推事件。
3. `laji-context` 组装首轮 messages：静态 prompt + 分层动态上下文，每层先受自身上限约束，
   再按 L0 → L3 从总预算扣减；超出的降级成「仅列路径」并标注。
4. `laji-runtime` 的 Loop 请求 `ModelClient` 流式回复，把工具调用交给 `laji-tools`。
5. 每个工具调用先过 `laji-policy`（模式 + 规则）与 `laji-security`（动作本身是否危险），
   需要时挂起 Run 等客户端 `Approve`。
6. 工具结果回流，循环直到模型给出最终回复或触发预算 / 超时 / 取消。
7. 全过程的 Run 事件、用量、checkpoint 写进 `state.db`；客户端可回放、`Restore`、续聊。

## 上下文分层

| 层 | 内容 | 预算键 |
|---|---|---|
| L0 | `.laji/rules/*.{md,mdc}` 规则、环境快照（workspace 根、git 分支、顶层目录、工作树状态） | `rules_tokens`、`snapshot_entries`、`git_status_lines` |
| L1 | repo map（文件 → 顶层符号签名，由调用方传入） | `repo_map_tokens` |
| L2 | 显式附件、编辑器选区、打开文件骨架、IDE 诊断、终端 cwd / 最近命令 | `attachments_tokens`、`selection_tokens`、`open_files_tokens`、`diagnostics_tokens`、`terminal_tokens` |
| L3 | 按 user prompt 预检索的代码片段 | `snippets_tokens`、`snippet_count` |
| L4 | 对话压缩产物（runtime `compaction`） | `history_summary_tokens` |

## 模型层

`provider` 只有两类实现：`openai_compatible` / `openai`（Chat Completions + `tools`，SSE；
DeepSeek / Qwen / Groq / Gemini / Ollama / vLLM 走同一适配器，差异由 `ModelConfig.adapter`
驱动）与 `anthropic`（Messages API + `tool_use`，system / tools 带 `cache_control`）。

- 建连 / 429 / 5xx 可重试（来源 `[model.routing].retry_on`），指数退避；4xx 不重试。
- 重试耗尽后返回 `AgentError::ModelRetryable`，Loop 据此切换回退 profile。
- 重试只覆盖「拿到流之前」；流中断按 Run 失败处理，避免重放已输出的文本。
- `api_key_env` 非空只读该变量，否则 `LAJI_API_KEY`，再按 provider 推断
  （`GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 等）。
  key 不写入配置也不进 SQLite。
- 内置 `prices.toml` 计费、`data/model-limits/` 给 `max_tokens` 加一道只降不升的天花板。
- 内部工具名带 `:` 命名空间，厂商只接受 `[A-Za-z0-9_-]{1,64}`，两个适配器都做双向映射。

## 安全与审批

`laji-security` 与 `laji-policy` 是两层：前者判断动作本身危不危险（保护区、硬拒、供应链、
出网），后者按审批模式与配置规则决定放行、需审批还是拒绝。`laji-policy` 的决策顺序：

1. 硬 denylist（明显破坏性的 shell 模式），任何模式都拒绝，配置不可解除；
2. 配置 `deny` 规则；
3. `readonly` / `plan` 下所有非只读工具拒绝——唯一例外是 `plan` 模式下写工作区
   `.laji/plans/**.plan.md`；
4. 配置 `allow` 规则 → 放行；
5. 只读工具 → 放行；
6. `auto` → 放行；
7. 其余 → 等审批。

规则语法与出厂硬拒清单的唯一实现都在 `laji-security`，`laji-policy` 只做转接，避免两套
清单漂移。

## 存储

`laji-store` 是唯一持有 DDL 的 crate：`state.db` 用 `MIGRATIONS`，代码索引库 `index.db` 用
`INDEX_MIGRATIONS`。DDL 从仓库根 `migrations/` 通过 `include_str!` 嵌入，按版本号顺序应用，
已应用版本记在 `schema_migrations`；新增迁移只能追加，不能改已发布条目，编号不可回收。
两库分离：索引可整体重建，不与 Run 事件争 WAL。连接由 `Mutex` 序列化——单 daemon、
写入量小，简单可靠优先。

## 客户端包

| 包 | 用途 |
|---|---|
| `@laji/client-core` | gRPC 客户端、端点发现、daemon 生命周期、事件归一化、会话 reducer、host ↔ webview 协议；纯 TS，无 editor / Electron API |
| `@laji/ui` | Agent 聊天 UI（Conversation、Composer、工具卡片、i18n） |
| `@laji/workbench` | 编辑器工作台 UI：Explorer、Monaco 标签页、集成终端 |
| `@laji/markdown-contract` / `@laji/markdown-render` | Markdown 渲染的稳定 Port 类型与默认实现（marked + 富块） |
| `@laji/plugin-sdk` | 插件 manifest 类型与 helpers |
| `vs-tree` | 从 VS Code 移植的 tree / list / scrollbar / actionbar 基础控件 |
| `@laji/bridge-client` | 两个 Electron 应用之间的 deep-link URL 构造（走 OS 协议处理器，不共享主进程） |

## 仓库外的东西

`services/` 下的 `control-api`（Go）、`sandbox-controller`、`wecom-adapter` 是独立服务，
不参与 daemon 的构建与运行；`packs/` 是插件 / 专家 / 技能的市场索引；`presets/`、
`schemas/`、`templates/` 是配置与打包用的静态数据。
