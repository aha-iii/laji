# Reset bloated agent engine data (state/index/audit).
# Default root: %LOCALAPPDATA%\laji (shared by packaged + laji-dev Desktop).
# Also clears private-engine runtimes under %TEMP%\laji-engine-* (Harness Phase A).
# Keeps config.toml and managed model profiles. Use when daemon/UI feel frozen.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\reset-dev-agent-data.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\reset-dev-agent-data.ps1 -KeepAudit

[CmdletBinding()]
param(
    [switch]$KeepAudit
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$devMirror = Join-Path $env:LOCALAPPDATA "laji-dev"
$dataRoot = if ($env:LAJI_DATA_DIR) { $env:LAJI_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "laji" }
$devBin = Join-Path $devMirror "apps\laji-agent\resources\bin"
$crossDir = Join-Path $repoRoot "target\x86_64-pc-windows-gnullvm\release"

if (-not (Test-Path $dataRoot)) {
    Write-Host "nothing to reset: $dataRoot does not exist" -ForegroundColor Yellow
    exit 0
}

. (Join-Path $scriptDir "lib\stop-agent-daemon.ps1")

Write-Host "==> stop laji serve" -ForegroundColor Cyan
Stop-DevAgentDaemon -DevBin $devBin -CrossDir $crossDir

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $dataRoot ".reset-backup\$stamp"
New-Item -ItemType Directory -Force -Path $backup | Out-Null

$toMove = @(
    "state.db", "state.db-wal", "state.db-shm",
    "index.db", "index.db-wal", "index.db-shm",
    "daemon.pid"
)
if (-not $KeepAudit) {
    $toMove += "audit.jsonl"
}

Write-Host "==> move heavy files from $dataRoot to $backup" -ForegroundColor Cyan
foreach ($name in $toMove) {
    $src = Join-Path $dataRoot $name
    if (Test-Path $src) {
        $sizeMb = [math]::Round((Get-Item $src).Length / 1MB, 1)
        Move-Item -Path $src -Destination (Join-Path $backup $name) -Force
        Write-Host "  moved $name (${sizeMb} MB)" -ForegroundColor DarkGray
    }
}

$runDir = Join-Path $dataRoot "run"
if (Test-Path $runDir) {
    Remove-Item -Path (Join-Path $runDir "daemon.endpoint") -Force -ErrorAction SilentlyContinue
    Remove-Item -Path (Join-Path $runDir "daemon.sock") -Force -ErrorAction SilentlyContinue
}

# Legacy: clear old laji-dev endpoint if present (pre-shared-data layouts).
$legacyRun = Join-Path $devMirror "run"
if (Test-Path $legacyRun) {
    Remove-Item -Path (Join-Path $legacyRun "daemon.endpoint") -Force -ErrorAction SilentlyContinue
}

# Private-engine runtimes (Harness Phase A): %TEMP%\laji-engine-<pid>\
$tempRoot = [System.IO.Path]::GetTempPath().TrimEnd('\')
Get-ChildItem -Path $tempRoot -Directory -Filter "laji-engine-*" -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "  remove private runtime $($_.FullName)" -ForegroundColor DarkGray
    Remove-Item -Path $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. Kept: config.toml, secrets, user settings under $dataRoot" -ForegroundColor Green
Write-Host "Backup: $backup" -ForegroundColor DarkGray
Write-Host "Also cleared: %TEMP%\laji-engine-* (private engine endpoints)" -ForegroundColor DarkGray
Write-Host "Next: npm run build:win  (or npm run dev -w laji-agent via dev-windows.ps1)" -ForegroundColor Cyan
