# 安装与调试指南

从零把 daemon 与 CLI 跑起来，以及跑不起来时按顺序看哪里。桌面客户端见
[apps/laji-agent/README.md](../apps/laji-agent/README.md)。

## 前置条件

| 项 | 要求 | 说明 |
|---|---|---|
| Rust | 1.92.0 | 由仓库根 `rust-toolchain.toml` 固定，`rustup` 会自动装 |
| Node | ≥ 20 | 只有构建客户端（`apps/*`、`packages/*`）时需要；纯 CLI / daemon 不需要 |
| git | 任意近期版本 | 环境快照取当前分支与工作树状态 |
| ripgrep | 可选 | `builtin:grep` 优先用 `rg` 子进程，缺失时回退内置 regex |
| 平台 | Linux / macOS / WSL / Windows 原生 | Windows 原生需 MSVC Build Tools 或 llvm-mingw |

## 构建

```bash
# 只要 CLI + daemon
cargo build --release -p laji -p laji-host

# 加前端（根目录 npm workspaces，依赖只装一份）
npm ci
(cd apps/desktop && npm run build)
```

产物在 `target/release/`：`laji`（CLI）与 `laji-host`（daemon）。CLI 会在需要时自己拉起
daemon，所以通常只直接调 `laji`。

## 首次运行

```bash
# 1. 写配置（也可以让 laji 用默认值先跑起来）
#    Unix:    ~/.config/laji/config.toml（LAJI_CONFIG_DIR 可覆盖目录）
#    Windows: %APPDATA%\laji\config.toml

# 2. 起 daemon 并确认可达
laji daemon start
laji daemon status      # 传输类型、地址、鉴权方式、pid 存活、启动时间
laji ping

# 3. 跑一次
laji run --workspace /path/to/repo "看一下这个仓库的结构"
```

模型至少配一项，否则第一次 Run 就会在模型调用处失败：

```toml
[model]
provider = "openai_compatible"        # openai_compatible | anthropic
model_id = "gpt-4o-mini"
base_url = ""                         # 空 = provider 官方地址；自建网关填完整 URL
```

API key 来源：`api_key_env` 指定的环境变量（非空即只认它）→ `LAJI_API_KEY` → 按 provider
推断（`GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 等）。
`api_key_required = false` 且都没有时不带 `Authorization` 直接请求（Ollama / vLLM）。
**key 不写入配置也不进 SQLite**，所以别把它写进 `config.toml`。

## 数据与端点

`<data>`：Unix `~/.local/share/laji`，Windows `%LOCALAPPDATA%\laji`。
`<runtime>`：`$XDG_RUNTIME_DIR/laji`，无该变量时 `<data>/run`。

| 路径 | 用途 | 覆盖变量 |
|---|---|---|
| `<runtime>/daemon.endpoint` | 端点文件（JSON）：daemon 实际监听地址，TCP 时还带 token | `XDG_RUNTIME_DIR` |
| `<runtime>/daemon.sock` | Unix socket，0600（仅 `listen = "unix"`） | 同上 |
| `<data>/state.db` | SQLite：runs / events / messages / checkpoints | `LAJI_DATA_DIR` |
| `<data>/audit.jsonl` | 追加式审计：工具调用、审批、状态、错误、checkpoint 恢复（不含模型正文） | 同上 |
| `<data>/memory.md` | 全局记忆 | 同上 |
| `<data>/daemon.pid` | 排障用 pid | 同上 |
| `<data>/config.toml` | 配置 | `LAJI_CONFIG_DIR` |

隔离一次实验：`LAJI_DATA_DIR=/tmp/laji-try LAJI_CONFIG_DIR=/tmp/laji-try laji run …`。

## 平台与传输层

| 平台 | 默认（`listen = "auto"`） | 可选 | 访问控制 |
|---|---|---|---|
| Linux / macOS / WSL | `unix`：`<runtime>/daemon.sock` | `tcp` | socket 文件 0600 |
| Windows 原生 | `tcp`：`127.0.0.1:<随机端口>` | `pipe`：`\\.\pipe\laji-<hash>` | 每次启动随机 32 字节 token（TCP）；管道走默认 DACL |

TCP 只绑回环（非回环的 `tcp_bind` 直接拒绝启动），每个 RPC 必须带
`authorization: Bearer <token>`，错误或缺失一律 `UNAUTHENTICATED`。Unix socket 与命名管道
由文件系统 ACL 控制，不校验 token。

## 排障

按这个顺序看，基本能定位到层：

| 症状 | 先查 | 处理 |
|---|---|---|
| `laji` 报连不上 daemon | `laji daemon status`；端点文件在不在、`addr` 对不对 | 文件在但连不上 = 陈旧端点，`laji daemon stop` 再 `start`；`pid` 存活只作提示 |
| daemon 起不来，日志只有一行 | 配置里的 `[permissions].mode` 等枚举值 | mode 非法会让 daemon 拒绝启动而不回退到宽松策略，看报错里的键名 |
| 所有 RPC 都 `UNAUTHENTICATED` | 客户端读到的 token 与服务端是否同一份 | 删掉端点文件让 daemon 重写；调试可用 `LAJI_TOKEN` 覆盖客户端 token（空串或 `none` = 不携带） |
| 刚被杀掉的进程留下的 Run 一直转圈 | `<data>/audit.jsonl`、`laji runs` | daemon 启动时会把仍在执行 / 待审批的 Run 标记 `failed` 并补 `daemon_restarted` 事件，重启 daemon 即可 |
| 模型调用 401 / 403 | 环境变量是否真的在 daemon 进程里 | CLI 拉起的 daemon 继承当前 shell；手动起的 daemon 要用同一个 shell 的环境。`api_key_env` 非空时只认它，别配错名 |
| 模型 429 / 5xx 反复 | `[model.routing].retry_on` | 这三类默认可重试并指数退避；耗尽后 Loop 切回退 profile，没配 fallback 就是整轮失败 |
| 模型 400 且提到 `max_tokens` | 模型上限表 | `data/model-limits/` 给 `max_tokens` 加只降不升的天花板；400 不重试 |
| 审批卡住不动 | stdin 是不是终端 | stdin 非 TTY（管道 / CI）时一律拒绝，绝不静默放行：用 `--yes` 自动放行，或在另一个 shell 里跑 `laji approve <run_id> <call_id>` |
| 工具被拒且看不懂原因 | `[permissions]` 的 `allow` / `deny` | 顺序是硬 denylist > `deny` > `read_only` 拒写 > `allow` > 只读放行 > mode；硬 denylist 不可配置解除 |
| 自己写的规则没生效 | 文件在不在 `{workspace}/.laji/rules/*.md` | 只认这个目录（含 `.mdc`）。`AGENTS.md`、`CLAUDE.md`、`.cursor/rules` 都**不会**被读取 |
| 记忆没进上下文 | `<workspace>/.laji/memory.md`、`[context].memory_tokens` | 置 0 即关闭注入；`.laji/` 不进 `list_dir` / `glob`，别指望模型自己扫到。旧仓库的 `.nerve/memory.md` 会在每轮 `sync_workspace` 时自动导入新行 |
| MCP 工具不出现 | `laji tools` 看每个 server 状态与失败原因 | server 是独立进程，默认按 `execute` 走审批；单个 server 崩溃只影响它自己的工具 |
| Windows 上 `run_terminal` 超时后还留进程 | 是否在嵌套 job 里 | 超时通过 Job Object 级联关闭；宿主本身处于不允许嵌套 job 的 job 内时只终止 shell |
| 命名管道连不上 | 客户端类型 | `pipe` 只有 CLI 支持，grpc-js 没有命名管道传输，客户端要配 `tcp` / `auto` |

## 调试开关

- `RUST_LOG=debug`（或 `trace`）：CLI 与 `laji-eval` 的 tracing 默认 `warn`，用这个变量调；
  daemon 侧同样读 `RUST_LOG`。
- `[daemon] audit_log = true`：把工具调用 / 审批 / 状态 / 错误 / checkpoint 恢复追加进
  `<data>/audit.jsonl`，不含模型正文，适合事后复盘。
- `laji runs`：列出历史 Run 的模式、模型、kind；`laji checkpoints` 看 checkpoint 与
  `CheckpointRestored` 事件。
- `[daemon] spawn_timeout_ms`：CLI 拉起 daemon 后等待可连接的时长，慢机器上可加大。

## 冒烟与回归

不需要真实 API key 也能跑：

```bash
bash scripts/smoke-daemon.sh    # daemon + CLI 端到端
bash scripts/smoke-tcp.sh       # tcp + token：端点文件、鉴权、stale 恢复
bash scripts/ci-local.sh        # fmt / clippy -D warnings / test / deps / release build / 上面两个
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1 [-NoBuild] [-BinDir <dir>]
```

前端：`(cd packages/laji-client-core && npm run lint && npm run typecheck && npm test)`、
`(cd apps/desktop && npm run lint && npm run typecheck && npm test && npm run build)`。
