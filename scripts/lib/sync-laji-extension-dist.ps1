# Copy apps/vscode-extension/dist into bundled Laji Code (vendor + optional staged tree).

function Sync-LajiExtensionDist {
    param(
        [string]$RepoRoot,
        [string]$ExtDistSrc = "",
        [scriptblock]$Fail = ${function:Fail}
    )

    if ($ExtDistSrc -eq "") {
        $ExtDistSrc = Join-Path $RepoRoot "apps\vscode-extension\dist"
    }
    $extJs = Join-Path $ExtDistSrc "extension.js"
    if (-not (Test-Path $extJs)) {
        if ($Fail) { & $Fail "missing $extJs (run npm run build -w apps/vscode-extension)" }
        else { throw "missing $extJs" }
    }

    $vendorDist = Join-Path $RepoRoot "vendor\VSCode-win32-x64\resources\app\extensions\laji\dist"
    $vendorParent = Split-Path $vendorDist -Parent
    if (Test-Path $vendorParent) {
        New-Item -ItemType Directory -Force -Path $vendorDist | Out-Null
        Copy-Item -Path (Join-Path $ExtDistSrc "*") -Destination $vendorDist -Recurse -Force
        Write-Host "  synced extension dist -> $vendorDist" -ForegroundColor DarkGray
    }
    else {
        Write-Host "  skip vendor extension dist (no vendor/VSCode-win32-x64; run npm run vscode:dist once)" -ForegroundColor DarkYellow
    }
}

function Sync-LajiExtensionDistToCodeTree {
    param(
        [string]$LajiCodeRoot,
        [string]$ExtDistSrc
    )

    if (-not (Test-Path $LajiCodeRoot)) { return }
    $dest = Join-Path $LajiCodeRoot "resources\app\extensions\laji\dist"
    $parent = Split-Path $dest -Parent
    if (-not (Test-Path $parent)) { return }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -Path (Join-Path $ExtDistSrc "*") -Destination $dest -Recurse -Force
    Write-Host "  synced extension dist -> $dest" -ForegroundColor DarkGray
}
