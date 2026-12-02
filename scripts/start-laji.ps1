# One-shot Laji workbench launcher (Windows): sidecars + shared engine + Laji Code.
#
# Engine bootstrap matches build-win.ps1 (WSL cross-compile when stale, then
# `laji daemon start` under %LOCALAPPDATA%\laji). Code extension probes only;
# no need to open Laji Agent first.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\start-laji.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\start-laji.ps1 -Setup -Build
#   powershell -ExecutionPolicy Bypass -File scripts\start-laji.ps1 -Quick
#   powershell -ExecutionPolicy Bypass -File scripts\start-laji.ps1 -Folder D:\workspace\waf
#   powershell -ExecutionPolicy Bypass -File scripts\start-laji.ps1 -SkipEngine

[CmdletBinding()]
param(
    [switch]$Setup,
    [switch]$Build,
    [switch]$Quick,
    [switch]$SkipEngine,
    [string]$Folder = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Initialize-DevPath {
    $prepend = @(
        "$env:SystemRoot\System32",
        "$env:SystemRoot",
        "D:\soft\Git\cmd",
        "D:\soft\nvm4w\nodejs",
        "D:\soft\nvm",
        $env:NVM_SYMLINK,
        $env:NVM_HOME
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
    $env:Path = ($prepend + ($env:Path -split ';' | Where-Object { $_ })) -join ';'
}

function Fail($msg) {
    Write-Host "start-laji FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if ($LASTEXITCODE -ne 0) { Fail "$what exited $LASTEXITCODE" }
}

Initialize-DevPath

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$vscodeScripts = Join-Path $scriptDir "vscode"
$extJs = Join-Path $repoRoot "apps\vscode-extension\dist\extension.js"
$mainJs = Join-Path $vscodeDir "out\main.js"
$monorepoRoot = Split-Path $repoRoot -Parent

if ($Folder -eq "") {
    if (Test-Path $monorepoRoot) { $Folder = $monorepoRoot }
    else { $Folder = $repoRoot }
}

if ($Setup -or -not (Test-Path $vscodeDir)) {
    Step "vscode setup (clone/patch/link extension)"
    & (Join-Path $vscodeScripts "setup-fork-windows.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($Build -or -not (Test-Path $mainJs)) {
    Step "vscode compile (first run or -Build; may take several minutes)"
    & (Join-Path $vscodeScripts "build-windows.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not $Quick) {
    Step "building Laji extension (webview + host)"
    Push-Location $repoRoot
    try {
        & npm run build -w apps/vscode-extension
        if ($LASTEXITCODE -ne 0) { Fail "extension build failed" }
    } finally {
        Pop-Location
    }
}
elseif (-not (Test-Path $extJs)) {
    Fail "missing $extJs; run without -Quick once"
}

$devArgs = @()
if ($Folder -and (Test-Path $Folder)) {
    $devArgs += $Folder
}

Step "ensuring built-in extension + Laji product overrides"
& (Join-Path $vscodeScripts "ensure-builtin-extension.ps1")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not $SkipEngine) {
    . (Join-Path $scriptDir "lib\stop-agent-daemon.ps1")
    . (Join-Path $scriptDir "lib\dev-sidecar-sync.ps1")
    . (Join-Path $scriptDir "lib\ensure-dev-cross-sidecars.ps1")
    . (Join-Path $scriptDir "lib\ensure-shared-daemon.ps1")

    $crossDir = Invoke-EnsureDevCrossSidecars `
        -RepoRoot $repoRoot `
        -Step ${function:Step} `
        -Fail ${function:Fail} `
        -InvokeChecked ${function:Invoke-Checked}
    $lajiExe = Join-Path $crossDir "laji.exe"
    Invoke-EnsureSharedDaemonRunning `
        -LajiExe $lajiExe `
        -Step ${function:Step} `
        -Fail ${function:Fail}
}
else {
    Write-Host "  -SkipEngine: not cross-building or starting daemon" -ForegroundColor DarkYellow
}

$env:LAJI_DEV_REPO = $repoRoot

Step "starting Laji Code (folder: $Folder)"
& (Join-Path $vscodeScripts "dev-windows.ps1") @devArgs
exit $LASTEXITCODE
