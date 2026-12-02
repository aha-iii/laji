# Pack Laji Agent only (NSIS + MSI). Does NOT embed Laji Code.
#
# After install, Agent → Code uses installed Laji Code (Inno) or
# %LOCALAPPDATA%\Laji\laji-vscode. Code → Agent uses laji-agent:// (requires Agent).
#
# Usage (from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts/pack/pack-agent-windows.ps1
#     -SkipCross -SkipInstall
#     -Targets nsis
#
# npm: npm run pack:agent

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipInstall,
    [string[]]$Targets = @("nsis", "msi"),
    [string]$BuildRoot = "",
    [string]$UpdateUrl = "",
    [string]$Registry = "https://registry.npmjs.org/"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
. (Join-Path $scriptDir "..\lib\invoke-windows-powershell.ps1")
. (Join-Path $scriptDir "..\lib\pack-cache-env.ps1")
Initialize-PackCacheEnv
$buildScript = Join-Path $repoRoot "apps\laji-agent\scripts\build-windows.ps1"

if (-not (Test-Path $buildScript)) {
    Write-Host "pack-agent FAIL: missing $buildScript" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "==> pack-agent-windows: Agent-only (no embedded Code)" -ForegroundColor Cyan
Write-Host "    output: apps/laji-agent/release/win/" -ForegroundColor DarkGray

$agentParams = @{ Targets = $Targets }
if ($SkipCross) { $agentParams.SkipCross = $true }
if ($SkipInstall) { $agentParams.SkipInstall = $true }
if ($BuildRoot -ne "") { $agentParams.BuildRoot = $BuildRoot }
if ($UpdateUrl -ne "") { $agentParams.UpdateUrl = $UpdateUrl }
if ($Registry -ne "") { $agentParams.Registry = $Registry }

& $buildScript @agentParams
$rc = $LASTEXITCODE
if ($null -eq $rc) { $rc = 0 }
exit $rc
