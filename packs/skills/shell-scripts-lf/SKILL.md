---
name: shell-scripts-lf
description: >-
  Enforces LF-only line endings for bash/shell scripts in this Windows+WSL repo.
  Use when creating or editing any .sh file, when the user hits `$'\r': command not found`,
  `syntax error near unexpected token $'{\r''`, `set: pipefail: invalid option`, or when
  running scripts under WSL/Linux after editing on Windows/Cursor.
---

# Shell 脚本必须用 LF（禁止 CRLF）

本仓库在 **Windows Cursor 宿主** 上编辑，在 **WSL/Linux** 执行。若 `.sh` 带 `\r`（CRLF），必现：

```text
$'\r': command not found
syntax error near unexpected token `$'{\r''
set: pipefail: invalid option
```

## 强制流程（每次改 .sh）

1. Write / StrReplace 写完 `.sh` 内容  
2. **同一轮对话内立刻转 LF**（不要交给用户 sed）  
3. 自检：文件字节中 **没有 CR(13)**

### Windows（Cursor 宿主）单文件

```powershell
$p = "d:\workspace\waf\path\to\file.sh"
$t = [IO.File]::ReadAllText($p) -replace "`r`n","`n" -replace "`r","`n"
[IO.File]::WriteAllText($p, $t, (New-Object Text.UTF8Encoding $false))
```

### 批量

```powershell
powershell -File scripts/fix-sh-lf.ps1
```

```bash
bash scripts/fix-sh-lf.sh
```

## 用户报错时

1. 认出是 CRLF，不是 bash 语法真错  
2. 对报错脚本（及同批改过的 `.sh`）执行上方转换  
3. 让用户重跑原命令；无需改业务逻辑

## 仓库约定

- `.gitattributes` / `.editorconfig`：`*.sh eol=lf`  
- 可执行脚本建议开头：

```bash
#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail
```

- `scripts/lib/*.sh` 被 source 的库脚本同样必须 LF（可不加重入块）  
- 扫描目录：`scripts/`、`docs/patent/`、各 `Nerve-*/scripts/`

## 自检清单

- [ ] 内容已写入  
- [ ] 已对本轮每个改过的 `.sh` 转 LF  
- [ ] 字节检查无 `\r`  
- [ ] **禁止**只回复「请自行 sed」当完成  

另见工作区规则：`.cursor/rules/shell-scripts-lf.mdc`（alwaysApply）。
