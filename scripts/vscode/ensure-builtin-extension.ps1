# Ensure built-in laji extension junction + product overrides are applied.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\ensure-builtin-extension.ps1

[CmdletBinding()]
param(
    [switch]$SkipProductMerge
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Step($msg) {
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "ensure-builtin-extension FAIL: $msg" -ForegroundColor Red
    exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$cortexDir = Join-Path $repoRoot "apps\laji-vscode"
$extSrc = Join-Path $repoRoot "apps\vscode-extension"
$linkTarget = Join-Path $vscodeDir "extensions\laji"
$extJs = Join-Path $extSrc "dist\extension.js"
$overrides = Join-Path $cortexDir "product.overrides.json"
$productPath = Join-Path $vscodeDir "product.json"

if (-not (Test-Path $vscodeDir)) {
    Fail "vendor/vscode missing; run scripts\vscode\setup-fork-windows.ps1"
}

function Get-Python {
    @(
        $env:PYTHON,
        "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe",
        "C:\Users\EDY\AppData\Local\Programs\Python\Python314\python.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}

function Merge-ProductJson {
    $py = Get-Python
    if (-not $py) { Fail "Python required to merge product.json" }

    $mergeScript = @'
import json
import sys

product_path, overrides_path = sys.argv[1], sys.argv[2]
with open(product_path, encoding="utf-8") as f:
    product = json.load(f)
with open(overrides_path, encoding="utf-8") as f:
    overrides = json.load(f)
product.update(overrides)
with open(product_path, "w", encoding="utf-8") as f:
    json.dump(product, f, indent=2)
    f.write("\n")
print(f"updated {product_path}")
'@

    $tmpPy = Join-Path $env:TEMP "laji-merge-product.py"
    [System.IO.File]::WriteAllText($tmpPy, $mergeScript, (New-Object System.Text.UTF8Encoding $false))
    & $py $tmpPy $productPath $overrides
    if ($LASTEXITCODE -ne 0) { Fail "product.json merge failed" }
}

function Ensure-ProductOverrides {
    if ($SkipProductMerge) { return }
    if (-not (Test-Path $productPath)) { Fail "missing $productPath" }
    if (-not (Test-Path $overrides)) { Fail "missing $overrides" }

    $product = Get-Content $productPath -Raw | ConvertFrom-Json
    $want = Get-Content $overrides -Raw | ConvertFrom-Json
    $needsMerge = $false
    foreach ($key in $want.PSObject.Properties.Name) {
        $cur = $product.$key
        $exp = $want.$key
        if ($null -eq $cur -or ($cur | ConvertTo-Json -Compress) -ne ($exp | ConvertTo-Json -Compress)) {
            $needsMerge = $true
            break
        }
    }
    if (-not $needsMerge) { return }

    Step "merging product.overrides.json (Laji Code branding)"
    Merge-ProductJson

    $py = Get-Python
    if (-not $py) { Fail "Python required for branding patches" }
    & $py (Join-Path $cortexDir "apply-branding.py") $vscodeDir
    if ($LASTEXITCODE -ne 0) { Fail "apply-branding.py failed" }
    & $py (Join-Path $cortexDir "patch-vscode-fork.py") $vscodeDir
    if ($LASTEXITCODE -ne 0) { Fail "patch-vscode-fork.py failed" }

    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) {
        $iconsScript = Join-Path $cortexDir "apply-icons.mjs"
        if (Test-Path $iconsScript) {
            Step "applying Laji icons to Code OSS resources"
            & node $iconsScript $vscodeDir
            if ($LASTEXITCODE -ne 0) { Fail "apply-icons.mjs failed" }
        }
    }
}

function Link-BuiltinExtension {
    if (Test-Path $linkTarget) {
        $item = Get-Item -LiteralPath $linkTarget -Force
        if ($item.LinkType -eq "Junction" -and $item.Target -eq $extSrc) {
            return
        }
        Remove-Item -LiteralPath $linkTarget -Force -Recurse
    }

    Step "junction extensions/laji -> apps/vscode-extension"
    $cmd = "$env:SystemRoot\System32\cmd.exe"
    & $cmd /c "mklink /J `"$linkTarget`" `"$extSrc`""
    if ($LASTEXITCODE -ne 0) { Fail "mklink /J failed for laji extension" }
}

function Test-ExtensionProductionDeps {
    # gulp bundle-non-native-extensions-build runs npm list --production from extensions/laji;
    # workspace-hoisted deps fail that check even when esbuild already bundled dist/extension.js.
    Push-Location $linkTarget
    try {
        npm list --production --parseable --depth=99999 --loglevel=error 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Fail "extensions/laji production npm deps unresolved; runtime deps must stay empty (esbuild bundle only)"
        }
    } finally {
        Pop-Location
    }
}

Ensure-ProductOverrides
Link-BuiltinExtension
Test-ExtensionProductionDeps

if (-not (Test-Path $extJs)) {
    Write-Host "WARNING: $extJs missing; run: npm run build -w apps/vscode-extension" -ForegroundColor Yellow
}

Write-Host "built-in extension ready: $linkTarget" -ForegroundColor DarkGray
