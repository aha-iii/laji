# 只读示例脚本：收集仓库上下文
# 安装后位于 skill-bin 独立目录，用 `pwsh -File scripts/collect-context.ps1` 调用。
# 刻意不做任何写操作——改动类脚本请另建文件，并在 SKILL.md 里写明副作用。

$ErrorActionPreference = "Stop"

Write-Output "== branch =="
git rev-parse --abbrev-ref HEAD

Write-Output "== status =="
git status --short

Write-Output "== recent commits =="
git log -n 5 --oneline
