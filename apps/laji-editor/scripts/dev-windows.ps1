# Workbench-only preview (not the shipping desktop app). Shipping shell is apps/laji-agent.
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipCross
)

if ($SkipInstall -or $SkipCross) {
    Write-Host "laji-editor dev-windows ignores -SkipInstall/-SkipCross; use repo dev:win for full desktop." -ForegroundColor DarkYellow
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$appRoot = Split-Path -Parent $scriptDir
Write-Host "Workbench preview only — run from repo: npm run dev:workbench -w laji-editor" -ForegroundColor Cyan
Push-Location $appRoot
try {
    npm run dev
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
