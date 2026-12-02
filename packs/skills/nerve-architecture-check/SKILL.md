---
name: nerve-architecture-check
description: >-
  Pre-completion architecture and production readiness checklist for Nerve
  monorepo changes. Use before claiming done, before PR, or after major refactors.
  Covers layering, plugin boundaries, comments, WSL verification, OSS hygiene,
  and Superpowers DoD. Complements nerve-coding-standards and superpowers-workflow.
---

# Nerve 架构与完成前自检

宣称 **完成 / 可合并 / 商业可用** 前执行。与 rule `nerve-coding-standards.mdc` §5、`superpowers-workflow.mdc` §7、`nerve-oss-contribution.mdc` 叠加。

**只勾选与本次改动相关的项**；无关项标 N/A，但 WSL 验证与分层归属几乎总是相关。

## A. 范围与文档

- [ ] 改动落在正确 **产品**（WAF / Control / Agent / Platform / Native…）
- [ ] 跨层/跨产品/新插件类型 → 已有或已更新 **Superpowers spec**；大改有 **plan** 勾选
- [ ] `AGENTS.md` / `ARCHITECTURE.md` 与实现一致（若触及分层或 Port）
- [ ] Breaking change 已在 PR/描述标注 `BREAKING:` 并双端同步契约

## B. 分层（见 nerve-architecture-and-plugins.mdc）

- [ ] 依赖单向：UI → API → Store → Domain → 契约
- [ ] 算法不在 `*-api` / Handler / React 组件
- [ ] 无平行模块（平行 UI 体系、平行 CSS、平行 migration 入口）
- [ ] Rust：库在 `crates/`，binary/前端在 `apps/`（monorepo-rust-layout）
- [ ] TS：`packages/` 不被 apps 反向依赖

## C. 插件（若触及 Agent/Cortex 扩展）

- [ ] 新能力挂 Port 或 `nerve.plugin.toml` 贡献，未改内核状态机/审批/执行器/secrets
- [ ] manifest 权限 honest；Enable/Disable/Uninstall 无幽灵文件
- [ ] 新贡献 **类型** 先有 plugin platform spec（见 nerve-plugin-authoring）

## D. 数据与安全

- [ ] DDL 仅在 `migrations/*.sql`；业务代码无 `CREATE TABLE`（no-ddl-in-business）
- [ ] 无 secrets / 生产 IP 进 diff
- [ ] workspace_root / path 校验 fail-closed（Agent 路径不变量）
- [ ] 失败路径：校验、超时、错误带上下文；生产路径不吞错、不随意 `unwrap`

## E. 注释与配置（nerve-config-and-code-comments）

- [ ] 新增配置键：含义、单位、默认、env 覆盖
- [ ] 公开 API / 结构体字段：来源配置或协议说明
- [ ] 无营销/敷衍注释（「先这样」「很牛」）
- [ ] 技术债：`TODO(owner): 原因 + 退出条件`

## F. UI（若触及 Console/Dashboard/Cortex）

- [ ] `@nerve/ui` / `components/ui.js` 封装，非手写平行 ant 体系（nerve-ui-interactions）
- [ ] 登录页 `NerveLoginPage`（nerve-login-ui）
- [ ] 表格：NerveTable + 分页 + 工具栏规范

## G. 规则包（若触及 packs/baseline）

- [ ] 参数 vs 命令消歧；无 Rust 不支持的 lookaround
- [ ] 正负样本在 `packs/.../samples/`
- [ ] 未用宽 `90-allow` 顶替规则质量（nerve-baseline-rule-authoring）

## H. 构建与验证（WSL 强制）

Windows 编辑；**验收在 WSL**（wsl-scripts / wsl-go）：

```powershell
$wsl = "C:\Windows\System32\wsl.exe"
# Rust 示例
& $wsl -e bash -lc 'cd /mnt/d/workspace/waf/Nerve-agent && cargo test -p <crate> 2>&1 | tail -n 50'
# TS 示例
& $wsl -e bash -lc 'cd /mnt/d/workspace/waf/Nerve-agent && npm run build -w apps/cortex-agent 2>&1 | tail -n 30'
```

- [ ] 相关 `cargo test` / `go test` / `npm run build` 在 WSL 执行，**退出码 0**（或说明已知 flaky 与 issue）
- [ ] 输出已截断贴回（不全量 dump target/ node_modules 日志）
- [ ] 修改 `.sh` 已 LF 转换（shell-scripts-lf）

## I. OSS 卫生（nerve-oss-contribution）

- [ ] 无未经审批 bulk replace；误伤扫描 0 命中（若做过批量修复）
- [ ] Commit/PR：Why + test plan；无虚假「已通过」
- [ ] Diff 最小必要；无无关 reformat

## J. 交付结论

全部相关项通过后，才可对用户/Reviewer 说：

- 「完成」「可合并」「商业/生产可用」

未通过 → 先改再交付；不足够生产级时 **不要** 把原型说成商业级。

## 快速分流

| 改动类型 | 必跑章节 |
|----------|----------|
| Rust daemon/core | A, B, D, E, H |
| Cortex Desktop UI | A, B, E, F, H |
| 插件包 | A, C, E, H + nerve-plugin-authoring |
| WAF 规则 YAML | A, G, H |
| 仅文档 | A, I |
