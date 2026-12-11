# Rebuild Windows daemon sidecars (WSL cross-compile), build vscode-extension into
# vendor + embedded Laji Code, stage IDE bundle for dev Agent, start laji-agent dev.
# One entry: npm run build:win
# Prerequisite (once): npm run vscode:dist → vendor/VSCode-win32-x64
# Usage: npm run build:win
#        npm run build:win -- -SkipInstall   (faster re-sync when node_modules exists)
#        npm run build:win -- -Registry <url> (override the npm registry)
#        npm run build:win -- -NoAutoRestart (main-process edits rebuild only; app keeps running)
#        npm run build:win -- -WithPet       (also rebuild laji-pet frozen exe into <DevRoot>\dsh-pet;
#                                             ~2-3 min extra, stops a running pet first)
# laji-pet 冻结包不在这里构建：单独跑 `npm run build:pet`（scripts/build-pet.ps1）。

[CmdletBinding()]
param(
    [switch]$SkipInstall,
    # Forwarded to dev-windows.ps1: dev.mjs rebuilds dist/main but does not restart Electron, so a
    # run in flight is not killed by the app's own restart.
    [switch]$NoAutoRestart,
    # Also build the laji-pet frozen pack (delegates to scripts/build-pet.ps1) before starting dev.
    [switch]$WithPet,
    [string]$Registry
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktopDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent (Split-Path -Parent $desktopDir)
function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "BUILD-WIN FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if ($LASTEXITCODE -ne 0) { Fail "$what exited $LASTEXITCODE" }
}

. (Join-Path $repoRoot "scripts\lib\stop-agent-daemon.ps1")
. (Join-Path $repoRoot "scripts\lib\dev-sidecar-sync.ps1")
. (Join-Path $repoRoot "scripts\lib\ensure-dev-cross-sidecars.ps1")

$null = Invoke-EnsureDevCrossSidecars `
    -RepoRoot $repoRoot `
    -Step ${function:Step} `
    -Fail ${function:Fail} `
    -InvokeChecked ${function:Invoke-Checked} `
    -StopDaemonWhenStaleCopy

Step "ensure dev API keys (local-api-keys.json)"
$keysExample = Join-Path $desktopDir "dev\local-api-keys.example.json"
$keysFile = Join-Path $desktopDir "dev\local-api-keys.json"
if (-not (Test-Path $keysExample)) {
    Fail "missing $keysExample"
}
if (-not (Test-Path $keysFile)) {
    Copy-Item -Path $keysExample -Destination $keysFile -Force
    Write-Host "  created $keysFile from example (edit keys there once; file is gitignored)" -ForegroundColor DarkYellow
}
else {
    Write-Host "  using existing $keysFile" -ForegroundColor DarkGray
}

$stepLabel = "start desktop dev (laji-agent -SkipCross"
if ($SkipInstall) { $stepLabel += " -SkipInstall" }
if ($NoAutoRestart) { $stepLabel += " -NoAutoRestart" }
Step "$stepLabel)"

# -WithPet：先重建 laji-pet 冻结包再启动 dev（构建脚本会自己停运行中的桌宠）。
# 放在启动 dev 之前：失败就早停，不浪费时间拉起 app。
if ($WithPet) {
    Step "build laji-pet frozen pack (-WithPet)"
    $buildPet = Join-Path $repoRoot "scripts\build-pet.ps1"
    # 同进程 & 调用：失败时脚本内 exit 1 直接终止本宿主；成功时不产生
    # $LASTEXITCODE（StrictMode 下读它就是"检索不到变量"），所以只看 $?。
    & $buildPet
    if (-not $?) { Fail "build-pet.ps1 failed" }
}

$dev = Join-Path $repoRoot "scripts\dev-windows.ps1"
$devParams = @{ SkipCross = $true; SkipInstall = $SkipInstall; NoAutoRestart = $NoAutoRestart }
if ($PSBoundParameters.ContainsKey("Registry")) { $devParams.Registry = $Registry }
& $dev @devParams
if ($LASTEXITCODE -ne 0) { Fail "dev-windows.ps1 exited $LASTEXITCODE" }
