# Launch Laji-branded Code OSS on Windows (no WSL).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\dev-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\dev-windows.ps1 -Setup -Build

[CmdletBinding()]
param(
    [switch]$Setup,
    [switch]$Build,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$CodeArgs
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

Initialize-DevPath

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$codeBat = Join-Path $vscodeDir "scripts\code.bat"

function Fail($msg) {
    Write-Host "VSCODE-DEV FAIL: $msg" -ForegroundColor Red
    exit 1
}

# StrictMode treats unset $LASTEXITCODE as an error; use $? after native calls.
function Invoke-Checked([scriptblock]$Command) {
    & $Command
    if ($? -eq $false) {
        exit 1
    }
}

# product.json nameShort may be "Laji Code" while .build/electron still has Cortex.exe (rebrand drift).
function Ensure-ElectronExeAlias {
    param(
        [string]$VscodeDir,
        [object]$ProductJson
    )
    $electronDir = Join-Path $VscodeDir ".build\electron"
    if (-not (Test-Path $electronDir)) { return }
    $expectedName = "$($ProductJson.nameShort).exe"
    $expected = Join-Path $electronDir $expectedName
    if (Test-Path $expected) { return }
    $fallbacks = @("Cortex.exe", "Code - OSS.exe", "Code.exe")
    foreach ($fb in $fallbacks) {
        $src = Join-Path $electronDir $fb
        if (-not (Test-Path $src)) { continue }
        Write-Host "Linking $expectedName -> $fb (electron binary name drift)" -ForegroundColor Yellow
        New-Item -ItemType HardLink -Path $expected -Target $src -Force | Out-Null
        return
    }
}

if ($Setup) {
    Invoke-Checked { & (Join-Path $scriptDir "setup-fork-windows.ps1") }
} else {
    Invoke-Checked { & (Join-Path $scriptDir "ensure-builtin-extension.ps1") }
}

if ($Build -or -not (Test-Path (Join-Path $vscodeDir "out\main.js"))) {
    Invoke-Checked { & (Join-Path $scriptDir "build-windows.ps1") }
}

if (-not (Test-Path $codeBat)) {
    Fail "missing $codeBat; run setup-fork-windows.ps1"
}

$productJson = Get-Content (Join-Path $vscodeDir "product.json") -Raw | ConvertFrom-Json
$electronDir = Join-Path $vscodeDir ".build\electron"
$electronExe = Join-Path $electronDir "$($productJson.nameShort).exe"
$linuxBin = Join-Path $electronDir $productJson.applicationName
if ((Test-Path $linuxBin) -and -not (Test-Path $electronExe)) {
    Write-Host "WSL/Linux Electron detected; downloading Windows Electron..." -ForegroundColor Yellow
    Push-Location $vscodeDir
    try {
        Remove-Item $electronDir -Recurse -Force -ErrorAction SilentlyContinue
        Invoke-Checked { npm run electron }
        if ($? -eq $false) { Fail "npm run electron failed (need Windows 10 SDK, not full VS IDE)" }
    } finally {
        Pop-Location
    }
}

# .node modules required eagerly at startup: when one is missing the main process logs
# an uncaught "Cannot find module './build/Release/<x>'" and the feature silently degrades.
$nativeChecks = @(
    "@vscode\policy-watcher\build\Release\vscode-policy-watcher.node",
    "native-is-elevated\build\Release\iselevated.node",
    "@vscode\windows-ca-certs\build\Release\crypt32.node"
)
$missingNative = @($nativeChecks | Where-Object { -not (Test-Path (Join-Path $vscodeDir "node_modules\$_")) })
if ($missingNative.Count -gt 0) {
    Write-Host ""
    Write-Host "WARNING: native modules missing:" -ForegroundColor Yellow
    foreach ($rel in $missingNative) { Write-Host "  - $rel" -ForegroundColor Yellow }
    Write-Host "  Compile works with Node only; RUN needs C++ Build Tools (not the full Visual Studio IDE)." -ForegroundColor Yellow
    Write-Host "  Option A: npm run vscode:vc  then  npm run vscode:native" -ForegroundColor DarkGray
    Write-Host "  Option B: WSL  bash scripts/vscode/dev.sh  (GUI on Windows via WSLg, no MSVC)" -ForegroundColor DarkGray
    Write-Host ""
}

if (-not (Test-Path "C:\Program Files (x86)\Windows Kits\10\bin")) {
    Write-Host "WARNING: Windows 10 SDK not found; Electron download may fail." -ForegroundColor Yellow
    Write-Host "  choco install windows-sdk-10.1 -y   (SDK only, not Visual Studio)" -ForegroundColor DarkGray
}

$daemonExe = Join-Path $repoRoot "target\x86_64-pc-windows-gnullvm\release\laji.exe"
Write-Host ""
Write-Host "Agent chat: Ctrl+Shift+L (Laji Workspace, right sidebar) or Ctrl+Alt+N" -ForegroundColor DarkGray
Write-Host "  (Welcome-page Copilot is NOT Laji; use the Nerve sidebar after rebuild.)" -ForegroundColor DarkGray
if (-not (Test-Path $daemonExe)) {
    Write-Host "WARNING: laji.exe missing. Build in WSL:" -ForegroundColor Yellow
    Write-Host "  wsl -e bash -lc 'cd /mnt/d/workspace/waf/Nerve-agent && bash scripts/cross-check-windows.sh --build --agentd-only'" -ForegroundColor DarkGray
} else {
    Write-Host "Daemon binary: $daemonExe" -ForegroundColor DarkGray
    Write-Host "Open this repo as a folder so the extension can auto-find the daemon." -ForegroundColor DarkGray
}
Write-Host "Logs: Output panel -> Laji" -ForegroundColor DarkGray
Write-Host ""
if (Test-Path $daemonExe) {
    $env:LAJI_DAEMON_PATH = $daemonExe
    $env:LAJI_SIDECAR_BIN = Split-Path -Parent $daemonExe
}
$devRoot = Join-Path $env:LOCALAPPDATA "laji-dev"
if (Test-Path $devRoot) {
    $env:LAJI_DEV_REPO = $repoRoot
}
# Same engine data as packaged Agent / Desktop (avoid dual endpoint / dual laji).
$sharedData = Join-Path $env:LOCALAPPDATA "laji"
$env:LAJI_DATA_DIR = $sharedData
$env:LAJI_CONFIG_DIR = $sharedData

Ensure-ElectronExeAlias -VscodeDir $vscodeDir -ProductJson $productJson

$electronExe = Join-Path $electronDir "$($productJson.nameShort).exe"
if (-not (Test-Path $electronExe)) {
    Fail "electron binary missing at $electronExe (run scripts\vscode\build-windows.ps1 -Build or npm run electron in vendor/vscode)"
}

if ($env:VSCODE_SKIP_PRELAUNCH -ne "1") {
    Push-Location $vscodeDir
    try {
        Invoke-Checked { node build/lib/preLaunch.js }
    } finally {
        Pop-Location
    }
}

$env:NODE_ENV = "development"
$env:VSCODE_DEV = "1"
$env:VSCODE_CLI = "1"
$env:ELECTRON_ENABLE_LOGGING = "1"
$env:ELECTRON_ENABLE_STACK_DUMPING = "1"

$launchArgs = @(".", "--disable-extension=vscode.vscode-api-tests")
if ($CodeArgs -and $CodeArgs.Count -gt 0) {
    $launchArgs += $CodeArgs
}

Write-Host "==> starting Laji workbench (Code OSS dev)" -ForegroundColor Cyan
Push-Location $vscodeDir
try {
    Invoke-Checked { & $electronExe @launchArgs }
    exit 0
} finally {
    Pop-Location
}
