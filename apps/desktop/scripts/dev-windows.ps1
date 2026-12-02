# Legacy apps/desktop — delegates to laji-agent single-app dev.
# Prefer: npm run dev:win from Nerve-agent repo root.
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipCross,
    [string]$DevRoot = "",
    [string]$Registry = "https://registry.npmmirror.com"
)

Write-Host "note: apps/desktop is deprecated; starting laji-agent instead." -ForegroundColor Yellow

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))
$dev = Join-Path $repoRoot "scripts\dev-windows.ps1"
if (-not (Test-Path $dev)) {
    Write-Host "DEV-WINDOWS FAIL: missing $dev" -ForegroundColor Red
    exit 1
}
& $dev @PSBoundParameters
exit $LASTEXITCODE
