# Pack Laji Agent with embedded minified Laji Code (one installer).
#
# Steps:
#   1. Build Laji Code (gulp minify → vendor/VSCode-win32-x64)
#   2. Agent NSIS/MSI with resources/laji-code (electron-builder.combined.yml)
#
# Agent → Code launches embedded copy; Code → Agent still uses laji-agent://.
#
# Usage (from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts/pack/pack-combined-windows.ps1
#     -SkipCross -SkipGulpMin -SkipAgentInstall
#
# npm: npm run pack:combined

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipExtensionBuild,
    [switch]$SkipGulpMin,
    [switch]$ResumeGulpMin,
    [switch]$SkipCodeBuild,
    [switch]$SkipAgentInstall,
    [switch]$SkipInternalTest,
    [string[]]$Targets = @("nsis", "msi"),
    [string]$BuildRoot = "",
    [string]$UpdateUrl = "",
    [string]$Registry = "https://registry.npmjs.org/"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "pack-combined FAIL: $msg" -ForegroundColor Red
    exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
. (Join-Path $scriptDir "..\lib\invoke-windows-powershell.ps1")
. (Join-Path $scriptDir "..\lib\pack-cache-env.ps1")
Initialize-PackCacheEnv

$packCode = Join-Path $scriptDir "pack-code-windows.ps1"
$buildAgent = Join-Path $repoRoot "apps\laji-agent\scripts\build-windows.ps1"
$packRoot = Join-Path $repoRoot "vendor\VSCode-win32-x64"
$outBuildMain = Join-Path $repoRoot "vendor\vscode\out-build\main.js"

Write-Host ""
Write-Host "==> pack-combined-windows: Agent + embedded Laji Code" -ForegroundColor Cyan
Write-Host "    output: apps/laji-agent/release/win/Laji Agent Setup <version>.exe" -ForegroundColor DarkGray

if (-not $SkipCodeBuild) {
    $productJsonEarly = Join-Path $packRoot "resources\app\product.json"
    if (-not (Test-Path $productJsonEarly)) {
        if (Restore-VscodeWin32Pack -DestDir $packRoot) {
            Write-Host "reused cached VSCode-win32-x64 (skip gulp)" -ForegroundColor Green
            $SkipGulpMin = $true
        }
    }
    if (-not $SkipGulpMin -and -not $ResumeGulpMin -and (Test-Path $outBuildMain)) {
        Write-Host "out-build present → ResumeGulpMin (no full recompile)" -ForegroundColor DarkGray
        $ResumeGulpMin = $true
    }
    Step "1/2 build Laji Code (folder only; no separate Inno required for embed)"
    $codeArgs = @("-ExecutionPolicy", "Bypass", "-File", $packCode, "-SkipSetup")
    if ($SkipCross) { $codeArgs += "-SkipCross" }
    if ($SkipExtensionBuild) { $codeArgs += "-SkipExtensionBuild" }
    if ($SkipGulpMin) { $codeArgs += "-SkipGulpMin" }
    if ($ResumeGulpMin) { $codeArgs += "-ResumeGulpMin" }
    if ($SkipInternalTest) { $codeArgs += "-SkipInternalTest" }
    $codeRc = Invoke-WindowsPowerShell -ArgumentList $codeArgs
    if ($codeRc -ne 0) { Fail "pack-code exited $codeRc" }
    Save-VscodeWin32Pack -SourceDir $packRoot | Out-Null
}
else {
    Write-Host "skipping Code build (-SkipCodeBuild)" -ForegroundColor DarkGray
    if (-not (Test-Path (Join-Path $packRoot "resources\app\product.json"))) {
        Restore-VscodeWin32Pack -DestDir $packRoot | Out-Null
    }
}

$productJson = Join-Path $packRoot "resources\app\product.json"
if (-not (Test-Path $productJson)) {
    Fail "missing $productJson — run pack:code first or drop -SkipCodeBuild"
}

Step "2/2 build Laji Agent with -IncludeVscodeMin"
# Call build-windows in-process so -Targets nsis msi is not mis-bound to -BuildRoot via nested powershell -File.
$agentParams = @{
    IncludeVscodeMin = $true
    Targets          = $Targets
}
if ($SkipCross) { $agentParams.SkipCross = $true }
if ($SkipAgentInstall) { $agentParams.SkipInstall = $true }
if ($SkipInternalTest) { $agentParams.SkipInternalTest = $true }
if ($BuildRoot -ne "") { $agentParams.BuildRoot = $BuildRoot }
if ($UpdateUrl -ne "") { $agentParams.UpdateUrl = $UpdateUrl }
if ($Registry -ne "") { $agentParams.Registry = $Registry }

& $buildAgent @agentParams
$agentRc = $LASTEXITCODE
if ($null -eq $agentRc) { $agentRc = 0 }
if ($agentRc -ne 0) { Fail "build-windows exited $agentRc" }

Write-Host ""
Write-Host "pack-combined: ok" -ForegroundColor Green
exit 0
