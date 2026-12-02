# Stage @azure/msal-node-runtime native binaries where microsoft-authentication
# webpack CopyWebpackPlugin expects them (Windows production gulp only).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/vscode/ensure-msal-native.ps1

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$extDir = Join-Path $repoRoot "vendor\vscode\extensions\microsoft-authentication"
$distDir = Join-Path $extDir "dist"
$runtimeDir = Join-Path $extDir "node_modules\@azure\msal-node-runtime\dist\x64"

if (-not (Test-Path $runtimeDir)) {
    Write-Host "ensure-msal-native: skip (msal-node-runtime not installed)" -ForegroundColor DarkGray
    exit 0
}

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
foreach ($name in @("msal-node-runtime.node", "msalruntime.dll")) {
    $src = Join-Path $runtimeDir $name
    if (-not (Test-Path $src)) {
        Write-Host "ensure-msal-native FAIL: missing $src" -ForegroundColor Red
        exit 1
    }
    Copy-Item -Path $src -Destination (Join-Path $distDir $name) -Force
}

Write-Host "ensure-msal-native: staged msal binaries in extensions/microsoft-authentication/dist" -ForegroundColor DarkGray
