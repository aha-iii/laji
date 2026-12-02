---
name: wsl-scripts
description: >-
  Run all shell scripts, Rust cargo, deploy, and Linux-target builds in WSL for
  this Windows+WSL monorepo. Use when executing any .sh script, cargo build/test,
  deploy-runtime-to-test, apply-migrations, pack-dist-runtime, or when Windows
  reports wsl/cargo/go not found. Never use Windows host cargo/go as pass/fail
  evidence.
---

# 所有脚本与构建必须在 WSL 跑

与 rule `wsl-scripts.mdc` 一致。Windows Cursor 仅用于编辑；**执行一律 WSL**。

## 调用方式

```powershell
$wsl = "C:\Windows\System32\wsl.exe"
& $wsl -e bash -lc 'cd /mnt/d/workspace/waf/Nerve-waf/Nerve-waf && cargo build -p nerve-waf-controller --release'
```

路径：`d:\workspace\waf` → `/mnt/d/workspace/waf`

## 常见入口

| 任务 | WSL 命令 |
|------|----------|
| WAF Control 编译 | `cd .../Nerve-waf/Nerve-waf && cargo build -p nerve-waf-controller --release` |
| 发布测试 | `cd .../Nerve-waf/Nerve-waf && bash scripts/deploy-runtime-to-test.sh --up` |
| 迁移 | `cd .../Nerve-waf/Nerve-waf && bash scripts/apply-migrations.sh` |
| Go | 见 skill `wsl-go` |

## 禁止

- Windows 宿主 `cargo` / `go` 作为验收依据
- 修改 `.sh` 后不转 LF（见 `shell-scripts-lf`）

## 自检

- [ ] 命令在 WSL 内跑完，有退出码与输出
- [ ] 失败时贴 WSL stderr，再改代码重跑
