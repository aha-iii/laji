# Persistent caches for Windows pack scripts (npm / Electron / gulp output).
# Dot-source from scripts/pack/*.ps1 — avoids re-downloading NSIS/Electron from GitHub each build.

function Initialize-PackCacheEnv {
    param(
        [string]$CacheRoot = ""
    )
    if ($CacheRoot -eq "") {
        $CacheRoot = Join-Path $env:LOCALAPPDATA "laji-pack-cache"
    }
    $electronCache = Join-Path $CacheRoot "electron"
    $builderCache = Join-Path $CacheRoot "electron-builder"
    $npmCache = Join-Path $CacheRoot "npm"
    foreach ($dir in @($CacheRoot, $electronCache, $builderCache, $npmCache)) {
        if (-not (Test-Path $dir)) {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
        }
    }

    if (-not $env:ELECTRON_MIRROR) {
        $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
    }
    if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
        $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
    }
    $env:ELECTRON_CACHE = $electronCache
    $env:npm_config_cache = $npmCache
    $env:ELECTRON_BUILDER_CACHE = $builderCache

    Write-Host "pack cache: $CacheRoot" -ForegroundColor DarkGray
    Write-Host "  ELECTRON_MIRROR=$($env:ELECTRON_MIRROR)" -ForegroundColor DarkGray
    Write-Host "  ELECTRON_BUILDER_BINARIES_MIRROR=$($env:ELECTRON_BUILDER_BINARIES_MIRROR)" -ForegroundColor DarkGray
}

function Get-VscodeWin32PackCacheDir {
    param([string]$CacheRoot = "")
    if ($CacheRoot -eq "") {
        $CacheRoot = Join-Path $env:LOCALAPPDATA "laji-pack-cache"
    }
    return Join-Path $CacheRoot "VSCode-win32-x64"
}

function Restore-VscodeWin32Pack {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DestDir,
        [string]$CacheRoot = ""
    )
    $cacheDir = Get-VscodeWin32PackCacheDir -CacheRoot $CacheRoot
    $marker = Join-Path $cacheDir "resources\app\product.json"
    if (-not (Test-Path $marker)) {
        return $false
    }
    $destMarker = Join-Path $DestDir "resources\app\product.json"
    if (Test-Path $destMarker) {
        return $true
    }
    Write-Host "restoring VSCode-win32-x64 from pack cache ($cacheDir)" -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path (Split-Path $DestDir -Parent) | Out-Null
    $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
    & $robocopy $cacheDir $DestDir /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 16) {
        Write-Host "WARNING: robocopy restore exited $LASTEXITCODE" -ForegroundColor Yellow
    }
    return (Test-Path $destMarker)
}

function Save-VscodeWin32Pack {
    param(
        [Parameter(Mandatory = $true)]
        [string]$SourceDir,
        [string]$CacheRoot = ""
    )
    $marker = Join-Path $SourceDir "resources\app\product.json"
    if (-not (Test-Path $marker)) {
        return $false
    }
    $cacheDir = Get-VscodeWin32PackCacheDir -CacheRoot $CacheRoot
    Write-Host "updating VSCode-win32-x64 pack cache ($cacheDir)" -ForegroundColor DarkGray
    New-Item -ItemType Directory -Force -Path (Split-Path $cacheDir -Parent) | Out-Null
    $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
    & $robocopy $SourceDir $cacheDir /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 16) {
        Write-Host "WARNING: robocopy cache save exited $LASTEXITCODE" -ForegroundColor Yellow
        return $false
    }
    return $true
}
