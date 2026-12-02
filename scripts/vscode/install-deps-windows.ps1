# Install Code OSS workspace npm deps on Windows without native rebuilds.
# Equivalent to build/npm/postinstall.js but uses --ignore-scripts when VC++ is unavailable.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\install-deps-windows.ps1

[CmdletBinding()]
param(
    [switch]$AllowNativeBuild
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

if ($AllowNativeBuild -and ($env:npm_config_msbuild_args -notmatch 'SpectreMitigation')) {
    $env:npm_config_msbuild_args = "/p:SpectreMitigation=false"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$dirsJs = Join-Path $vscodeDir "build\npm\dirs.js"

function Fail($msg) {
    Write-Host "VSCODE-DEPS FAIL: $msg" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path $dirsJs)) { Fail "missing $dirsJs" }

$nvmExe = @(
    (Join-Path $env:NVM_HOME "nvm.exe"),
    "D:\soft\nvm\nvm.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($nvmExe) {
    $want = "20"
    $nvmrcPath = Join-Path $vscodeDir ".nvmrc"
    if (Test-Path $nvmrcPath) { $want = (Get-Content $nvmrcPath -Raw).Trim() }
    & $nvmExe use $want | Out-Null
}

$py = "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe"
if (Test-Path $py) {
    $env:PYTHON = $py
    $env:npm_config_python = $py
}

$dirs = node -e "process.stdout.write(require('$($dirsJs.Replace('\','/'))').dirs.join('\n'))"
if ($LASTEXITCODE -ne 0) { Fail "failed to read dirs.js" }

$ignoreFlag = if ($AllowNativeBuild) { @() } else { @("--ignore-scripts") }

foreach ($rel in ($dirs -split "`n")) {
    $dir = if ($rel) { Join-Path $vscodeDir $rel } else { $vscodeDir }
    $lock = Join-Path $dir "package-lock.json"
    $pkg = Join-Path $dir "package.json"
    if (-not (Test-Path $lock) -or -not (Test-Path $pkg)) { continue }

    $label = if ($rel) { $rel } else { "." }
    if (-not $rel -and (Test-Path (Join-Path $dir "node_modules"))) {
        Write-Host "skip root npm ci (node_modules already present)" -ForegroundColor DarkGray
        continue
    }

    Write-Host ""
    Write-Host "==> npm ci in $label" -ForegroundColor Cyan
    Push-Location $dir
    try {
        if ($AllowNativeBuild) {
            & npm ci
        } else {
            & npm ci --ignore-scripts
        }
        if ($LASTEXITCODE -ne 0) { Fail "npm ci failed in $label (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}

Write-Host ""
Write-Host "Workspace npm deps installed." -ForegroundColor Green
