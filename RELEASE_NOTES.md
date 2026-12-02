# Release Notes — v2.1.2（首个公开源码版本）

Laji 是一个本地运行的 AI 编码 agent：Rust daemon 负责 Agent 逻辑与工具执行，所有客户端通过 gRPC 与它通信。
本次发布首次公开源码，按模块整理如下。

## 概览

```
CLI (laji)   桌面客户端   Laji Agent   编辑器外壳
     \            |             |            /
      \           |              |               /
       +------- gRPC (AgentDaemon / AgentSession) -------+
                              |
                    Rust daemon（laji-host）
        core / context / tools / edit / mcp / memory /
        model / policy / security / store / eval ...
```

- 传输：Unix socket（Linux / macOS / WSL）或回环 TCP + 每次启动随机 token（Windows 原生）
- 审批模式：`ask` / `auto` / `read_only` / `plan`，硬 denylist 不可通过配置解除
- 存储：SQLite（runs / events / messages / checkpoints），带版本化迁移
- 协议：protobuf / gRPC，定义在 `proto/`

## 1. 仓库骨架与构建配置

- Cargo workspace（`crates/*` + `apps/laji`、`apps/laji-eval`）与 npm workspaces（`packages/*` + `apps/*`）双栈并存
- 许可证：MIT；edition 2021 / resolver 2；MSRV 1.75（`rust-toolchain.toml` 钉 1.92.0）
- 根 `.gitignore` 明确区分源码与本地产物（见文末「未纳入源码」）

## 2. 协议层

- `proto/` + `crates/laji-protocol`：`AgentDaemon` / `AgentSession` 服务定义与 prost 生成类型
- 事件流式回灌（`ToolStarted` / `ToolFinished` / `FilesChanged` / `TodosUpdated` / `ContextCompacted` / `CheckpointRestored`），客户端按 `call_id` 配对

## 3. Agent 运行时核心

- `laji-core`：核心 trait 与类型；`laji-runtime`：Run 生命周期；`laji-orchestration`：子 agent handoff
- `laji-context`：分层 token 预算（L0 规则 / 记忆 → L2 附件与选区）与对话压缩
- `laji-model`：模型 provider 适配、多 profile 与按任务路由、fallback
- `laji-intent`：规则 + LLM 合并的意图路由与查询改写
- `laji-planner`：Plan 模式的计划生成与审批流
- `laji-policy`：审批决策链（denylist > deny > read_only > allow > mode）
- `laji-security`：受保护路径、硬拒绝、供应链与出网校验
- `laji-system-prompt`：静态 system prompt 段落与 DefaultComposer
- `laji-subagent`：子 agent 规格装配与结果回灌

## 4. 工具、编辑与检索

- `laji-tools`：内置工具注册与 workspace 路径归一化
- `laji-edit`：多 hunk PatchSet 事务、模糊匹配三级回退、diff 预览与 checkpoint 回滚
- `laji-mcp`：MCP 客户端（stdio + Streamable HTTP），工具在线名映射 `mcp:<server>:<tool>`
- `laji-media`：附件分类、预算与视觉回退
- `laji-memory` / `laji-mens0`：Memory V2 写入闸门、格式化与 Markdown 导入
- `laji-rag` / `laji-index`：检索平面与代码索引（索引已于 2026-10-04 下线，保留配置兼容解析）
- `laji-plugin` / `laji-expert` / `laji-extensions`：插件清单解析、专家能力包与 hook 聚合

## 5. 存储与数据库迁移

- `crates/laji-store` + `migrations/000…011`：runs、审批、检查点、用量、上下文平面、工作区会话记忆、Memory V2、任务状态

## 6. daemon 宿主与 CLI

- `crates/laji-host`：RunExecutor 组装、私有 gRPC 服务、供 Electron 使用的 C ABI
- `apps/laji`：`laji` CLI —— `run` / `chat` / `approve` / `runs` / `checkpoints` / `index` / `tools` / `memory` / `daemon`

## 7. 评测

- `crates/laji-eval` + `apps/laji-eval`：进程内复用同一 RunExecutor，`--model live|replay|record`，replay 校验请求指纹；按通过率、token、耗时对比 baseline

## 8. 配套服务

- `services/control-api`：账号与用量控制面
- `services/sandbox-controller`：受控执行环境
- `services/wecom-adapter`：企业微信通道适配

## 9. TypeScript 客户端公共包

- `@laji/client-core`：gRPC 客户端、端点发现、daemon 生命周期、事件归一化与 reducer
- `laji-ui` / `laji-workbench` / `laji-markdown-*` / `laji-bridge-client` / `laji-plugin-sdk` / `vs-tree`

## 10. 桌面客户端与工作台

- `apps/desktop`：独立 Electron 客户端 —— workspace 切换、跨 workspace 任务列表、Monaco 文件与 diff 面板、集成终端
- `apps/laji-editor`：Monaco + 集成终端 + 内置 Agent 面板的工作台外壳（Code OSS 定制分支不入库）

## 11. laji-agent 应用

- `apps/laji-agent`：Electron 主程序（渲染层、主进程、打包配置）

## 12. 插件与专家包

- `packs/experts`：产品、研发、游戏、财务、日常等专家能力包
- `packs/skills` + `packs/skillhub`：技能包与技能市场索引
- `packs/pluginhub`：插件市场索引

## 13. 配置、模板与 schema

- `config/*.example.toml`：agent 与 MCP 配置样例
- `templates/`：专家包 / 技能包模板
- `presets/harness.toml`、`schemas/laji.plugin.schema.json`

## 14. 构建与运维脚本

- `scripts/`：本地 CI（fmt / clippy / test / smoke）、Windows 冒烟、跨平台检查、打包（NSIS / MSI / macOS）
- `tools/manifest.json`：工具清单

## 未纳入本次源码

| 内容 | 原因 |
|------|------|
| `packs/plugins/`（含桌宠 laji-pet） | 通过插件市场分发，体积 5.8G（内含 PyInstaller 产物与资源素材） |
| `target/`、`node_modules/`、`apps/laji-agent/{dist,release}`、`apps/*/resources/bin` | 本机依赖与编译产物 |
| `.laji/`（对话记录、剪贴板、截图、工具输出） | 本地运行数据 |
| `docs/prototypes/` | 设计过程稿 |
| `samples/skin-packs/` | 本地示例素材 |
| `*.dmg`、`.env` | 安装包与本地凭证 |

以上均可由源码重建，或从对应市场 / 构建脚本重新生成。

> 安装包以 Release 资产形式分发，不进入 git 历史。当前提供 macOS（Apple Silicon）的 `.dmg` / `.zip`
> 与 Windows x64 的 NSIS 安装包。
> Windows 包由 CI（`.github/workflows/release-windows.yml`）在 `windows-latest` 上构建，为精简版：
> 不含插件市场包（`packs/plugins`）、自带皮肤包与内置测试包（这三者未入库）。
> 版本号统一为 `2.1.2`：Rust workspace、桌面应用与安装包使用同一版本。

## 验证方式

```bash
bash scripts/ci-local.sh          # fmt / clippy -D warnings / test / smoke
bash scripts/smoke-daemon.sh      # daemon + CLI 端到端冒烟（不需要 API key）
npm ci && npm run -w laji-agent build   # 客户端
```
