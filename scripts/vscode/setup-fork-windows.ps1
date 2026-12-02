# Windows-native Code OSS fork setup (no WSL).
# Clone/update vendor/vscode, merge product.overrides.json, link laji extension, npm ci.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\setup-fork-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\setup-fork-windows.ps1 -SkipInstall

[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [string]$Registry = "https://registry.npmmirror.com"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Initialize-DevPath {
    $prepend = @(
        "$env:SystemRoot\System32",
        "$env:SystemRoot",
        "D:\soft\Git\cmd",
        "D:\soft\nvm4w\nodejs",
        "D:\soft\nvm",
        $env:NVM_SYMLINK,
        $env:NVM_HOME
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
    $env:Path = ($prepend + ($env:Path -split ';' | Where-Object { $_ })) -join ';'
}

Initialize-DevPath

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$cortexDir = Join-Path $repoRoot "apps\laji-vscode"
$extSrc = Join-Path $repoRoot "apps\vscode-extension"
$pinFile = Join-Path $cortexDir "VSCODE_PIN"
$overrides = Join-Path $cortexDir "product.overrides.json"
$vscodeRemote = if ($env:VSCODE_REMOTE) { $env:VSCODE_REMOTE } else { "https://github.com/microsoft/vscode.git" }

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "VSCODE-SETUP FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Ensure-NvmNode {
    $nvmExe = @(
        (Join-Path $env:NVM_HOME "nvm.exe"),
        "D:\soft\nvm\nvm.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

    if (-not $nvmExe) {
        Write-Host "nvm not found; using current node on PATH" -ForegroundColor Yellow
        return
    }

    $nvmrcPath = Join-Path $vscodeDir ".nvmrc"
    $want = "20"
    if (Test-Path $nvmrcPath) {
        $want = (Get-Content $nvmrcPath -Raw).Trim()
    }

    $installed = & $nvmExe list 2>&1 | Out-String
    if ($installed -notmatch [regex]::Escape($want)) {
        Step "nvm install $want"
        & $nvmExe install $want
        if ($LASTEXITCODE -ne 0) { Fail "nvm install $want failed" }
    }

    Step "nvm use $want"
    & $nvmExe use $want | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "nvm use $want failed" }

    $nodeHome = if ($env:NVM_SYMLINK) { $env:NVM_SYMLINK } else { "D:\soft\nvm4w\nodejs" }
    if (Test-Path $nodeHome) {
        $env:Path = "$nodeHome;" + ($env:Path -split ';' | Where-Object { $_ -and $_ -notmatch 'nodejs' } | Select-Object -Unique) -join ';'
    }
}

function Ensure-NativeBuildEnv {
    # Build Tools often omit Spectre libs; VS Code native modules compile without them.
    $msbuildArgs = "/p:SpectreMitigation=false"
    if ($env:npm_config_msbuild_args -notmatch 'SpectreMitigation') {
        $env:npm_config_msbuild_args = $msbuildArgs
    }

    $npmrc = Join-Path $vscodeDir ".npmrc"
    if (Test-Path $npmrc) {
        $text = Get-Content $npmrc -Raw
        if ($text -notmatch 'msbuild_args') {
            Add-Content -Path $npmrc -Value "msbuild_args=`"$msbuildArgs`"" -Encoding ASCII
        }
    }
}

function Ensure-PythonForNodeGyp {
    $candidates = @(
        $env:PYTHON,
        "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe",
        "C:\Users\EDY\AppData\Local\Programs\Python\Python314\python.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

    if ($candidates.Count -eq 0) {
        Write-Host "Python not found; node-gyp native modules may fail" -ForegroundColor Yellow
        return
    }

    $py = $candidates[0]
    $env:PYTHON = $py
    $env:npm_config_python = $py
    Write-Host "node-gyp python: $py" -ForegroundColor DarkGray
}

function Ensure-VcBuildTools {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) {
        Write-Host "vswhere missing; native modules may fail during npm ci" -ForegroundColor Yellow
        return
    }

    $vcPath = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if ($vcPath) {
        Write-Host "VC++ toolset: $vcPath" -ForegroundColor DarkGray
        return
    }

    Write-Host ""
    Write-Host "WARNING: Visual Studio C++ toolset not detected." -ForegroundColor Yellow
    Write-Host "Install: Visual Studio 2022 Build Tools -> Desktop development with C++ (MSVC v143 + Windows SDK)" -ForegroundColor Yellow
    Write-Host "Or run (admin PowerShell):" -ForegroundColor Yellow
    Write-Host '  & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vs_installer.exe" modify --installPath "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools" --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended --passive --wait' -ForegroundColor DarkGray
}

function Link-BuiltinExtension {
    $linkTarget = Join-Path $vscodeDir "extensions\laji"
    if (Test-Path $linkTarget) {
        Remove-Item -LiteralPath $linkTarget -Force -Recurse
    }

    Step "junction laji -> apps/vscode-extension"
    & cmd.exe /c "mklink /J `"$linkTarget`" `"$extSrc`""
    if ($LASTEXITCODE -ne 0) { Fail "mklink /J failed for laji extension" }
}

function Merge-ProductJson {
    Step "merging product.overrides.json into product.json"
    $productPath = Join-Path $vscodeDir "product.json"
    if (-not (Test-Path $productPath)) { Fail "missing $productPath" }
    if (-not (Test-Path $overrides)) { Fail "missing $overrides" }

    $py = @(
        $env:PYTHON,
        "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe",
        "C:\Users\EDY\AppData\Local\Programs\Python\Python314\python.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

    if (-not $py) { Fail "Python required to merge product.json (same as setup-fork.sh)" }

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

    $tmpPy = Join-Path $env:TEMP "cortex-merge-product.py"
    [System.IO.File]::WriteAllText($tmpPy, $mergeScript, (New-Object System.Text.UTF8Encoding $false))
    & $py $tmpPy $productPath $overrides
    if ($LASTEXITCODE -ne 0) { Fail "product.json merge failed" }
}

if (-not (Test-Path $pinFile)) { Fail "missing VSCODE_PIN: $pinFile" }
$pin = (Get-Content $pinFile -Raw).Trim()

Step "repo root: $repoRoot"

if (-not (Test-Path (Join-Path $vscodeDir ".git"))) {
    Step "cloning Code OSS $pin into vendor/vscode"
    New-Item -ItemType Directory -Force -Path (Split-Path $vscodeDir -Parent) | Out-Null
    git clone --depth 1 --branch $pin $vscodeRemote $vscodeDir 2>$null
    if ($LASTEXITCODE -ne 0) {
        git clone $vscodeRemote $vscodeDir
        if ($LASTEXITCODE -ne 0) { Fail "git clone failed" }
        git -C $vscodeDir checkout $pin
        if ($LASTEXITCODE -ne 0) { Fail "git checkout $pin failed" }
    }
} else {
    $currentTag = ""
    try {
        $currentTag = (git -C $vscodeDir describe --tags --exact-match 2>$null).Trim()
    } catch { }

    if ($currentTag -eq $pin) {
        Write-Host "vendor/vscode already at $pin; skip git fetch/checkout" -ForegroundColor DarkGray
    } else {
        Step "updating existing vendor/vscode to pin $pin (was: $currentTag)"
        git -C $vscodeDir fetch --tags origin
        if ($LASTEXITCODE -ne 0) { Fail "git fetch failed" }
        git -C $vscodeDir checkout $pin
        if ($LASTEXITCODE -ne 0) { Fail "git checkout $pin failed" }
    }
}

Merge-ProductJson

Step "applying Laji branding patches"
$py = @(
    $env:PYTHON,
    "C:\Users\EDY\AppData\Local\Programs\Python\Python312\python.exe",
    "C:\Users\EDY\AppData\Local\Programs\Python\Python314\python.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $py) { Fail "Python required for apply-branding.py" }
& $py (Join-Path $cortexDir "apply-branding.py") $vscodeDir
if ($LASTEXITCODE -ne 0) { Fail "apply-branding.py failed" }

Step "applying Laji fork patches (secondary sidebar)"
& $py (Join-Path $cortexDir "patch-vscode-fork.py") $vscodeDir
if ($LASTEXITCODE -ne 0) { Fail "patch-vscode-fork.py failed" }

$iconsScript = Join-Path $cortexDir "apply-icons.mjs"
if (Test-Path $iconsScript) {
    Step "applying Laji icons (Agent CoreX logo)"
    & node $iconsScript $vscodeDir
    if ($LASTEXITCODE -ne 0) { Fail "apply-icons.mjs failed" }
}

Step "building built-in laji extension"
& (Join-Path $scriptDir "build-extension-windows.ps1")
if ($LASTEXITCODE -ne 0) { Fail "build-extension-windows.ps1 failed" }

Link-BuiltinExtension
Ensure-NvmNode
Ensure-PythonForNodeGyp
Ensure-NativeBuildEnv
Ensure-VcBuildTools

if ($SkipInstall) {
    Write-Host "SkipInstall set; not running npm ci" -ForegroundColor Yellow
} else {
    Step "install workspace npm deps (Windows)"
    & (Join-Path $scriptDir "install-deps-windows.ps1")
    if ($LASTEXITCODE -ne 0) { Fail "install-deps-windows.ps1 failed" }
}

Write-Host ""
Write-Host "Setup complete." -ForegroundColor Green
Write-Host "  vendor/vscode  = Code OSS $pin"
Write-Host "  Next: powershell -ExecutionPolicy Bypass -File scripts\vscode\build-windows.ps1"
