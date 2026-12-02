---
name: wsl-go
description: >-
  Run Go build/test/mod for this Windows+WSL monorepo inside WSL, never on the
  Windows host Go toolchain. Use when compiling Nerve / Nerve-observer /
  Nerve-cni / any Go module under d:\workspace\waf, when go.mod tidy is needed,
  when Windows reports toolchain not available / go not found, or when verifying
  Observer migration and Agent imports.
---

# Go 构建与测试必须在 WSL 跑

本仓库在 **Windows Cursor 宿主** 上编辑，**Go 以 WSL/Linux 为准**。

Windows 宿主常见失败：

```text
go: downloading go1.23 … toolchain not available
go : 无法将“go”项识别为 cmdlet…
```

**禁止**用 Windows `C:\Program Files\Go\bin\go.exe` 作为本仓库验收依据。

## 强制流程

1. 改完 Go 代码 / `go.mod` / import  
2. **同一轮对话内**用 WSL 执行 `go mod tidy` + `go test` / `go build`  
3. 以 WSL 退出码与输出为是否通过的证据  

### 调用方式（Cursor 宿主 PowerShell）

仓库在 `d:\workspace\waf`，WSL 路径一般为 `/mnt/d/workspace/waf`。

**优先**用仓库脚本（避免 PowerShell 引号把 `&&`/`PATH` 弄断）：

```powershell
# 改完 .sh 后务必 LF（shell-scripts-lf）
& "C:\Windows\System32\wsl.exe" -e bash /mnt/d/workspace/waf/scripts/verify-nerve-observer-wsl.sh
# 运行栈（relay/exporter）也走 WSL：
& "C:\Windows\System32\wsl.exe" -e bash /mnt/d/workspace/waf/scripts/run-nerve-observer-stack.sh start
```

启动脚本一览：`run-nerve-observer-stack.sh` · `run-nerve-observer-flow-relay.sh` · `run-nerve-observer-exporter.sh` · `run-platform-console.sh` · `run-laji-local.sh`

或登录壳（`bash -lc`），非交互时补全 snap Go：

```powershell
$wsl = "C:\Windows\System32\wsl.exe"
& $wsl -e bash -lc 'export PATH=/snap/bin:/usr/local/go/bin:$HOME/go/bin:$PATH; cd /mnt/d/workspace/waf/Nerve-observer && go mod tidy && go test ./...'
& $wsl -e bash -lc 'export PATH=/snap/bin:/usr/local/go/bin:$HOME/go/bin:$PATH; cd /mnt/d/workspace/waf/Nerve && go build -o build/agent ./agent/'
```

注意：`wsl -e bash script.sh` **不是** login shell，`/snap/bin` 可能不在 PATH——脚本内必须 `export PATH=/snap/bin:...`（见 `scripts/verify-nerve-observer-wsl.sh`）。

需要 `sudo` 的 agent 运行仍走现有 `bash scripts/...`（WSL），且 `.sh` 必须 LF（见 skill `shell-scripts-lf`）。

### 常用模块路径

| 模块 | 目录 | 典型命令 |
|------|------|----------|
| Nerve-observer | `/mnt/d/workspace/waf/Nerve-observer` | `go test ./...` · `make go-bins` |
| Laji | `/mnt/d/workspace/waf/Nerve` | `go build -o build/agent ./agent/` |
| Nerve-cni | `/mnt/d/workspace/waf/Nerve-cni` | `make` / `go test ./...` |

### replace 约定

- Agent：`Nerve/go.mod` → `replace github.com/nerve/observer => ../Nerve-observer`
- Observer：`Nerve-observer/go.mod` → `replace github.com/nerve/nerve => ../Nerve`

在 WSL 里 `go mod tidy` 时保持上述 replace，不要改成假远程版本号冒充完成。

## 自检清单

- [ ] 未在 Windows 宿主声称「编译通过」  
- [ ] 已用 `wsl -e bash -lc '… go …'`（或等价）跑通  
- [ ] 失败时贴 WSL 终端输出，再改代码重跑  

## 与相关 skill

- `.sh` CRLF：`shell-scripts-lf`  
- 本 skill **只管 Go 运行环境 = WSL**
