# DEPRECATED: legacy dual-package path (dev tree zip for laji-agent to spawn).
# Primary release is now Cursor-style single installer: npm run vscode:dist
# See docs/windows-single-package.md
#
# Zip compiled vendor/vscode for side deployment (extract to %LOCALAPPDATA%\Laji\laji-vscode).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File apps\laji-agent\scripts\pack-laji-vscode-zip.ps1

[CmdletBinding()]
param(
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Fail($msg) {
    Write-Host "pack-laji-vscode-zip FAIL: $msg" -ForegroundColor Red
    exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$agentDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent (Split-Path -Parent $agentDir)
$vscodeSrc = Join-Path $repoRoot "vendor\vscode"
$robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
$windowsPs = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

if (-not (Test-Path (Join-Path $vscodeSrc "out\main.js"))) {
    Fail "compile vendor/vscode first (scripts\vscode\build-windows.ps1)"
}

$ensureExt = Join-Path $repoRoot "scripts\vscode\ensure-builtin-extension.ps1"
if (Test-Path $ensureExt) {
    & $windowsPs -NoProfile -ExecutionPolicy Bypass -File $ensureExt
    if ($LASTEXITCODE -ne 0) { Fail "ensure-builtin-extension exited $LASTEXITCODE" }
}

# Stale junction from an old repo layout breaks Compress-Archive.
$staleJunction = Join-Path $vscodeSrc "extensions\nerve-agent"
if (Test-Path $staleJunction) {
    $item = Get-Item $staleJunction -Force -ErrorAction SilentlyContinue
    if ($item.LinkType -eq "Junction") {
        $target = $item.Target
        if ($target -and -not (Test-Path $target)) {
            Write-Host "removing broken junction extensions\nerve-agent -> $target" -ForegroundColor Yellow
            Remove-Item -LiteralPath $staleJunction -Force -ErrorAction SilentlyContinue
        }
    }
}

if ($OutDir -eq "") {
    $OutDir = Join-Path $agentDir "release\win"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$stamp = Get-Date -Format "yyyyMMdd"
$zip = Join-Path $OutDir "Laji-Code-workbench-$stamp.zip"
$stage = Join-Path $env:TEMP ("laji-vscode-pack-" + [Guid]::NewGuid().ToString("n"))

if (Test-Path $zip) { Remove-Item $zip -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Write-Host "==> staging vendor/vscode (robocopy; may take several minutes)..." -ForegroundColor Cyan
$roboArgs = @(
    $vscodeSrc, $stage,
    "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1",
    "/XJ",
    "/XD", (Join-Path $vscodeSrc ".git"),
    "/XD", (Join-Path $vscodeSrc "node_modules\.cache")
)
& $robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 16) { Fail "robocopy staging exited $LASTEXITCODE" }
if (-not (Test-Path (Join-Path $stage "out\main.js"))) {
    Fail "staging incomplete (out/main.js missing)"
}

# Extension-scoped node_modules blow up path length and break Compress-Archive; runtime uses root node_modules.
$extRoot = Join-Path $stage "extensions"
if (Test-Path $extRoot) {
    Get-ChildItem -Path $extRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $nm = Join-Path $_.FullName "node_modules"
        if (Test-Path $nm) {
            Remove-Item $nm -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "==> compressing to $zip (tar; may take several minutes)..." -ForegroundColor Cyan
if (Test-Path $zip) { Remove-Item $zip -Force }
$tar = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Test-Path $tar)) { Fail "tar.exe not found (required for long-path zip)" }
Push-Location $stage
try {
    & $tar -a -cf $zip *
    if ($LASTEXITCODE -ne 0) { Fail "tar exited $LASTEXITCODE" }
} finally {
    Pop-Location
}
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue

$hash = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 2)
Write-Host ""
Write-Host "created $zip ($mb MiB)" -ForegroundColor Green
Write-Host "sha256: $hash"
Write-Host ""
Write-Host "Deploy on test machines:" -ForegroundColor Yellow
Write-Host "  1. Expand-Archive to `$env:LOCALAPPDATA\Laji\laji-vscode"
Write-Host "  2. Ensure ...\laji-vscode\.build\electron\*.exe exists"
Write-Host "  3. Restart Laji Agent — sidebar opens Laji Code"
