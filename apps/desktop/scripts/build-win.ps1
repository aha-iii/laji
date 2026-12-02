# Rebuild Windows daemon sidecars (WSL cross-compile) and start desktop dev.
# Usage: npm run build:win
#        npm run build:win -- -SkipInstall   (faster re-sync when node_modules exists)

[CmdletBinding()]
param(
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktopDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent (Split-Path -Parent $desktopDir)
$crossTriple = "x86_64-pc-windows-gnullvm"
$crossRelDir = "target\$crossTriple\release"
$crossDir = Join-Path $repoRoot $crossRelDir

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "BUILD-WIN FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if ($LASTEXITCODE -ne 0) { Fail "$what exited $LASTEXITCODE" }
}

# npm/cmd terminals may omit System32 from PATH; wsl.exe lives there.
$systemDirs = @(
    (Join-Path $env:SystemRoot "System32"),
    $env:SystemRoot,
    (Join-Path $env:SystemRoot "System32\Wbem"),
    (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0")
)
$pathEntries = $env:PATH -split ';' | Where-Object { $_ -ne "" }
$missingSystemDirs = $systemDirs | Where-Object { $dir = $_; -not ($pathEntries | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }) }
if (@($missingSystemDirs).Count -gt 0) {
    $env:PATH = ($missingSystemDirs -join ';') + ';' + $env:PATH
}

$wsl = Join-Path $env:SystemRoot "System32\wsl.exe"
if (-not (Test-Path $wsl)) {
    Fail "wsl.exe not found at $wsl (needed to cross-compile lajid.exe)"
}

$devBin = Join-Path $env:LOCALAPPDATA "laji-dev\apps\laji-agent\resources\bin"
. (Join-Path $repoRoot "scripts\lib\stop-agent-daemon.ps1")
Step "stop lajid before cross-compile (unlock target/*.exe)"
Stop-DevAgentDaemon -DevBin $devBin -CrossDir $crossDir

Step "cross-compile laji.exe / lajid.exe in WSL ($crossTriple)"
$drive = $repoRoot.Substring(0, 1).ToLower()
$wslRepo = "/mnt/$drive" + ($repoRoot.Substring(2) -replace '\\', '/')
Invoke-Checked "wsl cross build (lajid)" {
    & $wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build --agentd-only"
}

foreach ($exe in @("laji.exe", "lajid.exe")) {
    $p = Join-Path $crossDir $exe
    if (-not (Test-Path $p)) {
        if ($exe -eq "laji.exe" -and (Test-Path (Join-Path $crossDir "lajid.exe"))) {
            Write-Host "  note: reusing existing laji.exe (CLI rebuild skipped)" -ForegroundColor DarkYellow
            continue
        }
        Fail "missing $p after cross build"
    }
}

Write-Host "note: apps/desktop is deprecated; starting laji-agent instead." -ForegroundColor Yellow
Step "start desktop dev (laji-agent -SkipCross$(if ($SkipInstall) { ' -SkipInstall' }))"
$dev = Join-Path $repoRoot "scripts\dev-windows.ps1"
if (-not (Test-Path $dev)) { Fail "missing $dev" }
if ($SkipInstall) {
    & $dev -SkipCross -SkipInstall
} else {
    & $dev -SkipCross
}
if ($LASTEXITCODE -ne 0) { Fail "dev-windows.ps1 exited $LASTEXITCODE" }
