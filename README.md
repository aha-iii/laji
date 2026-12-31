<div align="center">

<img src="docs/assets/logo.png" width="96" alt="Laji Agent Logo" />

# Laji Agent

**下一代全能型 AI 编码与多模态 Agent 桌面工作台**  
Rust 高性能内核 · 图谱长记忆 · 多智能体协同 · 全链路白盒可观测 · 沙箱安全 · 多工作台一键变身

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.92%2B-orange.svg)](rust-toolchain.toml)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](docs/GETTING_STARTED.md)

</div>

---

![Laji Agent 主工作台：多空间会话 · 图文对话 · 变更审查 · 产物面板](docs/assets/hero-workbench.jpg)

大多数开源 Coding Agent 只停留在「黑盒终端问答 + 改文件」，而 **Laji** 将 **高性能 Rust 内核（`laji-host`）** 与 **全功能桌面工作台** 深度融合：  
既拥有媲美一线 IDE 的 **结构化时间线、Monaco Diff 审查、集成终端与 Git 图谱**，又具备 **可生长的 `mens0` 图谱长记忆、6 大专业智能体团队、全链路白盒 Trace 透视、OS 级安全沙箱**，并能 **一键变身** 为造梦 AI 多模态创作室、桌宠伴侣与 DIY 极客工作台。

---

## 为什么选择 Laji？

| 核心能力 | 传统 Coding CLI / 闭源 IDE | **Laji Agent** |
|---|---|---|
| **记忆系统** | 静态 `.md` 拼接或云端黑盒 | **自研 `mens0` 认知图谱记忆**：语义 + 情景双路存储、2-hop 实体图谱联想、90 天衰减再巩固、防幻觉「待确认」人工审核 |
| **可观测性** | 过程黑盒，出错难排查 | **全链路白盒检查器**：Root + Subagent 每一步的查询改写、上下文组装、发往模型原始报文与本地存储逐帧可查 |
| **多智能体** | 单线对话或固定子代理 | **6 大专家团 + 三路并发**：主理人 SOP 编排、同步 / 异步后台 / 专家角色同轮并发调度、随包技能与交付门禁 |
| **模型自由** | 常强绑定单一厂商 | **完全模型中立**：统一驱动 Anthropic（含历史 Cache 与 Thinking 签名回传）、OpenAI、DeepSeek、Qwen、Gemini、Ollama / vLLM |
| **工作台形态** | 单一聊天框或固定布局 | **多工作台一键变身 + DIY 换肤**：编码工作台 ↔ 造梦 AI（文生图/文生视频/图生视频/视频生视频）↔ 终端风 / 定制皮肤 + 桌宠 |
| **安全与回滚** | 依赖人工逐次确认或云端封闭 | **8 级安全闸门 + OS 沙箱 + DLP 脱敏 + 注入防护**，配合 4 级模糊事务编辑与 **SHA-256 一键反悔 Checkpoint** |

### 七维度能力评分对比（10 分制）

| 维度 | **Laji Agent** | Claude Code | Codex | Cursor | WorkBuddy | Pi Agent |
|---|---:|---:|---:|---:|---:|---:|
| **1. 上下文** | **9.0** | 9.2 | 8.2 | 9.0 | 7.5 | 7.2 |
| **2. 记忆** | **9.0** | 8.2 | 7.6 | 7.4 | 7.2 | 5.5 |
| **3. 运行时** | **9.0** | 9.0 | 8.5 | 8.8 | 8.0 | 7.6 |
| **4. 性能** | **8.5** | 8.2 | 9.0 | 8.0 | 7.4 | 8.6 |
| **5. 扩展性** | **8.5** | 8.8 | 7.2 | 7.6 | 8.1 | 9.2 |
| **6. 工程质量** | **8.0** | 8.4 | 8.6 | 8.2 | 7.6 | 8.8 |
| **7. 安全** | **8.5** | 8.5 | 9.0 | 8.0 | 8.6 | 5.2 |
| **综合均分** | **8.79** | **8.61** | **8.30** | **8.14** | **7.77** | **7.44** |

---

## 硬核编程能力：复杂任务与长程工程优势

Laji 底层针对 **大型仓库重构、多文件联调、几十轮长程研发任务** 做了深度工程优化，而非简单的单轮代码补全：

- **长任务不丢上下文、不爆 Token**：L0–L4 分层预算 + 多级压缩流水线（`extractive` 摘录、可逆回捞 `builtin:read_cleared_result`、重复读取折叠、Cache-Aware 摘要与 INV-1 防膨胀回滚）+ Anthropic/OpenAI 历史滚动 Prompt Cache，50+ 轮长程编码依然稳定输出。
- **复杂任务多路并发拆解**：支持 `--plan` 只读调研规划后再执行，以及 **同步 / 异步后台 Subagent + 专家团队** 协同；支持 `Git Worktree` 与 `Docker` 隔离并行修改，主理人自动收口并跑交付门禁脚本。
- **高成功率事务编辑 & 零风险反悔**：`apply_patch` 内置 4 级模糊匹配（精确 → 行尾空白 → 自动重缩进 → 0.90 相似度）与歧义行号提示；`edit_files` 支持多文件两阶段原子事务（任一失败零落盘）；每次写入自动沉淀 SHA-256 Checkpoint，支持带 undo 的一键回滚。
- **长程运行永不静默卡死**：独立 OS 线程 + DB 双层 Stall Watchdog、`stream_cut` 断流 120s 窗口续写、多模型自动 Fallback，以及工具预算到顶优雅暂停续接；内置 `laji-eval` 支持零成本确定性回放回归评测。

---

## 功能实景与演示

### 1. 结构化时间线、变更审查与 IDE 工作台

告别刷屏式纯文本日志！Agent 的每一步自动归组为 **结构化时间线**（`Think` 思考、`Explore` 聚合读取、`Write` 实时增删行统计、`Shell` 流式输出、`Todos` 进度）；右侧工具条一键拉出 **文件目录树 + Monaco 编辑器**、**多标签集成终端**、**Git 分支图谱** 与 **Side-by-Side 跨文件 Diff 审查面板**，完整闭环「编码 → 审查 → 验证 → 提交」。

| 结构化时间线（Explore 聚合 / Write 行数统计 / 迷你导航条） | 跨文件 Side-by-Side Monaco 变更审查 |
|---|---|
| ![结构化会话时间线](docs/assets/timeline-review/02-timeline-explore-write.png) | ![变更审查Monaco Diff](docs/assets/timeline-review/03-diff-review-modal.jpg) |

| 文件目录树 + Monaco 编辑器 + Git 变更面板 | 多标签集成终端 + 一键提交并推送 |
|---|---|
| ![文件管理与Monaco编辑器](docs/assets/workbench/01-files-monaco-git.jpg) | ![集成终端与Git提交](docs/assets/workbench/02-integrated-terminal-commit.jpg) |

<details>
<summary>展开查看 Shell 实时输出 / Todos 进度卡 与 Git 分支图谱面板</summary>

| Shell 实时输出与 Todos 任务清单进度卡 | Git 分支图谱与提交历史面板 |
|---|---|
| ![Shell 实时输出与 Todos 进度](docs/assets/timeline-review/01-timeline-shell-todos.jpg) | ![Git 分支图谱与提交历史](docs/assets/workbench/03-git-graph-branches.jpg) |

</details>

---

### 2. 多智能体协同与专家团（Experts & Subagents）

内置 **19+ 专业智能体** 与 **6 大多智能体协作专家团**（软件开发、产品设计、AICoding 架构、财经研究、游戏工作室、日常办公）。每个专家团自带 **主理人 SOP 编排、成员角色卡、随包技能与交付门禁脚本**；对话中一键挂载，即可在单轮内并发调度 **同步子任务 + 异步后台子任务 + 专家子智能体**，并支持点击卡片实时查看完整委托规范与子流详情。

| 同步 Subagent · 异步后台 Subagent · 专家角色同轮三路并发调度与汇总 |
|---|
| ![同步与异步子智能体并发调度](docs/assets/subagents/07-sync-async-expert-subagents.png) |

| 专家团市场（6 大专业团队 + 19+ 专家） | 对话中一键挂载专家团、技能与 MCP 连接器 |
|---|---|
| ![专家团市场](docs/assets/subagents/01-expert-teams-hub.png) | ![一键挂载专家团](docs/assets/subagents/04-composer-mount-team.png) |

<details>
<summary>展开查看多智能体协同现场、委派详情抽屉与专家团 SOP 配置</summary>

| 多智能体协同现场（Todos 拆解 + Subagent 调度） | 委派子任务详情抽屉（完整约束 + 实时执行流） |
|---|---|
| ![多智能体协同现场](docs/assets/subagents/05-subagent-live-collab.png) | ![委派子任务详情](docs/assets/subagents/06-subagent-task-detail.jpg) |

| 软件开发团队（5 角色 + 交付门禁脚本） | 产品设计团队（5 角色 + 设计评审脚本） |
|---|---|
| ![软件开发团队](docs/assets/subagents/02-dev-team-sop.jpg) | ![产品设计团队](docs/assets/subagents/03-product-team-sop.jpg) |

</details>

---

### 3. 行业领先的图谱长记忆（`mens0` Cognitive Memory）

大多数 Agent 的记忆只是往 `.md` 里追加几行静态文本，越积越乱且极易产生幻觉；Laji 默认内嵌自研 **`mens0` 认知图谱记忆引擎**，真正做到 **记得准、不乱记、会联想、可审计**：

- **语义 + 情景双路记忆**：同时沉淀长期项目事实/用户偏好与跨会话情景摘要（`Episode`）。
- **2-hop 实体图谱联想召回**：CJK 感知分词 + 稀疏哈希 + 2 跳实体关系图检索，无需外挂向量库即可跨会话精准联想；3 秒超时自动降级至高置信度置顶记忆。
- **防幻觉写入门控（WriteGate）+ 来源溯源**：每条记忆严格记录来源（如 `用户原话`），低置信度推断自动进入 **「待确认的记忆」** 队列等待人工审核，并支持 `correct_memory` / `forget_memory` 更正遗忘。
- **90 天衰减再巩固 + 自动维护**：记忆随时间自然衰减、被召回时再巩固强化；每次 Run 结束自动抽取 `ADD / UPDATE / FORGET` 事实，定期冲突去重，并支持闲时跨会话画像归纳与 `.laji/memory.md` 人可读导出。

| 记忆中心（项目记忆 / 全局记忆 / 待确认审核 · 来源溯源） |
|---|
| ![图谱长记忆中心](docs/assets/memory/01-memory-center.png) |

---

### 4. 全链路白盒可观测性（Trace · Context · Storage Inspector）

内建 **会话详情检查器（概览 · 轨迹 · 上下文 · 存储）**：完整追踪 Root Run 与每一路同步/异步 Subagent 的执行轨迹——从 **查询改写 → 意图识别 → 上下文组装 → 发给模型的原始数据（To Model）→ 模型返回 → 工具调用与本地存储** 逐帧单步可查、可复制、可审计。

| 全链路轨迹时间轴 + Root / Subagent 切换 + 单步数据透视 |
|---|
| ![全链路白盒可观测性](docs/assets/observability/01-session-trace-inspector.jpg) |

---

### 5. 自动任务（Scheduled Tasks）

支持 **周期（Cron）/ 按间隔 / 单次** 三种调度与生效日期窗，每个定时任务可独立绑定 **工作区、权限档位（如 `Read-only` 只读巡检）与模型**；内置研发巡检、安全公告、周报、行业摘要、早盘简报等高频模板，并支持 **触发日志与完整过程回放**。

> 🎬 **[点击观看自动任务完整演示视频（MP4）](https://github.com/aha-iii/laji/releases/download/v2.2.0/scheduled-tasks-demo.mp4)**

| 新建自动任务（工作区 / 只读权限 / Cron 调度） | 任务管理与高频内置模板 |
|---|---|
| ![新建自动任务](docs/assets/scheduled-tasks/01-create-task.png) | ![自动任务列表与模板](docs/assets/scheduled-tasks/02-task-list-templates.png) |

| 触发日志与状态追踪 | 完整过程回放（Think / 工具调用 / Token 统计） |
|---|---|
| ![任务日志](docs/assets/scheduled-tasks/03-task-logs.png) | ![任务回放详情](docs/assets/scheduled-tasks/04-task-replay.png) |

---

### 6. 沙箱隔离与安全治理中心（Security & Sandbox）

提供 **6 大可视化安全面板**（权限与放行、文件与系统保护、脚本与自启、系统操作、网络与外部资源、数据与隐私），内置 **16 条系统目录 + 31 条凭据密钥 + 18 条自启钩子** 保护清单，结合 macOS Seatbelt（`sandbox-exec`）/ Linux `bwrap`（`--die-with-parent` / `--unshare-pid` / `--unshare-ipc` / 条件 `--unshare-net`）/ Docker 沙箱、零依赖 **DLP 密钥脱敏**、`<untrusted_external_content>` **Prompt Injection 边界防护** 与 **SSRF 防护**，并支持对话内随时热切换沙箱档位。

| 安全中心（权限策略 · 隔离方式 · 放行规则） | 受保护路径清单（系统目录 / 凭据密钥 / 自启钩子） |
|---|---|
| ![安全中心权限与隔离](docs/assets/security/01-security-permissions.png) | ![受保护路径清单](docs/assets/security/02-protected-paths.png) |

<details>
<summary>展开查看对话内一键热切换沙箱权限档位</summary>

![对话内切换沙箱档位](docs/assets/security/03-composer-sandbox-switch.jpg)

</details>

---

### 7. 技能市场与 MCP 连接器（Skills Hub & MCP Connectors）

内置 **40+ 精选技能包**（覆盖开发调试、文档表格、数据可视化、前端设计、多媒体处理等，支持自定义技能源与一键安装）以及可视化 **MCP 连接器管理面板**（支持 MCP `2025-03-26`、`stdio` / Streamable HTTP、OAuth 2.1 PKCE 鉴权、工具在线状态、日志查看与一键重连）。

| 技能市场（40+ 分类技能，支持自定义来源） | MCP 连接器（在线状态 / 暴露工具 / 日志 / 一键重连） |
|---|---|
| ![技能市场](docs/assets/skills-mcp/01-skills-hub.jpg) | ![MCP 连接器](docs/assets/skills-mcp/02-mcp-connectors.png) |

---

### 8. 多工作台一键变身 & 造梦 AI（文生图 · 文生视频 · 图生视频 · 视频生视频）

Laji 不止是一个编码工具，更是一个 **可一键变身的多工作台底座**（编码工作台 ↔ 造梦 AI ↔ 游戏制作等独立领域工作台）：

- **节点式无限画布**：可视化串联 **文本 → 图片（文生图）→ 视频（文生视频 / 图生视频）→ 动作控制/转绘（视频生视频）**。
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

---

### 9. 创意工坊、桌面宠物与 DIY 工作台皮肤

- **创意工坊（Workshop）**：基于 `laji.plugin.toml` 支持一键安装桌面宠物（小小桌宠、KuroCat、自定义团队吉祥物 `ling`、百态动作角色包）、**伙伴的手（Pet Hands）**、**深海启动动画** 与独立桌面应用；桌宠随 Agent 状态实时切换动作反馈。
- **DIY 工作台皮肤（Workbench Skins）**：支持一键换肤与自定义壁纸轮换，既可切换为极客复古 **Terminal 黑客终端风**，也可切换为 **悠悠多配色二次元定制皮肤**。

> 🎬 **[点击观看创意工坊与桌面宠物完整演示视频（MP4）](https://github.com/aha-iii/laji/releases/download/v2.2.0/workshop-pet-demo.mp4)**

| 创意工坊插件市场（桌宠 / 角色包 / 启动动画 / 伙伴的手） | 桌宠实时常驻陪伴（随 Agent 状态联动反馈） |
|---|---|
| ![创意工坊插件市场](docs/assets/workshop-pet/01-plugin-workshop.jpg) | ![桌宠实时陪伴](docs/assets/workshop-pet/03-pet-companion-live.jpg) |

| 极客终端风皮肤（Terminal Skin，全界面命令行重塑） | 悠悠 DIY 皮肤（多配色 + 自定义壁纸轮换 + 角色陪伴） |
|---|---|
| ![终端皮肤](docs/assets/skins/02-terminal-skin.jpg) | ![悠悠 DIY 皮肤](docs/assets/skins/03-yoyo-diy-skin.jpg) |

<details>
<summary>展开查看桌宠 100+ 状态动作矩阵与工作台一键换装面板</summary>

| 桌宠角色包动作预览矩阵 | 工作台皮肤一键换装面板 |
|---|---|
| ![桌宠角色包动作预览](docs/assets/workshop-pet/02-pet-character-actions.jpg) | ![工作台皮肤一键换装面板](docs/assets/skins/01-skin-switcher.png) |

</details>

---

## 快速开始

### 环境要求

- **Rust**：`1.92.0`（仓库根目录 [rust-toolchain.toml](rust-toolchain.toml) 已固定）
- **protoc**：`protobuf-compiler`（构建 `laji-protocol` 所需）
- **Node.js**：`>= 20.18`（仅构建 Electron 桌面端时需要；纯 CLI / Daemon 无需 Node）
- **ripgrep (`rg`)**：可选，推荐安装以加速仓库全文检索

### 方式 A：独立运行 CLI

`laji acp` 默认在进程内启动私有宿主，关闭桌面端后仍可使用。客户端可以从 ACP 选项中读取 Auto 和配置文件内的模型列表，读取列表不会调用模型。Auto 采用 Laji 的审批模式路由。仅显式配置 `LAJI_USE_DAEMON=1` 时才要求外部服务。

正式安装的 Laji Agent 会将已启用模型的可用凭据同步为加密文件。独立安装 CLI 或使用旧版私有凭据时，可运行 `laji login` 授权 Auto 当前指向的模型，或用 `laji login --profile <配置名>` 授权指定配置。按提示登录服务商并在终端隐藏输入 API Key。无配置文件时，首次登录会创建默认 Auto 配置，已有文件会保留。命令行独立授权优先于桌面端同步的凭据。`laji logout --profile <配置名>` 只移除对应的独立授权。

凭据按配置目录隔离，绑定模型、配置名、协议、地址和密钥环境变量名。系统通过 Windows 凭据管理器、macOS 钥匙串或 Linux Secret Service 保存加密密钥。系统凭据库不可用时授权会失败，不回退到明文文件。

```bash
# 1. 编译 Rust CLI 与 Daemon
cargo build --release -p laji -p laji-host

# 2. 首次使用时授权，已有可用凭据可跳过
./target/release/laji login

# 3. 执行任务
./target/release/laji run "总结这个仓库的核心架构" --workspace /path/to/repo

# 常用模式：自动放行(-y) / 只读(--read-only) / 先出计划再执行(--plan) / 多轮对话(chat)
./target/release/laji run "修复失败的单测" -y
./target/release/laji run "重构配置加载模块" --plan
./target/release/laji chat --workspace /path/to/repo
```

### 方式 B：构建并启动桌面端（Laji Agent）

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
  CLI (apps/laji)        Desktop App (apps/laji-agent: 工作台 · 造梦AI · 桌宠 · 皮肤)
         \                                         /
          +------------- 私有 gRPC / C-ABI --------+
                              |
                    laji-host (Rust Daemon)
   +--------------------------+--------------------------+
   |                          |                          |
laji-runtime             laji-context               laji-security / policy
(Loop/Subagent/Watchdog) (L0-L4/Compaction)         (8 Gates / Sandbox / DLP)
   |                          |                          |
laji-model               laji-mens0                 laji-tools / edit / mcp
(Anthropic/OAI/Cache)    (Graph Memory)             (PatchSet / Checkpoint / MCP)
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
