# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

---

## [2.2.2] - 2026-12-12

### Added
- 会话归档与「已归档的聊天」页。
- 会话分叉：从任意一条消息开分支继续；可整条复制成新会话后接着聊，会话视图透传分叉入口。
- 附件支持粘贴与拖放，剪贴板位图直接落盘。
- 原型与挂件预览块：完整交互、按内容量算高度、离屏停动画。
- 输入区排队发送、会话滚动调整、产物预览。
- 文件面板与整套浅色主题。
- 玻璃态从外部皮肤包迁为内置皮肤；皮肤包支持拖放与粘贴安装。
- 客户端内置技能目录，专家按技能过滤。

### Changed
- **产品名统一为 Laji**：`productName` / 窗口标题 / macOS `CFBundleName` / Windows `Laji.exe` / 安装包与发版资产名都去掉 “Agent”；`laji-agent` 这个包名、`com.nerve.laji.agent` 应用 ID 与 `laji-agent://` 协议保持不变（升级与协议注册依赖它们）。
- Windows 默认安装目录改为 `%LOCALAPPDATA%\Programs\Laji`；旧版的 `Programs\LajiAgent` 由 electron-builder 的旧版卸载步骤清掉，不会留两份。
- MCP OAuth 授权页标题与客户端名跟随产品名（`Laji MCP Client`）。
- 构建脚本可指定 npm registry，`dev` 脚本默认走官方源；`computer_use` 策略与图标调整。

### Fixed
- 原型预览高度自我回授导致的抖动；原型离屏时仍在跑动画；复制图片被 CSP 拦截。
- 右键运行状态条直接隐藏。
- 升级不丢数据：`userData` 默认目录从 `…/Laji Agent` 变为 `…/Laji`，启动时若新目录未建、旧目录在，直接把 `userData` 指回旧目录；`~/.laji`（config.toml / 技能 / 专家 / 插件）本来与产品名无关，不受影响。

---

## [2.2.1] - 2026-12-10

### Added
- VS Code extension that hosts the desktop panels inside the editor.
- Markdown opens as a rendered preview, with a one-click switch back to source.
- `prototype` fenced blocks render an interactive HTML prototype inside the conversation.
- Image preview supports wheel zoom, drag panning and double-click reset.
- Sub-agent artifacts are folded into the turn that spawned them.
- File references in final answers resolve to clickable links for the current session; web links and HTML files open in an in-window preview.
- Opening a file accepts a diff mode and a line range.
- Copying an answer, or a whole turn, keeps its attachment references.
- The model picker on a fresh install reuses the models already present on the machine.
- Tool allowlists accept wildcard patterns (`mcp:*`), so expert manifests can list a whole server.

### Fixed
- Streaming output no longer reorders the text selection while it grows.
- `redact` scans the byte prefix directly, so CJK and emoji output no longer panics.
- Attachment preview limit raised from 4 MiB to 12 MiB; oversized images are downsampled instead of rejected.
- Workspace boot idempotently adds `.laji/` to `.gitignore`, keeping run data out of the repository.

### Security
- Wired macOS `/usr/bin/sandbox-exec` execution in `run_terminal` with real Seatbelt availability probing (`macos_seatbelt.rs`).
- Re-evaluate `ChainedGovernanceEngine` after `PreToolUse` `ModifyArgs` hooks and fire `PreToolUse`/`PostToolUse` on parallel read batches.
- Wired `AuditLogSecuritySink` onto the primary governance engine across boot and config hot-reload.
- Added zero-dependency DLP secret redaction (`laji-security::redact`) for audit logs and `run_terminal`/`web_fetch`/`mcp:*` outputs.
- Added `<untrusted_external_content>` boundary & prompt-injection detection (`laji-security::prompt_guard`).
- Hardened Linux `bwrap` (`--unshare-pid`, `--unshare-ipc`, `--die-with-parent`, conditional `--unshare-net`) and Docker subagent containers (`--cap-drop=ALL`, `no-new-privileges`, `pids/memory` limits, default `--network=none`).
- Blocked IPv6 ULA (`fc00::/7`) and link-local (`fe80::/10`) addresses in `web_fetch` SSRF validation.

### Performance & Context
- Added rolling `cache_control: ephemeral` history breakpoint and full extended thinking (`signature_delta` / `redacted_thinking`) round-trip for Anthropic Messages API.
- Added `max_completion_tokens` and `prompt_cache_key` support for OpenAI reasoning models.
- Enabled SQLite `PRAGMA synchronous=NORMAL`, batched `AssistantDelta` persistence (`32` events / `150ms`), lock-free JSON serialization in `replace_messages`, and O(1) small-delta fast path in `stream_guard`.
- Fixed UTF-8 byte vs. Unicode char budget truncation across context renderers (`rules`, `attachments`, `memory`, `open_files`, `snippets`).
- Fixed `MemoryMode::Off` post-run write leaks and filtered synthetic `[Context]`/`[Task state]` messages in `memory_extract`.
- Enabled parallel I/O for explore read batches and pooled `reqwest::Client` instances for web tools.

### Engineering & CI
- Added `.github/workflows/ci.yml` for automated Rust and TypeScript checks on push/PR.
- Fixed `scripts/check-crate-deps.sh` to ignore `[dev-dependencies]`.
- Canonicalized workspace roots in `resolve_in_workspace` for macOS symlinked temp directories.
- Removed deprecated `crates/laji-index` from workspace members and pruned unused crate dependencies.
- Reorganized repository documentation (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/GETTING_STARTED.md`).

---

## [2.2.0] - 2026-12-07

### Added
- **Studio Creative Mode**: Integrated `studio-generate` (MLX video + image generation), budget-aware segment splitting, keyframe/concat/reframe post-processing, and `studio-media` protocol into `apps/laji-agent`.
- **Stream Cut Recovery**: Mid-stream SSE cut detection (`stream_cut:`) with per-run retry budget (`stream_cut_window_secs`) and fallback escalation.
- **Desktop Computer Use**: Added `builtin:computer_use` (`laji-cu` macOS Accessibility/CGEvent helper).
- **Skill Packs & UI**: Added frontend-design, data-visualization, slide-deck, storyboard-video skills, and session context panel.

### Fixed
- Fixed `node-pty` `spawn-helper` executable bit in `after-pack.cjs`.
- Unified approval toast styling and `buildApprovalHarnessModel` across windows.

---

## [2.1.2] - 2026-12-02

- Initial public source release: Rust daemon (`laji-host`), CLI (`laji`), Electron desktop clients, `laji-eval` deterministic replay harness, `mens0` embedded memory, and MCP client (`stdio` + Streamable HTTP).
