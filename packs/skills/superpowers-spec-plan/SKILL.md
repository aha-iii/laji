---
name: superpowers-spec-plan
description: >-
  Write and execute Superpowers design specs and implementation plans in this
  monorepo. Use when starting cross-layer features, new plugin contribution types,
  API/proto changes, multi-product work, or when the user asks for architecture
  design before coding. Covers spec/plan paths, templates, checkboxes, and DoD.
---

# Superpowers Spec & Plan

与 rule `superpowers-workflow.mdc` 一致。Windows Cursor 编辑；Rust/Go/脚本验证走 WSL（见 `wsl-scripts`）。

## 何时必须写 Spec

满足 **任一** 即先写或更新 spec：

- 跨 ≥2 逻辑层（UI+Store、API+Domain 等）
- 跨产品（WAF / Control / Agent / Platform）
- 新 Port、新插件 `contributions.*` 类型、新 gRPC 服务
- Breaking change（Proto、IPC、manifest、migration）

单文件 bugfix、纯文案、域内小改 → **跳过 spec**，仍遵守 `nerve-coding-standards.mdc`。

## 路径

| 类型 | 路径 |
|------|------|
| Monorepo spec | `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` |
| Monorepo plan | `docs/superpowers/plans/YYYY-MM-DD-<topic>.md` |
| 产品 spec 副本 | `<Product>/docs/superpowers/specs/`（须与根 spec 不矛盾） |
| 产品 L0 | `<Product>/AGENTS.md` |

日期用 ISO `YYYY-MM-DD`；topic 用 kebab-case 英文或拼音业务词。

## Spec 模板（复制后填空）

```markdown
# <标题>

> 状态：草案 | 已批准 | 已实现（版本/日期）

## 1. 目标与范围
- 解决：
- 不做：

## 2. 产品边界
- 归属产品：
- 与相邻产品接口：

## 3. 分层与依赖
（UI → API → Store → Domain → 契约；列出新增 crate/包）

## 4. 扩展点 / 插件
- Port 或 manifest 段：
- 不可插边界（若动 Agent/Cortex）：

## 5. 数据与迁移
- migration 文件（若有）：
- 配置键（若有，注释要求见 nerve-config-and-code-comments）

## 6. 验收标准
- [ ] …
- [ ] WSL：`cargo test …` / `go test …` / `npm run build …`

## 7. 开放协作 / Breaking
- 兼容策略：
- 需同步的文档：
```

## Plan 模板

```markdown
# <标题> Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Spec:** `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`

## Task 1: …
- [ ] …
- [ ] 验证：…

## Task N: 文档与收尾
- [ ] 更新 AGENTS.md / ARCHITECTURE（若需要）
- [ ] WSL 全量验证（贴退出码）
```

## 执行 Plan 时

1. 一次只做一个 `- [ ]` 块；完成再勾。
2. 每步结束跑 **该步** 的验证命令，不要最后统一「应该没问题」。
3. 范围膨胀 → 停写代码，回 spec 修订或新开 plan。
4. 完成全部勾选后跑 skill `nerve-architecture-check`。

## 与架构 rule 的交叉引用

- 分层 / 插件边界 → `nerve-architecture-and-plugins.mdc`
- Cortex 插件 SSOT → `docs/superpowers/specs/2026-09-06-cortex-plugin-platform-design.md`
- Nerve-agent Port → `Nerve-agent/Laji/AGENTS.md`

## 禁止

- 无 spec 跨产品塞代码。
- Plan 全勾但未跑 WSL 验证就交付。
- Spec 里 marketing 话术抄进源码注释。
