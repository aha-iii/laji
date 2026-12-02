# Laji (P0 Alpha)

Local AI coding agent: Rust daemon + CLI + local gRPC (Unix socket / loopback TCP + token / named pipe) + builtin tools + human-in-the-loop approvals.

## Build

```bash
# Linux / macOS / WSL
cd /mnt/d/workspace/waf/Nerve-agent/Laji
cargo build --release -p laji -p laji-host
```

```powershell
# Windows 原生（需要 MSVC Build Tools 或 mingw 工具链的 Rust stable）
cd d:\workspace\waf\Nerve-agent\Laji
cargo build --release -p laji -p laji-host
# 或在 WSL 内交叉构建 Windows exe（不需要 Windows 侧 C 编译器）：
#   bash scripts/cross-check-windows.sh --build   → target/x86_64-pc-windows-gnullvm/release/*.exe
```

## Run

```bash
export LAJI_API_KEY=sk-...        # 或 OPENAI_API_KEY / ANTHROPIC_API_KEY；不会写入任何文件
./target/release/laji daemon start
./target/release/laji ping

# 单次任务（默认 ask 模式：写文件 / 执行命令前在终端询问 y/n/a）
./target/release/laji run "find TODO in src and summarize" --workspace /path/to/repo
./target/release/laji run "fix the failing test" --file src/lib.rs -y      # 自动放行（硬 deny 仍生效）
./target/release/laji run "refactor the config loader" --plan             # Plan 模式：只读调查 → 打印 ## Plan → y/n/e → 批准后自动续接执行
./target/release/laji run "explain the build pipeline" --read-only        # 只读：只暴露只读工具，不产生计划
./target/release/laji run "audit error handling" --follow-subagents       # 子 agent 的事件流缩进打到 stderr（含其审批）
./target/release/laji run "why does this loop allocate" --selection src/lib.rs:40-72   # 选区由 daemon 按行读取并注入

# 多轮：继续上一次对话 / 指定父 Run
./target/release/laji run "now apply that plan" --continue-last
./target/release/laji run "and add tests" --continue <run_id>

# 交互式 REPL（/new 开新会话，/last 显示当前父 Run id，/exit 退出）
./target/release/laji chat --workspace /path/to/repo

# 从另一个终端处理待审批工具调用（run 在非 TTY 下会打印 run_id / call_id）；计划审批的 call_id 固定为 `plan`
./target/release/laji approve <run_id> <call_id> [--deny]
./target/release/laji approve <run_id> plan --plan-file edited.md   # 用修改后的计划批准

./target/release/laji tools                 # 已注册工具（builtin + MCP）与 MCP server 状态
./target/release/laji runs list --limit 10  # 含创建时的审批模式（MODE）、来源（KIND）与模型（MODEL = provider/model_id）；默认隐藏子 agent Run
./target/release/laji runs list --all       # 连同子 agent Run
./target/release/laji runs show <run_id>
./target/release/laji memory show|edit|clear [--workspace /path] [--global]   # 项目记忆 .nerve/memory.md / 全局记忆
./target/release/laji checkpoints list <run_id>            # Run 开始快照 + 每次 restore 前的 undo 快照
./target/release/laji checkpoints restore <checkpoint_id>  # 回滚该 Run 改动的文件；先建 undo checkpoint
./target/release/laji index status --workspace /path/to/repo   # 代码索引：已下线，恒返回 disabled（仓库检索改用 builtin:grep）
./target/release/laji daemon stop
```

- `--provider` / `--model` 优先级：命令行 > `~/.config/laji/config.toml` > 内置默认（`openai_compatible` / `gpt-4o-mini`）。
- 审批模式优先级：`-y` / `--plan` / `--read-only` > `config.toml [permissions].mode` > `ask`。
- `--plan`：daemon 只暴露只读工具并要求模型以 `## Plan` 收尾；终端打印计划并询问 `y`（执行）/ `n`（放弃，Run 以 cancelled 结束）/ `e`（`$VISUAL` / `$EDITOR` 编辑后执行）。批准后 daemon 自动创建续接 Run（父 = 计划 Run，审批模式回到 `[permissions].mode` 的 Ask / Auto），CLI 接着订阅它；`chat` 里下一轮以续接 Run 为父。stdin 非 TTY 时计划一律拒绝。
- 子 agent：模型可调用 `builtin:spawn_subagent` 把子任务交给独立的子 Run（同 daemon 进程、独立上下文与预算）；父流只显示 `⤷ sub-agent …` / `⤶ … completed` 两行，`--follow-subagents` 时子流缩进打到 stderr（子 Run 需要的审批也在同一终端处理；不带该参数时 `general` 子 Run 的审批会等到墙钟预算超时被拒）。
- Todo：模型调用 `builtin:update_todos` 时 stderr 上出现单行进度 `[todo 2/5] 当前步骤`（TTY 原地刷新）。
- `run` 以非零退出码表示 Run 未 `completed`，可直接用于脚本；`-v` 打印工具输出。
- `--continue` 的父 Run 必须已终结且属于同一 workspace，否则 daemon 拒绝创建。
- `--selection path:start-end`（可重复；`path:line` 为单行）只传位置，daemon 在工作区内按行读取并作为 L2 上下文注入；越界路径 / 非法行号在 prompt 中标注为未注入，不导致 Run 失败。
- 模型返回的推理 / 思考正文（Anthropic `thinking`、OpenAI 兼容 `reasoning_content`）以暗色缩进块打到 stderr，不进入 stdout 的回答正文，也不写入对话历史与审计。
- `checkpoints restore` 完成后会向该 Run 的事件流追加一条 `CheckpointRestored`（终态之后唯一允许的事件），`runs`/扩展回放历史时能看到「已恢复」。

### 审批（Ask 模式）

终端里每个写 / 执行类工具调用会显示工具名与命令；`apply_patch` / `write_file` 额外显示 **unified diff 预览**（由 daemon 用与实际写入相同的逻辑生成，终端着色，超 120 行折叠）。回答：

| 键 | 含义 |
|----|------|
| `y` | 放行本次 |
| `n` | 拒绝本次（模型会收到拒绝结果并调整策略） |
| `a` | 放行本次，并对本 Run 后续所有审批请求自动放行（仅本次 `run` / 本轮 `chat` 有效） |

stdin 不是终端时默认拒绝，并提示用 `-y` 或 `laji approve` 处理。审批等待超过 Run 的 wall 预算按拒绝处理。

### config.toml

```toml
# ~/.config/laji/config.toml（可用 LAJI_CONFIG_DIR 覆盖目录）
[model]
provider = "openai_compatible"   # openai_compatible | anthropic
model_id = "gpt-4o-mini"
base_url = ""                    # 空 = provider 官方地址；自建网关填完整 URL

# Cursor Composer（推理）+ Laji 本地执行：见 docs/CURSOR-INFERENCE.md
# provider = "openai_compatible"
# model_id = "composer-2.5"
# base_url = "http://127.0.0.1:8787/v1"
# 先：bash scripts/setup-cursor-proxy.sh && CURSOR_API_KEY=... bash scripts/start-cursor-proxy.sh
# 勿用 provider = "cursor" 跑 Auto/Ask（Cloud Agents，不转发本地 tools）

# 多 profile + 任务路由（G-03；Composer 选「Auto（按任务）」→ profile = auto）
# [[model.profiles]]
# name = "main"
# provider = "anthropic"
# model_id = "claude-sonnet-4-5"
# [[model.profiles]]
# name = "cheap"
# provider = "openai_compatible"
# model_id = "deepseek-chat"
# [model.routing]
# default = "main"
# fallbacks = ["cheap"]
# subagent = "cheap"
# summarize = "cheap"
# [model.routing.by_approval_mode]
# ask = "main"
# auto = "main"
# read_only = "cheap"
# plan = "cheap"
#
# [model.routing.by_stage]
# explore = "cheap"
# execute = "main"

[permissions]
mode = "ask"                     # ask | auto | read_only | plan；CLI -y / --plan / --read-only 可覆盖
allow = ["shell:cargo *", "shell:git status", "tool:builtin:apply_patch"]
deny  = ["shell:git push *"]

[runtime]                        # Agent Loop 并发与子 agent 预算；全部键见 core::RuntimeSection
max_parallel_tools = 4           # 同一轮内连续只读工具调用的最大并发数；1 = 全部串行
max_subagent_depth = 2           # 子 agent 递归深度上限（根 Run 深度 0）；达到上限的 Run 看不到 spawn_subagent
subagent_max_turns = 15          # 子 Run 模型轮次上限（工具参数 max_turns 只能下调）
subagent_max_tool_calls = 200    # 子 Run 工具调用上限（默认 200；主 Run 默认 500）
subagent_max_output_tokens = 8192 # 子 Run 单次模型输出上限（token）；0 = 沿用父 Run 的值
max_detached_subagents_per_parent = 4  # 单父 Run 同时挂着的后台子 agent 上限；0 = 不限制

[daemon]
audit_log = true                 # 写 audit.jsonl（工具调用 / 审批 / 状态 / 错误 / checkpoint 恢复，不含模型正文）
listen = "auto"                  # auto | unix | tcp | pipe；auto = Unix 平台 unix、Windows tcp（见「传输层与平台支持」）
tcp_bind = "127.0.0.1:0"         # listen = tcp 时的绑定地址；必须回环；端口 0 = 随机
spawn_timeout_ms = 10000         # CLI / IDE 拉起 daemon 后等待其可连接的上限

[tools.shell]
windows = "powershell"           # Windows 上 run_terminal 的 shell：powershell（默认）| cmd；Unix 固定 sh -lc

[context]                        # 分层 token 预算（L0 规则/记忆 → L1 repo map → L2 附件/选区/打开文件 → L3 片段）与对话压缩；全部键见 core::ContextSection。
                                 # ⚠️ L1 / L3 依赖代码索引，索引已于 2026-10-04 下线 ⇒ 这两层恒为空，检索由模型自行调用 builtin:grep
total_tokens = 32000             # 首轮 system 段总上限；0 = 不设总上限
memory_tokens = 2000             # L0 记忆（<workspace>/.nerve/memory.md → <data>/memory.md）合计；0 = 不注入
selection_tokens = 4000          # L2 编辑器选区合计；超出的选区只列位置
compact_at_tokens = 70000        # 上一轮 prompt token 超过即压缩；0 = 关闭

[index]                          # ⚠️ 已废弃（2026-10-04）：代码索引已下线，仓库检索统一走 builtin:grep
enabled = false                  # 保留解析仅为兼容既有配置；置 true 也不会注册索引工具 / 生成 repo map / 打开 index.db
embeddings = false               # 同上，已无效果

[[mcp.servers]]                  # 可多段；daemon 启动时逐个拉起（stdio）
name = "github"                  # 工具名前缀 → mcp:github:<tool>
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
env = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }   # ${VAR} 从 daemon 环境展开；secret 不要写死在文件里
kind = "execute"                 # execute（默认）| write | read_only：该 server 工具的副作用类别
trust_annotations = false        # true 时采信 server 自报的 readOnlyHint（只能收紧到只读）
timeout_ms = 60000               # 单次 tools/call 上限
```

规则前缀：`tool:<完整工具名>`、`shell:<run_terminal 命令 glob>`；`*` 通配任意字符。MCP 工具可用 `tool:mcp:github:*` 整体放行 / 拒绝。
决策顺序：硬 denylist（`rm -rf /`、`mkfs`、`git push --force` 等，不可配置解除）> `deny` > `read_only` 拒写 > `allow` > 只读工具放行 > mode。
`mode` 非法时 daemon 拒绝启动，不会静默回退到宽松策略。

### 内置工具

| 工具 | 类型 | 说明 |
|------|------|------|
| `builtin:read_file` | 只读 | 分页读取；拒绝二进制 |
| `builtin:list_dir` | 只读 | 遵守 `.gitignore`，可控深度 |
| `builtin:glob` | 只读 | 按模式找文件 |
| `builtin:grep` | 只读 | **唯一的内容检索入口**（2026-10-04 起）。优先 `rg`（ripgrep 子进程：无状态、可 kill、零预热），无则内置 regex 回退 |
| `builtin:lsp_symbol` | 只读 | 经 IDE 语言服务器查符号定义 / 引用（需 IDE 桥连接；未连接时回一条 grep 正则提示） |
| `builtin:write_file` | 写 | 自动创建父目录 |
| `builtin:apply_patch` | 写 | 多 hunk 原子替换，要求 `old` 唯一；不精确时按行尾空白 / 缩进 / 相似度三级模糊回退并告知模型 |
| `builtin:edit_files` | 写 | 多文件事务（replace / create / delete / rename），任一失败零落盘 |
| `builtin:delete_file` / `builtin:rename_file` | 写 | 单文件删除 / 重命名 |
| `builtin:run_terminal` | 执行 | Unix `sh -lc`；Windows `powershell -NoProfile -NonInteractive -Command` 或 `cmd /D /S /C`（`[tools.shell].windows`）。超时即杀进程；`stdin` 关闭防交互挂起，注入 `NERVE_AGENT=1` / `CI=1` |
| `builtin:update_todos` | 只读 | 整份替换任务清单（`{id, content, status}`，status ∈ pending / in_progress / completed / cancelled）；无文件副作用，daemon 发 `TodosUpdated` 事件并写入 `runs.todos_json` |
| `builtin:remember` | 写 | 向 `<workspace>/.nerve/memory.md` 追加一行 `- [YYYY-MM-DD] note`；按正文去重；文件 > 64 KiB 时返回错误要求先精简。不经 checkpoint，`restore` 不会抹掉记忆 |
| `builtin:spawn_subagent` | 只读 | `task` / `kind`（`explore` 默认：只读工具集；`general`：继承父 Run 审批模式与全部工具，只读 / Plan 父 Run 不可用）/ `max_turns?`。子 Run 在同一 daemon 内运行，独立上下文与预算，最终 assistant 文本作为工具输出回灌；父取消级联到子 |

所有路径经 `resolve_in_workspace` 归一化并校验在 workspace 内（含 symlink 与不存在的目标路径）；Windows 上去掉 `\\?\` verbatim 前缀并按大小写不敏感比较。写类工具落盘前把修改前内容快照进本 Run 的 checkpoint，成功后发 `FilesChanged` 事件；`checkpoints restore` 可整体回滚。

**并行只读工具**：模型一轮返回多个调用时，连续的只读调用（策略放行、无需审批）并发执行（上限 `[runtime].max_parallel_tools`），写 / 执行类调用等前一批全部完成后串行执行，结果按模型给出的顺序回灌；`ToolStarted` / `ToolFinished` 可能交错，客户端按 `call_id` 配对。`max_tool_calls` 预算在批次内仍精确：超额调用不执行、`ok=false` 回灌、事件成对。

### 项目记忆

- `<workspace>/.nerve/memory.md`：人可读的 Markdown 列表，模型经 `builtin:remember` 追加，用户可直接编辑或 `laji memory edit`；上下文引擎在 L0 规则之后、repo map 之前注入（`[context].memory_tokens`）。Run 结束**不会**自动写记忆。`.nerve/` 不进入索引与 `list_dir` / `glob`。
- `<data>/memory.md`：跨项目全局记忆，只读入 L0，仅 `laji memory edit --global` 维护。

### MCP 连接器

- 传输：stdio（JSON-RPC 2.0，换行分帧，单条 16 MiB 上限）；握手 `initialize` → `tools/list`（跟随分页）→ 按需 `tools/call`
- 工具命名 `mcp:<server>:<tool>`；模型侧线上名自动映射为厂商允许的 `[A-Za-z0-9_-]`
- **默认 `execute`，走审批**：MCP server 是独立进程，不受 workspace 沙箱约束，无法静态判断副作用
- 单个 server 启动失败或运行中崩溃只影响它自己的工具（模型收到 `ok=false`），不影响 daemon 与 builtin
- client 不实现 `sampling` / `roots`：server 拿不到模型访问权与工作区列表
- `laji tools` 查看每个 server 的在线状态、远端名称/版本、工具数或失败原因
- daemon 退出时关闭会话并结束子进程，不留孤儿

### 上下文来源（按顺序注入 system prompt，`[context]` 分层预算）

1. 工具使用指引（Plan 模式 / 子 agent / 任务清单 / 记忆按需追加）与环境快照（OS、git 分支、顶层目录）
2. L0 规则：全局 `~/.config/laji/AGENTS.md` → 工作区 `AGENTS.md` / `CLAUDE.md` → `.cursor/rules/*.mdc`（`alwaysApply: true`）；随后 L0 记忆：项目 `.nerve/memory.md` → 全局 `memory.md`
3. ~~L1 repo map~~（**已下线**：repo map 依赖代码索引，索引删除后恒为空）
4. L2 `--file` / `@path` 显式文件 → `--selection` / 编辑器选区全文 → 打开文件骨架；随后 git 工作树状态
5. ~~L3 按 prompt 预检索的代码片段~~（**已下线**：改为模型自行用 `builtin:grep` 检索，无预注入）
6. 多轮时的父 Run 消息历史（system 消息以当前的为准）；对话过长时由 L4 压缩为摘要 + 最近若干轮（事件 `ContextCompacted`）

### 数据目录

| 路径 | 用途 | 覆盖变量 |
|------|------|----------|
| `<runtime>/daemon.endpoint` | 端点文件：daemon 实际监听地址（+ TCP token），客户端由此发现 daemon | `XDG_RUNTIME_DIR` |
| `<runtime>/daemon.sock` | Unix socket（0600；仅 `listen = unix`） | 同上 |
| `<data>/state.db` | SQLite（runs / events / messages / checkpoints，版本化迁移） | `LAJI_DATA_DIR` |
| `<data>/index.db` | ~~代码索引~~（**已下线**：daemon 不再打开，可安全删除） | 同上 |
| `<data>/audit.jsonl` | 追加式审计日志 | 同上 |
| `<data>/memory.md` | 全局记忆（`memory edit --global`） | 同上 |
| `<data>/daemon.pid` | 排障用 pid | 同上 |
| `<data>/config.toml` | 配置 | `LAJI_CONFIG_DIR` |

`<data>`：Unix `~/.local/share/laji`，Windows `%LOCALAPPDATA%\laji`。`<runtime>`：`$XDG_RUNTIME_DIR/laji`，无该变量时 `<data>/run`（Windows 即 `%LOCALAPPDATA%\laji\run`）。

daemon 启动时会把上次进程退出时仍在执行 / 等待审批的 Run 标记为 `failed`（补 `daemon_restarted` 错误事件），避免客户端流永久挂起。

### 传输层与平台支持

| 平台 | 默认传输（`[daemon] listen = "auto"`） | 可选 | 访问控制 |
|------|------|------|------|
| Linux / macOS / WSL | `unix`：`<runtime>/daemon.sock` | `tcp` | socket 文件 0600 |
| Windows 原生 | `tcp`：`127.0.0.1:<随机端口>` | `pipe`：`\\.\pipe\laji-<hash>` | 每次启动随机 32 字节 token（TCP）；管道默认 DACL（pipe） |

**端点文件** `daemon.endpoint`（JSON，daemon 绑定成功后写入、退出时删除，Unix 上 0600，Windows 放在仅当前用户可访问的 `%LOCALAPPDATA%`）：

```json
{ "version": 1, "kind": "tcp", "addr": "127.0.0.1:53211", "token": "<64 hex>",
  "pid": 4242, "daemon_version": "0.1.0", "started_at_ms": 1725000000000 }
```

`kind` 为 `unix` 时字段是 `path`，`pipe` 时是 `name`；只有 `tcp` 有 `token`。CLI / VS Code 扩展只读这个文件，不猜端口；文件存在但连不上视为陈旧（`pid` 存活状态仅作提示），`daemon start` / `daemon stop` 会清理。Unix 上文件缺失时回退到旧版 `daemon.sock` 路径。

**token 安全模型（为何不用 TLS）**：TCP 只绑定回环地址（非回环的 `tcp_bind` 拒绝启动）；token 每次启动重新生成，仅存在于 0600 / 用户目录 ACL 保护的端点文件里；每个 RPC 必须携带 `authorization: Bearer <token>`，缺失或错误一律 `UNAUTHENTICATED`（Unix socket / 命名管道由文件系统 ACL 控制，不校验 token）。本机其他用户既读不到 token，也无法在回环上冒充服务端（端口由文件告知，不固定），TLS 不增加保护面却会引入证书管理。调试时可用 `LAJI_TOKEN` 覆盖客户端 token（空串或 `none` = 不携带；Windows 无法设置空值环境变量，故提供哨兵）。

`laji daemon status` 显示传输类型、地址、鉴权方式、pid 存活与启动时间。Windows 冒烟：`powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1`；Linux 上验证 TCP + token 路径：`bash scripts/smoke-tcp.sh`。

已知限制：命名管道模式（`listen = "pipe"`）只有 CLI 支持，VS Code 扩展与桌面端（grpc-js）没有命名管道传输，需用 `tcp` / `auto`。Windows 上 `run_terminal` 的超时终止已通过 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）级联到 shell 拉起的子进程；宿主本身处于不允许嵌套 job 的 job 内时退化为只终止 shell。

## Clients

| 客户端 | 位置 | 说明 |
|--------|------|------|
| CLI `laji` | `apps/laji` | `run` / `chat` / `approve` / `runs` / `checkpoints` / `index` / `tools` / `memory` / `daemon`，见上文 |
| 桌面应用 | [`apps/desktop`](apps/desktop/README.md) | 独立 Electron 客户端：workspace（space）切换、跨 workspace 任务列表、Monaco 文件 / diff 面板、集成终端、工作区浏览器；聊天卡片复用扩展的 webview 组件。Windows 安装包（NSIS + MSI）见该 README「Windows 构建与安装」 |
| 客户端公共包 `@laji/client-core` | [`packages/laji-client-core`](packages/laji-client-core/README.md) | 扩展与桌面端共享的传输层与视图模型：gRPC 客户端、端点发现、daemon 生命周期、事件归一化、会话 reducer、host ↔ UI 消息协议（纯 TS，无 `vscode` / Electron 依赖） |
| VS Code 扩展 | [`apps/vscode-extension`](apps/vscode-extension/README.md) | 侧边栏 Chat 面板：流式 Markdown、可折叠「thinking」块、工具卡片、审批卡片（reason + unified diff、Allow / Deny / Allow all）、Ask / Auto / Plan / Read-only 模式、Plan 卡片（Markdown 计划 + Approve / Edit（内联文本域）/ Reject，批准后自动跟随续接 Run）、子 agent 卡片（点开回放子 Run）、可折叠 Todo 面板、模型选择、活动文件与结构化选区上下文、`@` 文件附加、ListRuns 历史（含原 Run 的模式 / 模型、每个 Run 的 checkpoint 列表 + Restore）与回放续聊、FilesChanged 汇总卡片 + Restore / Undo、daemon 拉起 / stale socket 清理 / 断连重连续流、状态栏（daemon 状态、run 状态、token 用量、代码索引状态 → 点击重建） |

客户端只调用 gRPC（`AgentDaemon` + `AgentSession`），不含 Agent 逻辑；daemon 需与客户端同机（Linux / macOS / WSL Remote / **Windows 原生**均可，扩展的 `extensionKind` 允许 `ui` 与 `workspace`）。三个 TypeScript workspace 由根 `package.json` 的 npm workspaces 管理，依赖只装一份：

```bash
cd Nerve-agent && npm ci                                  # 扩展 + 桌面端 + @laji/client-core
(cd apps/vscode-extension && npm run package)             # → laji-vscode-<version>.vsix
(cd apps/desktop && npm run build && npm run dist:linux)  # → apps/desktop/release/*.AppImage、*.deb
```

```powershell
# Windows 安装包（NSIS + MSI）：WSL 内交叉编译 daemon → 独立构建目录 npm ci → electron-builder
powershell -ExecutionPolicy Bypass -File apps\desktop\scripts\build-windows.ps1
```

传输层与视图模型在 `@laji/client-core`（两端共享，由 esbuild / vite 从源码内联打包）；聊天 UI 的 React 组件仍在扩展的 `webview/src`，桌面端以 `@nerve-ext/webview/*` 别名复用。开发调试见各目录 README。

## Verify

```bash
# WSL / Linux
bash scripts/ci-local.sh        # fmt / clippy -D warnings / test / deps / release build / smoke（unix + tcp）/ eval-replay（20 个 fixture 回放 + baseline 回归比较）
bash scripts/eval-replay.sh     # 单独跑评测回放；--update-baseline 刷新 eval/baseline/replay.json；--filter <tag|id> 跑子集
bash scripts/smoke-daemon.sh    # daemon + CLI 端到端冒烟（配置校验、MCP 拉起/失败隔离/子进程回收、索引、审批模式、--plan 记录 mode=plan、memory show/clear、--continue、--selection、runs 模式/模型/kind 列、checkpoints + CheckpointRestored 事件、自愈、生命周期），不需要真实 API key
bash scripts/smoke-tcp.sh       # [daemon] listen = "tcp"：端点文件、token 校验（错误 / 缺失 → UNAUTHENTICATED）、stale 恢复
bash scripts/cross-check-windows.sh          # cargo check --workspace --target x86_64-pc-windows-gnullvm（需 llvm-mingw，见脚本头；--build 产出 exe）
npm ci                                                                                                  # 客户端依赖（workspaces 根，Node ≥ 20）
(cd packages/laji-client-core && npm run lint && npm run typecheck && npm test)                        # 客户端公共包
(cd apps/vscode-extension && npm run lint && npm run typecheck && npm test && npm run build)            # VS Code 扩展
(cd apps/desktop && npm run lint && npm run typecheck && npm test && npm run build)                     # 桌面应用
```

```powershell
# Windows 宿主
powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1 [-NoBuild] [-BinDir <dir>]   # start → status → ping → tools → runs list → token 拒绝 → stop
```

## Eval

`laji-eval`（`crates/laji-eval` + `apps/laji-eval`）在进程内组装与 daemon 相同的 `RunExecutor`，对 `eval/fixtures/` 里的任务度量成功率、token 与耗时；模型来源 `--model live|replay|record`，`replay` 按录制的 `chat_stream` 序列回放并校验请求指纹（不匹配报 `replay mismatch at call N (message #i)`），零 API 成本。

```bash
cargo run --bin laji-eval -- list
cargo run --bin laji-eval -- run --model replay --jobs 4 --out /tmp/nerve-eval --baseline eval/baseline/replay.json
cargo run --bin laji-eval -- diff eval/baseline/replay.json /tmp/nerve-eval/report.json
```

输出 `report.json` / `report.md` + 终端表格；`--baseline` 下通过率下降或 token p50 上升 > 10%（`--token-regression-percent`）退出码 1。fixture 结构、录制格式、如何加任务见 [eval/README.md](eval/README.md)。

## Docs

- [安装、启动与调试指南（中文）](docs/安装与调试指南.md)
- [UI 设计参考（Cursor / WorkBuddy）](docs/UI设计参考.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Engineering standards (AGENTS.md)](AGENTS.md)
- [Eval harness](eval/README.md)
- [PRD](../docs/superpowers/specs/2026-09-03-laji-platform-prd.md)
- [M1–M2 Design](../docs/superpowers/specs/2026-09-03-laji-p0-m1-m2-design.md)
- [Issues Backlog](../docs/superpowers/plans/2026-09-03-laji-issues-backlog.md)
