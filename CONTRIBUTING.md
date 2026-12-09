# 贡献指南（Contributing to Laji）

欢迎向 Laji 提交 Issue 与 Pull Request！

## 开发环境

1. **Rust 工具链**：仓库根 [rust-toolchain.toml](rust-toolchain.toml) 固定为 `1.92.0`，`rustup` 会自动切换。
2. **Protobuf 编译器**：确保本机已安装 `protoc`（macOS: `brew install protobuf`；Ubuntu: `sudo apt-get install protobuf-compiler`）。
3. **Node.js（可选）**：仅修改 `packages/*` 或 `apps/*` 前端时需要 `Node >= 20.18`。

## 本地检查清单

提交 PR 前请在本地确认以下检查通过：

```bash
# 1. Workspace 依赖方向检查（防止领域层反向依赖运行时/工具）
bash scripts/check-crate-deps.sh

# 2. Rust 格式、Clippy 与测试
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 3. 若修改了 TypeScript 客户端
(cd packages/laji-client-core && npm run typecheck && npm run lint && npm test)
(cd apps/laji-agent && npm run typecheck && npm test)
```

## 架构约束

- **`laji-core` 领域契约**：新增外部能力优先在 `crates/laji-core/src/ports/` 定义 trait，具体实现放在对应适配 crate，避免循环依赖。
- **安全与权限**：所有路径操作必须经 `resolve_in_workspace` / `resolve_read_path` 校验；新增工具需在 `ToolDefinition` 明确 `ToolKind`（`ReadOnly` / `Write` / `Execute`）。
- **提交规范**：使用 [Conventional Commits](https://www.conventionalcommits.org/)（如 `feat(model): ...`、`fix(security): ...`、`perf(store): ...`、`docs: ...`），每个 commit 保持单一职责。
- **仓库卫生**：请勿提交 `.bak` 备份文件、本地 `.pid` / 日志、临时测试产物或明文凭据。
