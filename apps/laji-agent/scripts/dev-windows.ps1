# Delegates to the repo-wide single-app dev script (laji-agent shell).
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipCross,
    [string]$DevRoot = "",
    [string]$Registry = "https://registry.npmmirror.com"
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))
$dev = Join-Path $repoRoot "scripts\dev-windows.ps1"
if (-not (Test-Path $dev)) {
    Write-Host "DEV-WINDOWS FAIL: missing $dev" -ForegroundColor Red
    exit 1
}
& $dev @PSBoundParameters
exit $LASTEXITCODE
