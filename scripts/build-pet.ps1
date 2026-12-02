# 单独构建并交付 laji-pet 冻结包（PyInstaller onedir → <DevRoot>\laji-pet）。
#
# npm run build:pet
# npm run build:pet -- -DevRoot "D:\some\dev-root"
#
# 平时不用跑：build:win / dev:win 都不再重建它（一次 --clean 要两三分钟）。
# 只有改过 packs/plugins/laji-pet/src 才需要重跑，然后重启宠物进程。

[CmdletBinding()]
param(
    [string]$DevRoot = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir

if ($DevRoot -eq "") {
    $DevRoot = Join-Path $env:LOCALAPPDATA "laji-dev"
}

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

. (Join-Path $scriptDir "lib\build-pet-variant.ps1")

Step "build laji-pet variant (packs/plugins/laji-pet -> $DevRoot\laji-pet)"
try {
    Build-PetVariant -RepoRootPath $repoRoot -DevRootPath $DevRoot
}
catch {
    Write-Host "BUILD-PET FAIL: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

Step "done"
