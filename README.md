<div align="center">

# Laji Agent

**本地优先（Local-First）的全能型 AI Agent 桌面工作台**  
编码开发 · 造梦 AI 短剧/视频创作 · 桌面操控（Computer Use）· 图谱长记忆 · 开放插件生态

[![CI](https://github.com/aha-iii/laji/actions/workflows/ci.yml/badge.svg)](https://github.com/aha-iii/laji/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.92%2B-orange.svg)](rust-toolchain.toml)

</div>

---

![Laji Agent — 造梦 AI 短剧工作室预览](docs/assets/studio-preview.jpg)

大多数开源 Agent 只停留在「终端问答 + 改文件」，而 **Laji** 把 **高性能 Rust 内核（`laji-host`）** 与 **全功能桌面工作台（`Laji Agent`）** 合为一体：既能像一线 Coding Agent 一样做多文件事务重构、Subagent 并行拆解与沙箱终端执行，也能直接在工作台里完成 **造梦 AI 六阶段短剧出片**、**macOS 真实界面接管（Computer Use）** 与 **跨会话图谱记忆沉淀**。

---

## 为什么选择 Laji？

| 维度 | 传统 Coding CLI | **Laji Agent** |
|---|---|---|
| **产品形态** | 单一终端对话 | **Desktop 工作台 + CLI + 嵌入式代码面板 + 造梦创作室 + 桌面伴侣** |
| **多模态创作** | 无或仅文本生图 | **造梦 AI（Studio）**：设定 → 资产 → 剧本 → 分镜 → 生成 → 后期 6 阶段闭环、角色卡/声线槽一致性、3D 导演台、本地 MLX 显存预算分段出片 |
| **记忆系统** | 静态 `MEMORY.md` 拼接 | **内嵌 `mens0` 图谱记忆**：语义 + 情景双路 SQLite 存储、CJK 分词 + 2-hop 实体图谱召回、90 天衰减再巩固、Run 末自动抽取 |
| **模型自由度** | 常强绑定单一厂商 | **完全模型中立**：Anthropic（含历史 Prompt Cache 与 Thinking 签名回传）、OpenAI、DeepSeek、Qwen、Gemini、Ollama / vLLM 自由切换与按阶段路由 |
| **生态扩展** | 仅项目级配置或单一工具协议 | **14 类插件贡献位 + 26+ 专家团队 + 40+ 技能包 + MCP（`2025-03-26` + OAuth 2.1 PKCE）** |
| **可观测与评测** | 黑盒执行 | **事件溯源 + SHA-256 事务 Checkpoint 一键反悔 + `laji-eval` 零成本确定性回放门禁** |

---

## 核心能力亮点

### 1. 不止于编码的全能工作台
- **编码与工程化**：内置 4 级模糊匹配 `apply_patch`、多文件原子 `edit_files` 事务、集成 Monaco 文件/Diff 审查面板与原生终端；所有文件改动自动生成可反悔 Checkpoint。
- **造梦 AI（Studio）**：专为长视频与 AI 短剧打造的创作工作流——分集/分镜管理、角色与场景资产绑定、参考声线槽（Ref2VA）、本地 MLX 视频生成与显存预算自动分段、RIFE/超分后处理与成片时间线拼接。
- **桌面手（Computer Use）**：macOS 下通过轻量 Swift 辅助进程（`AXUIElement` 无障碍树 + `CGEvent`）直接识别并操作真实桌面应用界面。
- **自动任务（Scheduled Tasks）**：支持周期（Cron）/ 按间隔 / 单次调度与生效日期窗，可按任务绑定独立工作区、权限档位（如 `Read-only` 只读巡检）与模型，内置研发巡检/安全公告/周报/早报模板，并支持触发日志与完整过程回放。
- **桌面伴侣（Companion）**：独立浮窗与人格化交互，支持跨会话记忆回忆与日程陪伴。
- **DIY 工作台皮肤（Workbench Skins）**：支持工作台一键换装与自定义皮肤包，从极客复古终端风（Terminal）到二次元壁纸/配色轮换（Sakura/Milk/Ink）无缝切换。

---

## 功能实景与演示

### 编码工作台：文件管理 · 集成终端 · Git 版本管理（IDE Workbench）

右侧工具条一键拉出 **文件目录树 + Monaco 代码编辑器**、**多标签原生集成终端（`zsh` / `bash` / `PowerShell`）** 与 **完整 Git 版本管理**（变更文件 Diff、修正上次提交、提交并推送、本地/远程分支图谱与冲突处理），无需离开工作台即可完成「AI 编码 → 审查 Diff → 终端验证 → Git 提交」全闭环。

| 文件目录树 + Monaco 编辑器 + Git 变更面板 | 多标签集成终端 + 一键提交并推送 |
|---|---|
| ![文件管理与Monaco编辑器](docs/assets/workbench/01-files-monaco-git.jpg) | ![集成终端与Git提交](docs/assets/workbench/02-integrated-terminal-commit.jpg) |

<details>
<summary>展开查看 Git 分支图谱与提交历史面板</summary>

![Git 分支图谱与提交历史](docs/assets/workbench/03-git-graph-branches.jpg)

</details>

### 结构化会话时间线与变更审查（Timeline & Diff Review）

拒绝刷屏式纯文本日志！Laji 将 Agent 的每一步自动归组折叠为 **结构化时间线**：`Think` 思考折叠、`Explore` 聚合读取/搜索、`Write` 实时增删行统计（`+14 -3`）、`Shell` 终端流式输出与 `Todos` 实时进度条；Run 结束后一键打开 **Side-by-Side Monaco 变更审查面板**，支持跨文件合并 Diff 与 Checkpoint 一键回滚。

| 结构化时间线（Explore 聚合 / Write 行数统计 / 迷你导航条） | 跨文件 Side-by-Side Monaco 变更审查 |
|---|---|
| ![结构化会话时间线](docs/assets/timeline-review/02-timeline-explore-write.png) | ![变更审查Monaco Diff](docs/assets/timeline-review/03-diff-review-modal.jpg) |

<details>
<summary>展开查看 Shell 实时输出与 Todos 任务清单进度卡</summary>

![Shell 实时输出与 Todos 进度](docs/assets/timeline-review/01-timeline-shell-todos.jpg)

</details>

### 全链路白盒可观测性（Trace · Context · Storage Inspector）

告别黑盒 Agent！内建 **会话详情检查器（概览 · 轨迹 · 上下文 · 存储）**：完整追踪 Root Run 与每一路同步/异步 Subagent 的执行轨迹——从 **查询改写 → 意图识别 → 上下文组装 → 发给模型的原始数据（To Model）→ 模型返回 → 工具调用与本地存储** 逐帧单步可查、可复制、可审计。

| 全链路轨迹时间轴 + Root / Subagent 切换 + 单步数据透视 |
|---|
| ![全链路白盒可观测性](docs/assets/observability/01-session-trace-inspector.jpg) |

### 沙箱隔离与安全治理中心（Security & Sandbox）

提供 **6 大可视化安全面板**（权限与放行、文件与系统保护、脚本与自启、系统操作、网络与外部资源、数据与隐私），内置 **16 条系统目录 + 31 条凭据密钥 + 18 条自启钩子** 保护清单，结合 macOS Seatbelt / Linux `bwrap` / Docker 沙箱、DLP 脱敏与注入边界防护，并支持在对话输入框内随时热切换沙箱档位（工作区读写 / 仅可查看 / 完全权限）。

| 安全中心（权限策略 · 隔离方式 · 放行规则） | 受保护路径清单（系统目录 / 凭据密钥 / 自启钩子） |
|---|---|
| ![安全中心权限与隔离](docs/assets/security/01-security-permissions.png) | ![受保护路径清单](docs/assets/security/02-protected-paths.png) |

<details>
<summary>展开查看对话内一键热切换沙箱权限档位</summary>

![对话内切换沙箱档位](docs/assets/security/03-composer-sandbox-switch.jpg)

</details>

### 图谱长记忆中心（`mens0` Cognitive Memory）

内置 **项目记忆 / 全局记忆 / 待确认的记忆** 三层作用域面板：支持按工作区隔离查看、手动即时录入、来源标签溯源（如 `用户原话`）与待确认记忆人工审核，彻底告别黑盒与记忆幻觉。

| 记忆中心（三层作用域 · 来源溯源 · 待确认审核） |
|---|
| ![图谱长记忆中心](docs/assets/memory/01-memory-center.png) |

### 自动任务（Scheduled Tasks）

> 🎬 **[点击观看自动任务完整演示视频（MP4）](https://github.com/aha-iii/laji/releases/download/v2.2.0/scheduled-tasks-demo.mp4)**

| 新建自动任务（工作区 / 只读权限 / Cron 调度） | 任务管理与高频内置模板 |
|---|---|
| ![新建自动任务](docs/assets/scheduled-tasks/01-create-task.png) | ![自动任务列表与模板](docs/assets/scheduled-tasks/02-task-list-templates.png) |

| 触发日志与状态追踪 | 完整过程回放（Think / 工具调用 / Token 统计） |
|---|---|
| ![任务日志](docs/assets/scheduled-tasks/03-task-logs.png) | ![任务回放详情](docs/assets/scheduled-tasks/04-task-replay.png) |

### 智能体与多角色专家团（Experts & Subagents）

内置 **19+ 专业智能体** 与 **6 大多智能体协作专家团**（软件开发、产品设计、AICoding 架构、财经研究、游戏工作室、日常办公）。每个专家团自带 **主理人 SOP 编排、成员角色卡、随包技能（Skills）与交付门禁脚本**，对话中一键挂载即可触发子智能体（Subagent）并行拆解、实时流式监控与委托详情追溯。

| 专家团市场（开发 / 架构 / 产品 / 投研 / 游戏 / 办公） | 对话中一键挂载专家团、技能与 MCP 连接器 |
|---|---|
| ![专家团市场](docs/assets/subagents/01-expert-teams-hub.png) | ![一键挂载专家团](docs/assets/subagents/04-composer-mount-team.png) |

| 多智能体协同现场（Todos 拆解 + Subagent 调度） | 委派子任务详情抽屉（完整约束 + 实时执行流） |
|---|---|
| ![多智能体协同现场](docs/assets/subagents/05-subagent-live-collab.png) | ![委派子任务详情](docs/assets/subagents/06-subagent-task-detail.jpg) |

| 同步 Subagent · 异步后台 Subagent · 专家角色同轮三路并发调度与汇总 |
|---|
| ![同步与异步子智能体并发调度](docs/assets/subagents/07-sync-async-expert-subagents.png) |

<details>
<summary>展开查看专家团 SOP 与成员配置详情（软件开发团队 / 产品设计团队）</summary>

| 软件开发团队（交付总监 / PM / 架构师 / 工程师 / QA + 交付门禁脚本） | 产品设计团队（产品总监 / PM / 用研 / UX / UI + 设计评审脚本） |
|---|---|
| ![软件开发团队](docs/assets/subagents/02-dev-team-sop.jpg) | ![产品设计团队](docs/assets/subagents/03-product-team-sop.jpg) |

</details>

### 技能市场与 MCP 连接器（Skills Hub & MCP Connectors）

内置 **40+ 精选技能包**（覆盖开发调试、文档表格、数据可视化、前端设计、多媒体处理等，支持自定义技能源与一键安装）以及可视化 **MCP 连接器管理面板**（支持 MCP `2025-03-26`、`stdio` / Streamable HTTP、OAuth 2.1 PKCE 鉴权、工具在线状态、日志查看与一键重连）。

| 技能市场（40+ 分类技能，支持自定义来源） | MCP 连接器（在线状态 / 暴露工具 / 日志 / 一键重连） |
|---|---|
| ![技能市场](docs/assets/skills-mcp/01-skills-hub.jpg) | ![MCP 连接器](docs/assets/skills-mcp/02-mcp-connectors.png) |

### 工作台皮肤与 DIY 一键换装（Workbench Skins）

工作台支持 **一键换肤、自定义背景图、背景轮换与皮肤插件扩展**——不仅能微调配色，还能整套重塑布局与交互氛围（如极客感拉满的 **Terminal 黑客终端风**、支持 `sakura / milk / ink` 多配色与壁纸轮换的 **悠悠定制皮肤**）。

| 极客终端风皮肤（Terminal Skin，全界面命令行重塑） | 悠悠 DIY 皮肤（多配色 + 自定义壁纸轮换 + 角色陪伴） |
|---|---|
| ![终端皮肤](docs/assets/skins/02-terminal-skin.jpg) | ![悠悠 DIY 皮肤](docs/assets/skins/03-yoyo-diy-skin.jpg) |

<details>
<summary>展开查看桌面端一键换肤面板（默认暗色）</summary>

![工作台皮肤一键换装面板](docs/assets/skins/01-skin-switcher.png)

</details>

### 多工作台一键变身 & 造梦 AI（文生图 · 文生视频 · 图生视频 · 视频生视频）

Laji 不止是一个编码工具，更是一个 **可一键变身的多工作台底座**（编码工作台 ↔ 造梦 AI ↔ 游戏制作等独立领域工作台）：

- **节点式无限画布**：支持 **文本 → 图片（文生图）→ 视频（文生视频 / 图生视频）→ 动作控制/转绘（视频生视频）** 可视化串联。
- **短剧六阶段工业化流水线**：`01 设定 → 02 资产（角色多造型 + 台词声线）→ 03 剧本 → 04 分镜（多版本对比 + 首尾帧）→ 05 批量生成（480P/720P/1080P + 角色一致性 + 镜间接力）→ 06 后期时间线`。

| 多工作台一键变身（编码 / 造梦 AI / 游戏制作） | 节点式无限画布（文生图 → 图生视频 → 视频生视频） |
|---|---|
| ![多工作台一键变身](docs/assets/studio/01-workbench-morph-switcher.jpg) | ![节点式无限画布](docs/assets/studio/03-infinite-canvas-pipeline.jpg) |

| 角色造型与台词声线资产库（一致性保障） | 批量出片队列（480P/720P/1080P · 镜间接力） |
|---|---|
| ![角色与声线资产库](docs/assets/studio/04-character-voice-assets.jpg) | ![批量出片队列](docs/assets/studio/06-batch-render-queue.jpg) |

<details>
<summary>展开查看造梦 AI 创作首页、多版本分镜面板与媒体资产库</summary>

| 造梦 AI 创作首页（对话 / 上传剧本 / 转绘 / 画布） | 多版本分镜故事板与成片时间线 |
|---|---|
| ![造梦AI创作首页](docs/assets/studio/02-studio-home.jpg) | ![多版本分镜面板](docs/assets/studio/05-storyboard-versions.jpg) |

| 多模态生成资产库（图片 / 视频 / 音频统一管理） |
|---|
| ![媒体资产库](docs/assets/studio/07-media-assets-library.jpg) |

</details>

### 创意工坊、桌面宠物与启动动画（Workshop & Desktop Companion）

基于 `laji.plugin.toml` 插件平台打造 **创意工坊（Workshop）**：支持一键安装扩展桌面宠物（小小桌宠、KuroCat、自定义团队吉祥物 `ling`、百态动作角色包）、**伙伴的手（Pet Hands）**、**深海启动动画（Splash Intro）** 与独立桌面应用（如造梦 AI）。桌宠可随 Agent 状态（思考、执行、等待确认、报错、空闲）实时切换动画与气泡提示。

> 🎬 **[点击观看创意工坊与桌面宠物完整演示视频（MP4）](https://github.com/aha-iii/laji/releases/download/v2.2.0/workshop-pet-demo.mp4)**

| 创意工坊插件市场（桌宠 / 角色包 / 启动动画 / 伙伴的手） | 桌宠实时常驻陪伴（随 Agent 状态联动反馈） |
|---|---|
| ![创意工坊插件市场](docs/assets/workshop-pet/01-plugin-workshop.jpg) | ![桌宠实时陪伴](docs/assets/workshop-pet/03-pet-companion-live.jpg) |

<details>
<summary>展开查看桌宠角色包详情与动作预览矩阵（100+ 状态动作）</summary>

![桌宠角色包动作预览](docs/assets/workshop-pet/02-pet-character-actions.jpg)

</details>

### 2. 高韧性 Rust Agent 运行时（`laji-runtime`）
- **永不静默卡死**：独立 OS 线程 + DB 双层 Stall Watchdog、`catch_unwind` 异常兜底。
- **流式断流续写（`stream_cut`）**：网关/网络中途掐断时保留已输出正文与工具调用，在可配置时间窗内指数退避续写或自动切换 Fallback 模型。
- **灵活 Subagent 编排**：支持同步、异步后台（Detached）与运行时 Steer 纠偏，提供 `Handoff` / `Fork` / `Git Worktree` / `Docker` 5 种隔离模式。

### 3. 行业领先的图谱长记忆系统（`mens0` Cognitive Memory）

大多数 Coding Agent 的记忆只是往 `.md` 文件里追加几行静态文本，越积越乱且极易产生幻觉；Laji 默认内嵌自研 **`mens0` 认知图谱记忆引擎**，让 Agent 真正做到「记得准、不乱记、会联想、可审计」：

- **语义 + 情景双路记忆**：同时沉淀长期项目事实/用户偏好与跨会话情景摘要（`Episode`），而不是扁平文本堆砌。
- **2-hop 实体图谱联想召回**：针对中英文优化的 CJK 分词 + 稀疏哈希 + 2 跳实体关系图检索，无需外挂重型向量库即可跨会话精准召回；3 秒超时自动降级至高置信度置顶记忆。
- **防幻觉写入门控（WriteGate）+ 来源溯源**：每条记忆严格追踪来源（如「用户原话」/ 工具结果 / 模型推断），低置信度推断自动进入 **「待确认的记忆」** 队列等待人工审核，杜绝幻觉污染，并支持 `correct_memory` / `forget_memory` 更正遗忘。
- **90 天衰减再巩固 + 自动维护**：记忆随时间自然衰减、被召回时自动再巩固强化；每次 Run 结束自动抽取 `ADD / UPDATE / FORGET` 事实，定期冲突去重，并支持闲时跨会话画像归纳与 `.laji/memory.md` 人可读导出。

### 4. 纵深安全与企业级边界
- **8 级安全闸门（`laji-security`）**：出厂硬拒清单、Agent 自身防篡改、系统/凭据路径保护、Shell 作用域、供应链安装检测、提权拦截、外发与删除预算控制。
- **OS 级隔离**：macOS `/usr/bin/sandbox-exec`（Seatbelt）、Linux `bwrap`（`--die-with-parent` / `--unshare-pid` / `--unshare-ipc` / 条件 `--unshare-net`）、Docker 容器最小权限隔离。
- **DLP 脱敏 + 注入防护**：工具输出与审计日志自动剥离明文 API Key / Bearer Token / 私钥；外部网页与 MCP 返回内容强制包裹 `<untrusted_external_content>` 数据边界并检测 Prompt Injection。

---

## 快速开始

### 环境要求

- **Rust**：`1.92.0`（仓库根目录 [rust-toolchain.toml](rust-toolchain.toml) 已固定）
- **protoc**：`protobuf-compiler`（构建 `laji-protocol` 所需）
- **Node.js**：`>= 20.18`（仅构建 Electron 桌面端时需要；纯 CLI / Daemon 无需 Node）
- **ripgrep (`rg`)**：可选，推荐安装以加速仓库全文检索

### 方式 A：运行 CLI + Daemon

```bash
# 1. 编译 Rust CLI 与 Daemon
cargo build --release -p laji -p laji-host

# 2. 配置模型 Key（仅从环境变量读取，不落盘）
export LAJI_API_KEY=sk-...        # 或 OPENAI_API_KEY / ANTHROPIC_API_KEY

# 3. 启动 Daemon 并执行任务
./target/release/laji daemon start
./target/release/laji run "总结这个仓库的核心架构" --workspace /path/to/repo

# 常用模式：自动放行(-y) / 只读(--read-only) / 先出计划再执行(--plan) / 多轮对话(chat)
./target/release/laji run "修复失败的单测" -y
./target/release/laji run "重构配置加载模块" --plan
./target/release/laji chat --workspace /path/to/repo
```

### 方式 B：构建并启动桌面端（Laji Agent + 造梦 AI）

```bash
npm ci
cd apps/laji-agent
npm run build
npm start
```

### 常用管理与回滚命令

```bash
./target/release/laji tools                               # 查看内置工具与 MCP 在线状态
./target/release/laji runs list --limit 10                # 查看历史 Run 与用量
./target/release/laji checkpoints list <run_id>           # 查看文件修改快照
./target/release/laji checkpoints restore <checkpoint_id> # 一键回滚改动（自动建 undo 快照）
./target/release/laji memory show|edit|clear              # 查看/编辑项目记忆
./target/release/laji daemon stop
```

---

## 架构概览

```text
  CLI (apps/laji)        Desktop App (apps/laji-agent: 工作台 · 造梦AI · 伴侣)
         \                                      /
          +---------- 私有 gRPC / C-ABI --------+
                             |
                   laji-host (Rust Daemon)
   +-------------------------+-------------------------+
   |                         |                         |
laji-runtime            laji-context              laji-security / policy
(Loop/Subagent/Watchdog)(L0-L4/Compaction)        (8 Gates / Sandbox / DLP)
   |                         |                         |
laji-model              laji-mens0                laji-tools / edit / mcp
(Anthropic/OAI/Cache)   (Graph Memory)            (PatchSet / Checkpoint / MCP)
```

---

## 测试与确定性评测

```bash
bash scripts/check-crate-deps.sh                                         # Crate 依赖方向检查
cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                                                   # Rust 全量单测与集成测试
(cd packages/laji-client-core && npm run typecheck && npm run lint && npm test)
(cd apps/laji-agent && npm run typecheck && npm test)
```

---

## 文档导航

- [架构设计](docs/ARCHITECTURE.md) — 进程边界、Crate 分层、上下文分层与治理链路
- [安装与调试指南](docs/GETTING_STARTED.md) — 首次配置、端点/数据目录、平台传输层与排障手册
- [安全策略](SECURITY.md) — 纵深防御模型、OS 沙箱边界与漏洞上报通道
- [贡献指南](CONTRIBUTING.md) — 开发环境、架构约束与 PR 检查清单
- [更新日志](CHANGELOG.md) — 版本演进与变更记录

---

## License

本项目基于 [MIT License](LICENSE) 开源。
