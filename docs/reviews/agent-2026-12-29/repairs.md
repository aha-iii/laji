# Laji 2.2.7 修复与复测

2026-12-29 · macOS arm64 · 工作树基于 `e2aa227` · [最初测试](tests.md) · [提示词实验](prompt-ab/README.md)

## 影响用户的变化

|场景|复现的问题|调整和验证|
|---|---|---|
|编辑器选区、附件、普通读取、跨运行的缓存读取|模型拿到旧版内容后，另一个进程保存的文件可能被随后写入覆盖。仅传 `--selection` 时实测磁盘变成了旧答案。|记录本次运行中已展示内容对应的文件摘要，提交前再检查。新版本需要同一版的所有页面读齐。只有未保存的编辑器选区且没有独立磁盘快照时，覆盖已有文件先要读取。|
|搜索和操作工具|扩大 grep 的结果上限仍可能返回旧的少量命中。新增文件可能在目录结果里消失。两次 MCP 操作可能只执行一次。|只给版本可校验的只读 `read_file` 复用结果。搜索、目录、交互和 MCP 都会重新执行。重复搜索可能更慢。|
|缓存开销|为保护写入，连续命中缓存也可能反复读取全文件核对。|Unix 在本次运行内复用成功的比对，依据路径、设备、inode、修改时间、状态变化时间和大小。单测中相同版本连续检查 100 次，内容比对函数只调用 1 次。最终写入校验独立执行。|
|严格回放与摘要|环境标题后的空行使临时路径进入指纹。引用表格混进摘要，“结论性”被截断。|只归一化指定环境段落的工作区路径。真实内容差异测试仍通过。恢复两个曾忽略的中文摘要用例。|
|桌面端|差异视图引用未声明的评论状态，切换会话的编辑器消息发错通道，Git 临时脚本在部分环境无法执行。|修正渲染和消息类型，保留普通文件评论。Git 操作使用隔离临时目录。更新测试以检查批量审批事件、回放快照、有效模型配置和缺失模型回退。|

## 实测范围

|检查|结果|
|---|---|
|25 个 Rust 库|常规 1,455 项通过，含 7 个因本机监听限制单独复测的用例。两个默认忽略的用例也单独通过，合计 1,457 项。|
|上下文、核心和提示词集成测试|32 项通过。|
|laji-eval|14 项库测试、3 项压缩和 4 项测试框架用例通过。库测试已计入前一组 Rust 库总数。跨临时目录封印及严格回放另连续通过 20 次。|
|桌面 Vitest|1,569 项加 5 个需要监听权限的文件中 47 项，共 1,616 项通过，7 项按既有条件跳过。|
|桌面构建|主进程、渲染层、兼容检查配置的类型错误分别从 236、1,257、1,103 降至 0。保留 strict 和 noUncheckedIndexedAccess。主进程与 preload 生产打包、Vite 生产构建通过。|
|[CLI 黑盒测试](runtime_regression.py)|11 种场景 × 两级缓存的 4 种组合，44 项通过。每例使用临时工作区、本地模拟模型和真实 CLI。禁用模型响应缓存，验证拒绝旧写、重读恢复、搜索和文件变化等行为。|
|34 道 Python 题首轮请求|新旧各 34 个请求，归一化配置目录后逐题系统文本、工具定义相同。系统文本 22,660 字节，工具 JSON 压紧后 9,061 字节。没有重新调用线上模型评答案或测命中率。|

## 复跑

在仓库根目录使用已有依赖执行。CLI 探针及部分测试需要本机回环端口。macOS 只读配置测试需要允许创建子沙箱的宿主终端。

```sh
cargo build --locked --offline -p laji
python3 docs/reviews/agent-2026-12-29/runtime_regression.py
cargo test --locked --offline --workspace --lib --no-fail-fast
cargo test --locked --offline -p laji-context --lib prompt_matrix_headings -- --ignored
cargo test --locked --offline -p laji-tools --lib read_only_profile_denies_write_at_kernel -- --ignored
cargo test --locked --offline -p laji-eval --tests
cargo test --locked --offline -p laji-system-prompt -p laji-core -p laji-context --test recloud_search_schema --test token_audit --test desktop_section --test golden_static_prompt --test mode_guardrails --test role_override --test todos_section
npm run typecheck -w apps/laji-agent
npm test -w apps/laji-agent -- --maxWorkers=3
npm run build:main -w apps/laji-agent
```

本机通过补齐可选原生模块 `lightningcss-darwin-arm64@1.33.0` 运行 Vite，未修改 npm 锁文件。实际渲染层构建在应用目录使用 Vite 输出到临时目录。VS Tree 的声明由 typecheck 先生成。桌宠测试优先用本地市场镜像，缺失时用 [KuroCat 5.1.3](https://github.com/13140983173/laji/releases/tag/kurocat-v5.1.3) 和 [laji-pet 1.2.9](https://github.com/13140983173/laji/releases/tag/laji-pet-v1.2.9) 的 Windows 包清单。KuroCat 压缩包 SHA-256 与目录一致。laji-pet 仅按范围读取 ZIP 内清单，包内版本实际为 1.2.8，保留原值，未核验整个压缩包。

## 尚未覆盖

文件保护针对本次运行中已记录的路径和受控补丁写入。外部命令自行改盘、跨运行沿用旧推理、最后一次检查与文件替换之间的竞态仍需独立处理。Windows 没有实机验证。尚未跑签名安装包、真实 GUI 长会话或线上模型完整 A/B。Rust 构建仍有警告。混用 CRLF 的文件在默认 Git 空白检查中会被标记，按 `git -c core.whitespace=cr-at-eol diff --check` 检查通过。
