# Deprecated: dual Electron apps. Laji ships as one desktop app; use dev-windows.ps1.
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipCross,
    [string]$DevRoot = "",
    [string]$Registry = "https://registry.npmmirror.com"
)

Write-Host "dev-windows-dual.ps1 is deprecated; starting single-app dev (scripts\dev-windows.ps1)" -ForegroundColor Yellow
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$single = Join-Path $scriptDir "dev-windows.ps1"
& $single @PSBoundParameters
exit $LASTEXITCODE
