# Laji Agent

[![CI](https://github.com/aha-iii/laji/actions/workflows/ci.yml/badge.svg)](https://github.com/aha-iii/laji/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.92%2B-orange.svg)](rust-toolchain.toml)

**Laji** 是一个本地优先（Local-First）的开源 AI 编码与桌面 Agent 平台：由一个高性能 **Rust Daemon（`laji-host`）** 统一承载 Agent 循环、工具执行、沙箱治理、图谱记忆与状态持久化，CLI（`laji`）与桌面端（`Laji Agent`）通过私有 gRPC / C-ABI 与之通信。

---

## 核心特性

- **高韧性 Rust Agent 运行时**：流式 `stream_cut` 断流续写、双层假死 Watchdog、5 种隔离模式（`Handoff` / `Fork` / `Worktree` / `ForkWorktree` / `Docker`）的同步与后台 Subagent、Turn 边界策略热切换。
- **可审计图谱记忆（`mens0`）**：内嵌 SQLite 语义 + 情景双路记忆、CJK 分词与 2-hop 实体图谱召回、90 天衰减再巩固、Run 结束自动事实抽取与写入门控。
- **多模型自由路由与 Prompt Cache 优化**：原生支持 Anthropic Messages（含历史滚动 `cache_control` 断点与 Extended Thinking 签名回传）及 OpenAI 兼容协议（OpenAI / DeepSeek / Qwen / Gemini / Ollama / vLLM），支持多 Profile 与按阶段路由、自动 Fallback。
- **纵深安全与 OS 级沙箱**：
  - 8 级安全闸门（硬拒绝、自我保护、受保护路径、Shell 作用域、供应链、系统操作、出网、删除预算）+ Human-in-the-loop Diff 预览审批；
  - Linux `bwrap`（`--die-with-parent` / `--unshare-pid` / `--unshare-ipc` / 条件 `--unshare-net`）、macOS `sandbox-exec`（Seatbelt）、Docker 容器加固隔离；
  - 零依赖 **DLP 秘钥脱敏**（工具输出与审计日志）+ 外部网络/MCP **Prompt Injection 边界隔离** + SSRF 防护。
- **事务编辑与可反悔 Checkpoint**：4 级模糊匹配 `apply_patch`、多文件原子 `edit_files` 事务、SHA-256 内容寻址 Checkpoint 与带 undo 的一键回滚。
- **完备扩展生态**：MCP `2025-03-26`（stdio + Streamable HTTP + OAuth 2.1 PKCE + 热更新）、`laji.plugin.toml` 插件清单、外部脚本 Hooks、26+ 专家包与 40+ 技能包。
- **确定性回放评测（`laji-eval`）**：进程内复用真实 `RunExecutor`，支持零 API 成本指纹校验回放与 p50 Token 回归门禁。

---

## 架构概览

```text
  CLI (apps/laji)        Desktop App (apps/laji-agent)
         \                          /
          +---- gRPC / C-ABI ------+
                       |
              laji-host (Rust Daemon)
   +-------------------+-------------------+
   |                   |                   |
laji-runtime      laji-context        laji-security / policy
(Loop/Subagent)   (L0-L4/Compaction)  (8 Gates / Sandbox / DLP)
   |                   |                   |
laji-model        laji-mens0          laji-tools / edit / mcp
(Anthropic/OAI)   (Graph Memory)      (PatchSet / Checkpoint / MCP)
```

详细分层、进程边界与 Run 生命周期见 [架构文档](docs/ARCHITECTURE.md)。

---

## 快速开始

### 环境要求

- **Rust**：`1.92.0`（仓库根目录 [rust-toolchain.toml](rust-toolchain.toml) 已固定）
- **protoc**：`protobuf-compiler`（构建 `laji-protocol` 所需）
- **Node.js**：`>= 20.18`（仅构建 Electron 桌面端时需要；纯 CLI / daemon 无需 Node）
- **ripgrep (`rg`)**：可选，推荐安装以加速 `builtin:grep`

### 1. 构建并运行 CLI + Daemon

```bash
cargo build --release -p laji -p laji-host

export LAJI_API_KEY=sk-...        # 或 OPENAI_API_KEY / ANTHROPIC_API_KEY（不落盘）
./target/release/laji daemon start
./target/release/laji ping

# 单次任务（默认 ask 模式：写文件/执行命令前在终端确认）
./target/release/laji run "summarize this repository" --workspace /path/to/repo

# 自动放行 / 只读 / Plan 模式
./target/release/laji run "fix the failing test" -y
./target/release/laji run "explain the build pipeline" --read-only
./target/release/laji run "refactor config loader" --plan

# 交互式多轮 REPL
./target/release/laji chat --workspace /path/to/repo
```

### 2. 常用管理命令

```bash
./target/release/laji tools                              # 查看 builtin 与 MCP 工具状态
./target/release/laji runs list --limit 10               # 查看历史 Run
./target/release/laji checkpoints list <run_id>          # 查看文件快照
./target/release/laji checkpoints restore <checkpoint_id># 回滚改动（自动建 undo 快照）
./target/release/laji memory show|edit|clear             # 查看/编辑项目记忆
./target/release/laji daemon stop
```

### 3. 构建桌面端（可选）

```bash
npm ci
cd apps/laji-agent && npm run build
```

更多配置样例（多 Profile 路由、MCP Server、审批规则、上下文预算）与排障手册见 [安装与调试指南](docs/GETTING_STARTED.md) 与 [config/](config/)。

---

## 测试与验证

```bash
# Crate 依赖方向检查
bash scripts/check-crate-deps.sh

# Rust 工作区测试与静态检查
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# TypeScript 客户端测试
(cd packages/laji-client-core && npm run typecheck && npm run lint && npm test)
(cd apps/laji-agent && npm run typecheck && npm test)
```

---

## 文档导航

- [架构设计](docs/ARCHITECTURE.md) — 进程边界、Crate 分层、上下文与治理链路
- [安装与调试指南](docs/GETTING_STARTED.md) — 首次运行、端点/数据目录、平台传输层与排障对照表
- [安全策略](SECURITY.md) — 漏洞上报通道、沙箱边界与安全模型
- [贡献指南](CONTRIBUTING.md) — 开发流程、代码规范与 PR 检查清单
- [更新日志](CHANGELOG.md) — 版本演进与变更记录

---

## License

本项目基于 [MIT License](LICENSE) 开源。
