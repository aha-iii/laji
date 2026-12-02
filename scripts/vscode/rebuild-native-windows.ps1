# Rebuild Code OSS native Node modules (Windows + VS Build Tools C++).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\rebuild-native-windows.ps1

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

# MSBuild (net472) exposes ProcessStartInfo.EnvironmentVariables as a case-insensitive
# dictionary. If the environment carries both "http_proxy" and "HTTP_PROXY" (same for
# https_proxy), every CL.exe spawn dies with:
#   error MSB6001: invalid command line switch for "CL.exe".
#   System.ArgumentException: An item with the same key has already been added.
# Windows env APIs are case-insensitive, so a single case variant cannot be dropped:
# collapse each duplicate group to one upper-case name, keeping the value.
function Remove-DuplicateCaseEnvVars {
    $vars = [System.Environment]::GetEnvironmentVariables()
    $groups = @{}
    foreach ($name in @($vars.Keys)) {
        $lower = $name.ToLowerInvariant()
        if (-not $groups.ContainsKey($lower)) { $groups[$lower] = New-Object System.Collections.ArrayList }
        [void]$groups[$lower].Add($name)
    }
    foreach ($lower in @($groups.Keys)) {
        $names = @($groups[$lower])
        if ($names.Count -lt 2) { continue }
        $value = [string]$vars[$names[0]]
        $canonical = $names[0].ToUpperInvariant()
        foreach ($name in $names) { [System.Environment]::SetEnvironmentVariable($name, $null) }
        [System.Environment]::SetEnvironmentVariable($canonical, $value)
        Write-Host "  collapsed duplicate env var: $lower -> $canonical" -ForegroundColor DarkGray
    }
}

Remove-DuplicateCaseEnvVars

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$msbuildArgs = "/p:SpectreMitigation=false"
$msbuild = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\MSBuild.exe"
$nodeGyp = Join-Path $repoRoot "node_modules\node-gyp\bin\node-gyp.js"
if (-not (Test-Path $nodeGyp)) {
    $nodeGyp = Join-Path $vscodeDir "node_modules\node-gyp\bin\node-gyp.js"
}

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
    $vcPath = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if (-not $vcPath) {
        Write-Host "VC++ toolset missing. Run: npm run vscode:vc:win" -ForegroundColor Red
        exit 1
    }
}

$nvmExe = @((Join-Path $env:NVM_HOME "nvm.exe"), "D:\soft\nvm\nvm.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($nvmExe) { & $nvmExe use 20.18.0 | Out-Null }

$py = "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe"
if (Test-Path $py) {
    $env:PYTHON = $py
    $env:npm_config_python = $py
}

$npmrc = Join-Path $vscodeDir ".npmrc"
if (Test-Path $npmrc) {
    $text = Get-Content $npmrc -Raw
    if ($text -notmatch 'msbuild_args') {
        Add-Content -Path $npmrc -Value "msbuild_args=`"$msbuildArgs`"" -Encoding ASCII
    }
}

# node-gyp headers for Electron (from .npmrc target=32.2.6)
$env:npm_execpath = "npm.cmd"
Push-Location $vscodeDir
try {
    & node build/npm/preinstall.js
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

$nativePackages = @(
    "@vscode\policy-watcher",
    "@vscode\deviceid",
    "@vscode\spdlog",
    "@vscode\windows-process-tree",
    "@vscode\windows-registry",
    "@vscode\windows-mutex",
    "@vscode\windows-ca-certs",
    "@vscode\sqlite3",
    "native-keymap",
    "native-watchdog",
    "node-pty",
    "native-is-elevated",
    "windows-foreground-love",
    "kerberos"
)

Write-Host "==> rebuilding native .node modules (SpectreMitigation=false)" -ForegroundColor Cyan
foreach ($rel in $nativePackages) {
    $dir = Join-Path $vscodeDir "node_modules\$rel"
    if (-not (Test-Path $dir)) { continue }
    Write-Host "  $rel"
    Push-Location $dir
    try {
        Remove-Item build -Recurse -Force -ErrorAction SilentlyContinue
        & node $nodeGyp configure 2>$null
        if (-not (Test-Path "build\binding.sln")) { continue }
        & $msbuild build\binding.sln /p:Configuration=Release /p:Platform=x64 /p:SpectreMitigation=false /v:q /nologo
        if ($LASTEXITCODE -ne 0) {
            Write-Host "    FAIL (exit $LASTEXITCODE)" -ForegroundColor Red
            exit $LASTEXITCODE
        }
    } finally {
        Pop-Location
    }
}

Write-Host "==> postinstall scripts (ripgrep, etc.)" -ForegroundColor Cyan
Push-Location $vscodeDir
try {
    & node build/npm/postinstall.js
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "Native modules rebuilt." -ForegroundColor Green
