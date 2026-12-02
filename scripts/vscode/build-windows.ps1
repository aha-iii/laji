# Windows-native Code OSS compile (no WSL).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\build-windows.ps1

[CmdletBinding()]
param()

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

function Fail($msg) {
    Write-Host "VSCODE-BUILD FAIL: $msg" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path $vscodeDir)) {
    Fail "vendor/vscode missing; run scripts\vscode\setup-fork-windows.ps1 first"
}

$nvmExe = @(
    (Join-Path $env:NVM_HOME "nvm.exe"),
    "D:\soft\nvm\nvm.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($nvmExe) {
    $want = "20"
    $nvmrcPath = Join-Path $vscodeDir ".nvmrc"
    if (Test-Path $nvmrcPath) { $want = (Get-Content $nvmrcPath -Raw).Trim() }
    & $nvmExe use $want | Out-Null
    $nodeHome = if ($env:NVM_SYMLINK) { $env:NVM_SYMLINK } else { "D:\soft\nvm4w\nodejs" }
    if (Test-Path $nodeHome) {
        $env:Path = "$nodeHome;" + ($env:Path -split ';' | Where-Object { $_ -and $_ -notmatch 'nodejs' } | Select-Object -Unique) -join ';'
    }
}

if (-not (Test-Path (Join-Path $vscodeDir "node_modules\gulp\bin\gulp.js"))) {
    Write-Host "==> installing npm deps (no native rebuild)" -ForegroundColor Cyan
    & (Join-Path $scriptDir "install-deps-windows.ps1")
    if ($LASTEXITCODE -ne 0) { Fail "install-deps-windows.ps1 failed" }
}

if (-not $env:NODE_OPTIONS -or $env:NODE_OPTIONS -notmatch 'max-old-space-size') {
    $env:NODE_OPTIONS = "$($env:NODE_OPTIONS) --max-old-space-size=8192".Trim()
}

Write-Host ""
Write-Host "==> compiling Code OSS in $vscodeDir" -ForegroundColor Cyan
Write-Host "    node $(node -v)" -ForegroundColor DarkGray
Write-Host "    NODE_OPTIONS=$($env:NODE_OPTIONS)" -ForegroundColor DarkGray

Push-Location $vscodeDir
try {
    & npm run compile
    if ($LASTEXITCODE -ne 0) { Fail "npm run compile failed (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}

if (-not (Test-Path (Join-Path $vscodeDir "out\main.js"))) {
    Fail "compile finished but out\main.js missing"
}

Write-Host ""
Write-Host "==> downloading Electron shell" -ForegroundColor Cyan
Push-Location $vscodeDir
try {
    & npm run electron
    if ($LASTEXITCODE -ne 0) { Fail "npm run electron failed (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "Compile complete." -ForegroundColor Green
Write-Host "  Launch: npm run vscode:dev"
Write-Host "  If startup fails on .node bindings: npm run vscode:vc (Admin) then npm run vscode:native"
