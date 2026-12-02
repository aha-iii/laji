# Laji 与 Codex / Claude Code / DeepSeek 对比

> **单一来源文档**（插件化 · 记忆 · 上下文压缩 · 交互对标 · 实现方案）  
> 交互原型：[prototypes/file-changes-review.html](./prototypes/file-changes-review.html) · [prototypes/tool-budget-limit.html](./prototypes/tool-budget-limit.html)  
> 关联架构：[ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) · [CONTEXT-ENGINE-V2-DESIGN.md](../../../docs/CONTEXT-ENGINE-V2-DESIGN.md) · [cortex-plugin-platform-design](../../../../docs/superpowers/specs/2026-09-06-cortex-plugin-platform-design.md) · [cortex-platform-v2-design](../../../../docs/superpowers/specs/2026-09-08-cortex-platform-v2-design.md)

---

## 1. 概念对齐

| 名称 | 本质 | 在对比中的角色 |
|------|------|----------------|
| **Laji**（Nerve-agent） | 自研 Agent 运行时 + Desktop / VS Code / CLI | 本文「我方」 |
| **OpenAI Codex** | OpenAI 一体化 CLI Agent | 闭源竞品 |
| **Claude Code** | Anthropic 一体化 CLI Agent | 闭源竞品 |
| **Cursor** | IDE 内置 Agent（参考 UX） | 文件 Review / Resume 等交互标杆 |
| **DeepSeek** | 模型 / API 供应商（非完整 Agent 产品） | Laji **可选后端** |

DeepSeek 网页 Chat 或裸 API **不含** daemon、checkpoint、MCP、并行 run——不与 Laji 同级对比；对比的是 **DeepSeek Harness（DSH）/ OpenAI 兼容网关 + 各 Agent 的上下文策略**。

---

## 2. 总览矩阵

| 维度 | Laji | Codex | Claude Code | DeepSeek（Harness/API） |
|------|--------|-------|-------------|-------------------------|
| 架构 | 本地 `lajid` + gRPC 客户端 | 厂商托管 + CLI | 厂商托管 + CLI | 无标准 Agent 壳；DSH 为 TS 参考实现 |
| 模型绑定 | 多厂商可换 | OpenAI GPT | Claude | 仅 DeepSeek 模型 |
| 事件真相 | `run_events` 事件溯源 | 黑盒 | 黑盒 | DSH：`event-surface` 思路类似 |
| 可审计 / Eval | `laji-eval` replay | 无 | 无 | 无官方 eval harness |
| 插件化 | manifest + Port（v1 已落地） | 封闭 | MCP 为主 | 无 |
| 记忆 | flat `memory.md`（v2 设计中） | 厂商内部 | Project memory 等 | 无一等记忆 |
| 上下文压缩 | 多级流水线（可配置、可测） | OpenAI compact API + local | 黑盒长上下文 | DSH cache-aware compact |

---

## 3. 插件化

### 3.1 产品策略对比

| 维度 | Laji | Codex | Claude Code |
|------|--------|-------|-------------|
| 扩展单元 | `laji.plugin.toml` + `.nplugin` 目录 | 无公开 manifest | MCP server + 内置能力 |
| 技能 / 规则 | `contributions.skills` / `contributions.rules` → L0 注入 | 内置 | CLAUDE.md / 项目规则 |
| 工具扩展 | Builtin 13 + **MCP Hub** + 插件 MCP | 固定工具集 | MCP + 内置 bash/edit |
| UI 扩展 | P2 `contributions.workbench` | 无 | IDE 集成为主 |
| 治理 | Installed → Enabled →（企业）Allowed | SaaS 账号 | 组织策略 |
| 内核边界 | Run 状态机 / 审批 / Tool 执行器 / Compaction 本体 **不可插** | 不可见 | 不可见 |

**差异要点**

- **Codex**：一体化，扩展靠 OpenAI 发版，用户无法自托管插件市场。
- **Claude Code**：MCP 已是事实标准；Skill/Rule 偏「项目内声明」，无统一安装生命周期。
- **Laji**：**Port + manifest** 双轨——Connector 走 MCP-first；声明式 Skill/Rule 走文件；内核只遍历 `ExtensionRegistry`，不为单插件开 special case。

### 3.2 Laji 实现方案

```text
Install → 校验 manifest → plugins/<id>/<version>/
Enable  → skills 复制 / rules → {config}/rules/ / MCP 写入 mcp-custom
Disable → 撤销 MCP + rules；registry 标记
Loop    → ToolRegistry = builtin + McpHub + 插件归因 MCP
L0      → AGENTS.md + .cursor/rules + 插件 rules + Skills 目录
```

| 模块 | 路径 | 职责 |
|------|------|------|
| Manifest 解析 | `crates/laji-plugin` | `laji.plugin.toml` v1 |
| Registry | Desktop `plugins-registry.json` + agentd `ListPlugins` | 安装态 / 启用态 |
| 贡献应用 | Desktop IPC `plugins:*` | 创意工坊 / 侧载 |
| v2 规划 | `laji-extensions` | `ExtensionRegistry`：context_layers / memory_hooks / orchestration |

**v1 已验收**：创意工坊安装、disable 无幽灵 MCP、rules 注入 L0、侧载、`ListPlugins` RPC。

**v2 待接**：`contributions.context_layers` → Context Plane；`memory_hooks` → 记忆写入建议；`workbench` → Desktop UI Host。

### 3.3 对标结论

| 目标 | 对齐对象 | Laji 做法 |
|------|----------|-------------|
| 工具生态 | Claude Code MCP | 已有 MCP Hub；插件 manifest 声明 MCP 连接器 |
| 项目规范 | Claude CLAUDE.md / Cursor rules | rules + AGENTS.md 发现 + 插件 rules |
| 可复现扩展 | 无直接竞品 | manifest 版本 + `min_laji` + eval fixture |

---

## 4. 记忆

### 4.1 产品策略对比

| 维度 | Laji（现状） | Laji（v2 设计） | Codex | Claude Code |
|------|----------------|-------------------|-------|-------------|
| 存储 | `memory.md`（项目 + 全局） | SQLite `memory_entries` + 导出 md | 黑盒 | Project / 会话记忆 |
| 来源追踪 | 无（flat 文本） | `MemorySource` + confidence | 无 | 部分可见 |
| 写入门控 | `builtin:remember` 直写 | WriteGate（Inferred 默认拒绝） | 黑盒 | 用户可见编辑 |
| 更正 / 遗忘 | 手工 edit 文件 | `correct_memory` / `forget_memory` 链 | — | 项目设置 |
| 注入位置 | L0（规则之后、repo map 之前） | verified / tentative 分区注入 | — | system / 项目上下文 |
| 幻觉风险 | 高（无来源、无冲突检测） | 冲突检测 + eval 门禁 | 未知 | 中等 |

**DeepSeek**：不提供 Agent 级记忆；若用 DeepSeek 作 Laji 后端，记忆能力 **完全由 Laji 实现**。

### 4.2 Laji 实现方案

**现状（P0，已实现）**

```text
写入：builtin:remember · CLI memory edit
格式：- [YYYY-MM-DD] note（core::memory，64 KiB 上限，正文去重）
路径：<workspace>/.laji/memory.md（项目）→ data_dir()/memory.md（全局）
注入：laji-context::memory，预算 memory_tokens
索引：不进入 codebase index
```

**v2（设计稿，见 platform v2 §4）**

```text
领域：laji-memory — MemoryEntry { source, confidence, supersedes, revoked }
存储：migration 010_memory_v2.sql
人读：memory export 单向生成 .laji/memory.md
门控：UserConfirmed / ToolResult 直写；Inferred 拒绝；矛盾 → builtin:correct_memory
注入：format_for_context — verified vs tentative 分区 + system 指引
Eval：memory-recall-10turn · memory-no-hallucination · memory-conflict
```

| 竞品能力 | Laji v2 映射 |
|----------|----------------|
| Claude project memory | `memory_entries` per workspace + 导出视图 |
| 用户确认事实 | `UserConfirmed` + CLI edit diff 解析 |
| 自动摘要记忆 | `SessionDigest`（confidence 0.7，可关） |
| 防幻觉 | WriteGate + 冲突检测 + eval |

### 4.3 对标结论

Laji 差异化在 **可审计来源链 + SQLite 真相 + eval 可测**。Claude Code 的 UX 优势是项目内编辑入口成熟；Laji 需在 Desktop 补 **memory 面板**（list / forget / correct）。

---

## 5. 上下文优化与压缩

### 5.1 产品策略对比

| 维度 | Laji | Codex | Claude Code | DeepSeek Harness (DSH) |
|------|--------|-------|-------------|------------------------|
| 透明度 | TokenMeter + breakdown 事件（V2） | 黑盒 | 黑盒 | event-surface + 部分开源 |
| 触发 | tokens / 消息数 / pressure_ratio / API overflow | 厂商 compact API + local | 长上下文 + 内部策略 | cache-aware compact |
| 工具输出 | head/tail prune + stale read 折叠 | local compact（曾 omit tools 伤 cache） | 黑盒 | ToolResultPruner 同级 |
| 摘要 | LLM 摘要 + mechanical fallback | OpenAI 专有 compact | 黑盒 | cache-aware summarize |
| 每轮轻量剪枝 | `snip_zombie_readonly_chains`（pre-turn） | 有类似思路 | snipCompact 对标 | snipCompact 对标 |
| Prompt 结构 | PromptEnvelope 设计（static/dynamic） | static prefix 纪律 | 项目 + 工具 | static + dynamic 分离 |
| Provider cache | Anthropic cache_control + DeepSeek cached_tokens 计量 | OpenAI prefix cache | Claude cache | DeepSeek prompt cache |

### 5.2 Laji 压缩流水线（已实现 + V2）

**每轮 pre-turn（Loop 内，零 LLM）**

```text
snip_zombie_readonly_chains
  → 在 keep_recent_turns 外折叠「只读 tool → 文本回复」僵尸链
  → snip 后 tool 消息降级为 user（避免 OpenAI/DeepSeek role=tool 缺 tool_call_id 400）
```

**CompactionPipeline（阈值或 overflow 触发）**

| 阶段 | 实现 | 文件 | 竞品对标 |
|------|------|------|----------|
| 1 Prune | head/tail 确定性剪枝超长 tool result | `compaction/pruner.rs` | DSH ToolResultPruner |
| 2 Stale read | 同 path 只保留最后一次 read_file | `compaction/stale_read.rs` | Cline 思路 |
| 3 Caveman | 压缩区内 assistant 文本确定性缩写 | `compaction/caveman.rs` | Magic Context（默认关） |
| 4 Summarize | cache-aware LLM 摘要 + mechanical fallback | `compaction/pipeline.rs` | DSH + Codex 教训合体 |
| 5 Replace | `[Conversation summary]` + compaction_id | `compaction/mod.rs` | DSH COMPACT_CHECKPOINT |

**触发逻辑**（`CompactionConfig` ← `config.toml [context]`）

- `compact_at_tokens` / `compact_at_messages` 绝对阈值
- `compact_pressure_ratio` × model max_context（默认 0.85）
- API `context_overflow` → `compact_overflow_aggressive`（keep_recent_turns=1）
- `async_compact_enabled`：turn 间隙后台摘要（不 mid-stream）

**上下文分层（L0–L4）**

| 层 | 内容 | Crate |
|----|------|-------|
| L0 | 规则、记忆、Skills | laji-context |
| L1 | repo map（Indexer） | laji-index |
| L2 | 显式附件、选区 | context hints |
| L3 | 检索 snippets | index + runtime 注入 |
| L4 | 对话 history + compaction | laji-runtime |

**V2 增量（设计稿，部分已落地）**

- `PromptEnvelope`：static / dynamic / ephemeral → 提高 Anthropic / DeepSeek prefix cache 命中
- `TokenMeter`：replay events + provider usage 锚定
- `ContextBreakdown` 事件：UI 可解释每层 token
- Summarize 请求 **保留 tools schema**（修复 Codex 类 omit-tools 伤 cache 问题）
- L2 read cache / L3 chunk dedup（Session 栈）

### 5.3 与 DeepSeek 作为后端

Laji 通过 `laji-model` OpenAI 兼容适配器调用 DeepSeek：

- `reasoning_content` → `ModelChunk::ReasoningDelta`
- `prompt_cache_hit_tokens` → `TokenUsage.cache_read_tokens`
- 工具消息 **必须** 带 `tool_call_id`（网关校验严于 Anthropic）
- 压缩与 snip 在 **Laji runtime** 完成，不依赖 DeepSeek 专有 compact API

即：**DeepSeek 提供模型与 cache；Laji 提供可观测、可配置的 Context Plane**。

### 5.4 对标结论

| 能力 | 领先/持平竞品点 | 待补齐 |
|------|-----------------|--------|
| 确定性 prune + stale read | 与 DSH 同级，且有 SessionToolCache 联动 | — |
| cache-aware 摘要 | 设计已吸收 Codex omit-tools 伤 cache 教训 | Summarize 完整 replay tools（V2） |
| 可解释性 | TokenMeter + breakdown 优于 Cursor/Codex 黑盒 | Desktop Context 面板 |
| pre-turn snip | 对标 Claude snipCompact | 已修 tool_call_id 400 |
| Eval | replay 断言压缩前后行为 | 更多 long-session fixture |

---

## 6. Builtin 工具对比

> **Tool Surface 设计（含 0 工具 Chat 面）**：[cortex-chat-surface-design.md](../../../../docs/superpowers/specs/2026-09-15-cortex-chat-surface-design.md)

### 6.1 横向矩阵（coding agent 核心）

| 能力 | Laji（现状） | Cursor SDK | Claude Code | Codex（codex-rs） | DSH Standard | DSH Minimal |
|------|----------------|------------|-------------|-------------------|--------------|-------------|
| 读文件 | `read_file`（页契约：事实页脚、覆盖并集、每 path 最多 3 页；非滑窗） | `read` | `Read` | `read_file` | `read` | `str_replace_editor view` |
| 列目录 | `list_dir` | `ls` | — | `list_dir` | — | — |
| 路径/内容搜 | `glob` / `grep` | `glob` / `grep` | `Glob` / `Grep` | `grep_files` | `glob` / `grep` | via `bash` |
| 语义搜代码 | `codebase_search` | 闭源索引 | 靠 Grep/Agent | `search_tool_bm25` | 组合策略 | — |
| 改文件 | `apply_patch` / `edit_files` | `edit` | `Edit` | `apply_patch` | `edit` | `str_replace_editor` |
| 写/删/改名 | `write_file` 等 | `write` | `Write` | patch | `write` | `create` |
| 终端 | `run_terminal` | `shell` | `Bash` | `shell` / `exec_command` | `bash` / `pwsh` | 持久 `bash` |
| 子 agent | `spawn_subagent` | `task` | `Agent` | `spawn_agent` | `subagent` | — |
| 任务清单 | `update_todos` | 闭源 | `TodoWrite` / `Task*` | `update_plan` | `todo_write` | — |
| 联网 | ✅ `web_search` / `web_fetch` | `webSearch` / `webFetch` | `WebSearch` / `WebFetch` | `web_search` | `web_*` | — |
| Browser | ✅ `browser_*`（IDE Webview 桥） | Browser MCP | — | — | — | — |
| Lint 读写 | ✅ `read_lints` / `fix_lints` | `ReadLints` / `FixLints` | — | — | — | — |
| Notebook | ✅ `edit_notebook` | `EditNotebook` | — | — | — | — |
| 生图 | ✅ `generate_image`（OpenAI） | `GenerateImage` | — | — | — | — |
| 记忆 | `remember` 系 | rules | 项目 memory | — | goal/skill | — |
| LSP | `lsp_symbol` | 闭源 | `LSP` | — | `lsp` | — |
| **0 工具纯对话** | ❌（Ask 最少 ~9 builtin） | ✅ `tools=[]` | ✅ `--tools ""` / `--bare` | 配置可关 | Minimal **2 工具** | ✅ 仅 benchmark |

DeepSeek **API / 网页 Chat** 无 builtin 表——只有模型；Agent 工具能力由 **Harness（DSH）** 或 **Laji** 等外层提供。

### 6.2 Laji 完整 builtin 清单（17 + 索引 3）

**Core（`BuiltinToolProvider`，始终注册）**

| 工具 | 类别 | 说明 |
|------|------|------|
| `builtin:read_file` | ReadOnly | 带行号读文本；页契约（事实页脚，非滑窗） |
| `builtin:list_dir` | ReadOnly | 列目录（.gitignore） |
| `builtin:glob` | ReadOnly | glob 找文件 |
| `builtin:grep` | ReadOnly | 内容搜索 |
| `builtin:apply_patch` | Write | 单文件 hunk 替换 |
| `builtin:write_file` | Write | 新建/覆盖 |
| `builtin:edit_files` | Write | 多文件事务 |
| `builtin:delete_file` / `rename_file` | Write | 单文件删/移 |
| `builtin:run_terminal` | Execute | shell |
| `builtin:update_todos` | ReadOnly | 任务清单事件 |
| `builtin:remember` / `forget_memory` / `correct_memory` | Write | 项目记忆 |
| `builtin:spawn_subagent` | ReadOnly | 子 Run |
| `builtin:switch_mode` / `ask_questions` | Meta | 模式切换 / 澄清 |

**索引（`IndexToolProvider`，`[index].enabled` 且就绪时 +1～3）**

| 工具 | 说明 |
|------|------|
| `builtin:codebase_search` | BM25 + 可选向量 |
| `builtin:find_symbol` | 符号定义 |
| `builtin:lsp_symbol` | IDE LSP（可回退索引） |

**扩展**：`mcp:<server>:<tool>` 由 MCP Hub / 插件注册，非 builtin。

### 6.3 Run 内工具筛选（现状）

Run 启动时在 `engine.rs` 快照工具集；**不按用户 prompt 动态减工具**。

| 条件 | 筛选 |
|------|------|
| `RUN_MODE_INLINE` | `inline_edit()`（5 个） |
| preset `tools_allow` / `tools_deny` | `filter_by_preset` |
| `ReadOnly` / `Plan` | `read_only()`（~8） |
| `Lazy` + `Ask` | `lazy_ask_surface()`（9 builtin + 全 MCP） |
| `Auto` / `Debug` | 全 builtin + 全 MCP |
| `mcp_servers` 非空 | 仅列出的 MCP server |
| 子 agent 深度到顶 | 去掉 `spawn_subagent` |
| 每轮 `chat_stream` | `slim_tool_schema` 缩短 JSON，**数量不变** |

### 6.4 对标结论与目标

| 目标 | 对标 | Laji 做法（规划） |
|------|------|---------------------|
| 纯聊天低开销 | Cursor `tools=[]` · Claude `--tools ""` | **`ToolSurface::Chat`**：0 builtin schema，见 chat-surface spec |
| 代码任务 | 各家 full toolset | **`ToolSurface::Code`**（默认，现有逻辑） |
| 创作插件 | MCP-first | **`ToolSurface::Creative`**（P2）：仅插件 MCP + skill |
| 模式切换 | Cursor Ask↔Agent · Claude plan | 客户端 **续接 Run** 升 surface，或显式新开 Code Run |

---

## 7. 文件变更 / 审查交互

> 原型：[file-changes-review.html](./prototypes/file-changes-review.html)

Run 结束后，四产品心智不同：

| 产品 | 默认状态 | 主操作 | 撤销方式 |
|------|----------|--------|----------|
| **Cursor** | 已落盘 | **Review** → 单文件 side-by-side / 多文件 merged diff | checkpoint / git |
| **Codex** | **Applied**（已落盘） | View in editor / diff | checkpoint |
| **Claude Code** | **Pending**（待决策） | **Accept / Reject** → 接受后 applied | Reject → restore checkpoint |
| **Laji 现状** | 混合（pending 计数 vs kept 不同步） | 「审查变更」部分只 openFile | checkpoint 有，UI 未对齐 |
| **Laji 目标** | 已落盘 + 单一状态 | **Review** 开 Monaco diff / multi-file 面板 | checkpoint restore |

### 7.1 Laji 当前问题（待修）

1. 角标「待处理 0/1」与行内「已保留」、底部「已全部保留」**不同步**（`keptKeys` 纯前端 Set，不落 daemon）。
2. 「审查变更」曾走 `onOpenFile` 而非 `openRunReview`，无 diff 高亮。
3. 不应展示矛盾的 pending 计数——成熟产品要么 **Applied**（Codex），要么 **Pending→Accept**（Claude Code）。

### 7.2 推荐改法（对齐 Cursor）

```text
去掉「待处理 x/y」角标 → Run 结束显示「N 个文件」或单一 kept/reverted 状态
「审查变更」→ openRunReview(runId, checkpointId, paths) → 右侧 Monaco diff
若保留 Accept/Reject → 与 checkpoint restore 绑定，状态来自 daemon 事件
```

---

## 8. 工具预算到顶交互

> 原型：[tool-budget-limit.html](./prototypes/tool-budget-limit.html)

| 维度 | Cursor | Claude Code | Codex | Laji 现状 | Laji 目标 |
|------|--------|-------------|-------|-------------|-------------|
| 到顶状态 | 暂停，非 Completed | 每 turn ~20 次，暂停 | 暂停 + continue | 有时仍显示「已完成」 | `Stopped (budget)` |
| 可见提示 | Resume 条 | Tool-use limit 横幅 | — | 无 Resume | **Limit 卡片**（中文） |
| 继续动作 | Resume | Continue（新 turn） | continue | — | 继续任务 / 提高上限 |
| 预警 | 无官方 80% | 无 | — | 无 | Composer **32/40 轻提示** |
| Footer | 隐式 | 隐式 | — | — | `40/40 工具` + tokens + 耗时 |

---

## 9. 文档与代码索引

| 主题 | 文档 | 代码 |
|------|------|------|
| 插件 v1 | [cortex-plugin-platform-design.md](../../../../docs/superpowers/specs/2026-09-06-cortex-plugin-platform-design.md) | `crates/laji-plugin` · Desktop `plugins:*` IPC |
| 插件 v2 / Registry | [cortex-platform-v2-design.md](../../../../docs/superpowers/specs/2026-09-08-cortex-platform-v2-design.md) §3 | 规划 `laji-extensions` |
| 记忆 v2 | platform v2 §4 | 规划 `laji-memory` · `010_memory_v2.sql` |
| 上下文 V2 | [CONTEXT-ENGINE-V2-DESIGN.md](../../../docs/CONTEXT-ENGINE-V2-DESIGN.md) | `laji-context` · `laji-runtime/src/compaction/` |
| Token 审计 | [CORTEX-CONTEXT-TOKEN-AUDIT.md](../../../docs/CORTEX-CONTEXT-TOKEN-AUDIT.md) | `laji-context/tests/token_audit.rs` |
| Builtin / Chat Surface | [cortex-chat-surface-design.md](../../../../docs/superpowers/specs/2026-09-15-cortex-chat-surface-design.md) | 规划：`ToolSurface` · `engine.rs` · `PromptOptions` |
| 架构总览 | [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) | `lajid` · Loop · ContextEngine |

---

## 10. 修订记录

| 日期 | 说明 |
|------|------|
| 2026-09-14 | 初版：插件 / 记忆 / 上下文 + 实现方案 |
| 2026-09-14 | 合并文件变更与工具预算交互；定为 laji-agent/docs 单一来源 |
| 2026-09-15 | §6 Builtin 工具对比矩阵；链接 Chat Surface（0 工具）设计 spec |
