# Finish combined NSIS when full pack:combined failed at vite OOM.
# Reuses laji-build staging: build:main only + copied renderer + electron-builder.

[CmdletBinding()]
param(
    [string]$BuildRoot = "",
    [string]$RepoRoot = ""
)

$ErrorActionPreference = "Stop"

$systemDirs = @(
    (Join-Path $env:SystemRoot "System32"),
    $env:SystemRoot,
    (Join-Path $env:SystemRoot "System32\Wbem"),
    (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0")
)
$pathEntries = $env:PATH -split ';' | Where-Object { $_ -ne "" }
$missingSystemDirs = $systemDirs | Where-Object { $dir = $_; -not ($pathEntries | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }) }
if ($missingSystemDirs.Count -gt 0) {
    Write-Host "adding to PATH: $($missingSystemDirs -join '; ')" -ForegroundColor DarkGray
    $env:PATH = ($missingSystemDirs -join ';') + ';' + $env:PATH
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($RepoRoot -eq "") {
    $RepoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
}
if ($BuildRoot -eq "") {
    $BuildRoot = Join-Path $env:LOCALAPPDATA "laji-build"
}

$buildAgent = Join-Path $BuildRoot "apps\laji-agent"
$srcRenderer = Join-Path $RepoRoot "apps\laji-agent\dist\renderer"
$dstRenderer = Join-Path $buildAgent "dist\renderer"

if (-not (Test-Path $buildAgent)) {
    Write-Error "missing $buildAgent — run pack:combined once to stage sources"
}

Write-Host "==> ensure renderer dist" -ForegroundColor Cyan
if (-not (Test-Path (Join-Path $srcRenderer "index.html"))) {
    Write-Error "missing renderer at $srcRenderer — run vite build once in apps/laji-agent"
}
$rendererOk = Test-Path (Join-Path $dstRenderer "index.html")
$rendererNested = Test-Path (Join-Path $dstRenderer "renderer\index.html")
if (-not $rendererOk -or $rendererNested) {
    if ($rendererNested) {
        Write-Host "  fixing nested dist/renderer/renderer layout" -ForegroundColor Yellow
    }
    if (Test-Path $dstRenderer) {
        Remove-Item $dstRenderer -Recurse -Force
    }
    $dstParent = Split-Path $dstRenderer
    New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
    Copy-Item -Path $srcRenderer -Destination $dstParent -Recurse -Force
    Write-Host "  synced renderer from repo dist"
}
if (-not (Test-Path (Join-Path $dstRenderer "index.html"))) {
    Write-Error "renderer index.html still missing at $dstRenderer after sync"
}

Push-Location $buildAgent
try {
    Write-Host "==> npm run build:main" -ForegroundColor Cyan
    npm run build:main
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> npm run icon" -ForegroundColor Cyan
    npm run icon
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> npm run rebuild:native" -ForegroundColor Cyan
    npm run rebuild:native
    if ($LASTEXITCODE -ne 0) {
        Write-Host "WARN: node-pty rebuild failed; continuing" -ForegroundColor Yellow
    }

    Write-Host "==> pin @noble/hashes for electron-builder" -ForegroundColor Cyan
    Push-Location $BuildRoot
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & npm install @noble/hashes@1.8.0 --no-save --no-audit --no-fund *> $null
        if ($LASTEXITCODE -ne 0) { throw "npm install @noble/hashes@1.8.0 exited $LASTEXITCODE" }
        $nestedNoble = Join-Path $BuildRoot "node_modules\app-builder-lib\node_modules\@noble\hashes"
        if (Test-Path $nestedNoble) {
            Remove-Item $nestedNoble -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }

    $releaseDir = Join-Path $buildAgent "release"
    if (Test-Path $releaseDir) {
        Remove-Item $releaseDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $env:NERVE_WIN_BIN_DIR = "../../target/x86_64-pc-windows-gnullvm/release"
    $env:NERVE_UPDATE_URL = "https://updates.example.invalid/laji"
    $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
    if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
        $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
    }

    Write-Host "==> electron-builder --win nsis (combined)" -ForegroundColor Cyan
    npx --no-install electron-builder --win nsis --config electron-builder.combined.yml
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
