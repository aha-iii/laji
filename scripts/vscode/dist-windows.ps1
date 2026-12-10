# Cursor-style single-package Windows release for Laji Code (Code OSS fork).
#
# Produces one Inno Setup installer (~100–200 MB) with built-in laji extension and
# sidecar binaries (laji.exe / laji_host.dll). Does NOT build the legacy laji-agent NSIS.
#
# Usage (Windows PowerShell, from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\dist-windows.ps1
#     -SkipCross          reuse target\x86_64-pc-windows-gnullvm\release\*.exe
#     -SkipExtensionBuild reuse apps/vscode-extension/dist/extension.js
#     -SkipGulpMin         reuse vendor\VSCode-win32-x64 if already built
#     -SkipSetup           folder only (no Inno installer)
#     -SkipInternalTest    do not embed config.toml / API keys
#     -WithDevData         embed this machine's full config.toml + every dev API key
#                          (internal use only; the default is a clean template + OpenCode keys)
#
# Requirements: Node 20+, Python (product merge), WSL (sidecar cross-compile unless
# -SkipCross), vendor/vscode setup complete, ~16 GB RAM for gulp minify.

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipExtensionBuild,
    [switch]$SkipGulpMin,
    [switch]$ResumeGulpMin,
    [switch]$SkipSetup,
    [switch]$SkipInternalTest,
    [switch]$WithDevData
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

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "VSCODE-DIST FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if (-not $?) { Fail "$what failed" }
    # PowerShell child scripts do not set $LASTEXITCODE; StrictMode throws if unset.
    $codeVar = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
    if ($null -ne $codeVar -and $codeVar.Value -ne 0) {
        Fail "$what exited $($codeVar.Value)"
    }
}

function Format-Mb([long]$bytes) {
    return "{0:N1} MB" -f ($bytes / 1MB)
}

Initialize-DevPath

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$vscodeDir = Join-Path $repoRoot "vendor\vscode"
$distOutDir = Join-Path $repoRoot "vendor\dist"
$crossTriple = "x86_64-pc-windows-gnullvm"
$crossRelDir = "target\$crossTriple\release"
$packRoot = Join-Path $repoRoot "vendor\VSCode-win32-x64"

if (-not (Test-Path $vscodeDir)) {
    Fail "vendor/vscode missing; run: npm run vscode:setup"
}

# ---------------------------------------------------------------- 1. sidecar
$crossDir = Join-Path $repoRoot $crossRelDir
if (-not $SkipCross) {
    if (-not (Get-Command wsl -ErrorAction SilentlyContinue)) {
        Fail "wsl not found; use -SkipCross if sidecars already exist"
    }
    Step "cross-compile laji.exe / laji_host.dll in WSL ($crossTriple)"
    $drive = $repoRoot.Substring(0, 1).ToLower()
    $wslRepo = "/mnt/$drive" + ($repoRoot.Substring(2) -replace '\\', '/')
    Invoke-Checked "wsl cross build" {
        wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build"
    }
}

foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
    if (-not (Test-Path (Join-Path $crossDir $name))) {
        Fail "missing $crossDir\$name (run without -SkipCross)"
    }
}

# ---------------------------------------------------------------- 2. fork + extension
Step "ensure built-in laji extension + product branding"
Invoke-Checked "ensure-builtin-extension" {
    & (Join-Path $scriptDir "ensure-builtin-extension.ps1") -SkipProductMerge
}

$extJs = Join-Path $repoRoot "apps\vscode-extension\dist\extension.js"
if (-not $SkipExtensionBuild) {
    Step "build vscode extension (esbuild)"
    Push-Location $repoRoot
    try {
        Invoke-Checked "npm run build -w apps/vscode-extension" {
            npm run build -w apps/vscode-extension
        }
    } finally {
        Pop-Location
    }
}
if (-not (Test-Path $extJs)) {
    Fail "missing $extJs; run without -SkipExtensionBuild"
}

# ---------------------------------------------------------------- 3. nvm / heap for gulp
$nvmExe = @(
    (Join-Path $env:NVM_HOME "nvm.exe"),
    "D:\soft\nvm\nvm.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($nvmExe) {
    $want = "20"
    $nvmrcPath = Join-Path $vscodeDir ".nvmrc"
    if (Test-Path $nvmrcPath) { $want = (Get-Content $nvmrcPath -Raw).Trim() }
    & $nvmExe use $want | Out-Null
    $nodeHome = if ($env:NVM_SYMLINK) { $env:NVM_SYMLINK } else { "D:\soft\nvm4w\nodejs" }
    if (Test-Path $nodeHome) {
        $env:Path = "$nodeHome;" + ($env:Path -split ';' | Where-Object { $_ -and $_ -notmatch 'nodejs' } | Select-Object -Unique) -join ';'
    }
}

if (-not $env:NODE_OPTIONS -or $env:NODE_OPTIONS -notmatch 'max-old-space-size') {
    $env:NODE_OPTIONS = "$($env:NODE_OPTIONS) --max-old-space-size=8192".Trim()
}

if (-not (Test-Path (Join-Path $vscodeDir "node_modules\gulp\bin\gulp.js"))) {
    Step "install vendor/vscode npm deps"
    Invoke-Checked "install-deps-windows" {
        & (Join-Path $scriptDir "install-deps-windows.ps1")
    }
}

# microsoft-authentication webpack copy step needs flat dist/msal* on Windows.
Step "ensure msal native binaries for microsoft-authentication"
Invoke-Checked "ensure-msal-native" {
    & (Join-Path $scriptDir "ensure-msal-native.ps1")
}

# ---------------------------------------------------------------- 4. production minified folder
if (-not $SkipGulpMin) {
    Push-Location $vscodeDir
    try {
        if ($ResumeGulpMin) {
            $outBuild = Join-Path $vscodeDir "out-build\main.js"
            if (-not (Test-Path $outBuild)) {
                Fail "missing $outBuild; run full gulp without -ResumeGulpMin first"
            }
            Step "gulp resume (reuse out-build; bundle extensions + minify + package)"
            Write-Host "    node $(node -v)" -ForegroundColor DarkGray
            Write-Host "    NODE_OPTIONS=$($env:NODE_OPTIONS)" -ForegroundColor DarkGray
            $extBuildDir = Join-Path $vscodeDir ".build\extensions"
            if (Test-Path $extBuildDir) {
                Write-Host "    removing stale $extBuildDir" -ForegroundColor DarkGray
                Remove-Item -LiteralPath $extBuildDir -Recurse -Force
            }
            foreach ($task in @(
                    "extensions-ci",
                    "minify-vscode",
                    "vscode-win32-x64-min-ci",
                    "vscode-win32-x64-inno-updater"
                )) {
                Invoke-Checked "gulp $task" {
                    npx --no-install gulp $task
                }
            }
        } else {
            Step "gulp vscode-win32-x64-min (compile + minify + package; may take 30–90 min)"
            Write-Host "    node $(node -v)" -ForegroundColor DarkGray
            Write-Host "    NODE_OPTIONS=$($env:NODE_OPTIONS)" -ForegroundColor DarkGray
            Invoke-Checked "gulp vscode-win32-x64-min" {
                npx --no-install gulp vscode-win32-x64-min
            }
        }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path (Join-Path $packRoot "resources\app\product.json"))) {
    Fail "production folder missing at $packRoot; run without -SkipGulpMin"
}

# ---------------------------------------------------------------- 5. stage sidecar + internal-test into the release folder
Step "stage sidecar into $packRoot\resources\bin"
$binDir = Join-Path $packRoot "resources\bin"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
    Copy-Item -Path (Join-Path $crossDir $name) -Destination (Join-Path $binDir $name) -Force
}

if (-not $SkipInternalTest) {
    $agentDir = Join-Path $repoRoot "apps\laji-agent"
    $cleanDir = Join-Path $agentDir "build\clean"
    $packDir = Join-Path $packRoot "resources\internal-test"
    New-Item -ItemType Directory -Force -Path $packDir | Out-Null

    # The Inno single package has no Electron main process, so this file only feeds the
    # extension's `nerve.agent.*` global settings -- it is NOT where models come from. The two
    # default profiles live in the config template instead (build\clean\config.lajicode.toml).
    $defaultSettings = @'
{
  "onboardingDone": true,
  "defaultApprovalMode": "auto",
  "autoStartDaemon": true,
  "openChatOnStartup": true
}
'@
    [System.IO.File]::WriteAllText(
        (Join-Path $packDir "default-settings.json"),
        $defaultSettings,
        (New-Object System.Text.UTF8Encoding $false)
    )

    if ($WithDevData) {
        Step "stage internal-test bundle (dev data: daemon config + all API keys)"
        $daemonConfig = Join-Path $env:LOCALAPPDATA "laji\config.toml"
        if (-not (Test-Path $daemonConfig)) {
            Fail "missing dev daemon config $daemonConfig — run Laji once in dev so config.toml exists"
        }
        Copy-Item -Path $daemonConfig -Destination (Join-Path $packDir "config.toml") -Force
        Write-Host "  config.toml from $daemonConfig" -ForegroundColor DarkGray

        $devKeys = Join-Path $agentDir "dev\local-api-keys.json"
        if (-not (Test-Path $devKeys)) {
            Fail "missing $devKeys — paste API keys before packaging"
        }
        Copy-Item -Path $devKeys -Destination (Join-Path $packDir "local-api-keys.json") -Force
        Write-Host "  local-api-keys.json from $devKeys" -ForegroundColor DarkGray
    }
    else {
        Step "stage clean internal-test bundle (blank config + OpenCode keys)"
        $cfgSrc = Join-Path $cleanDir "config.lajicode.toml"
        if (-not (Test-Path -LiteralPath $cfgSrc)) { Fail "missing clean template $cfgSrc" }
        Copy-Item -Path $cfgSrc -Destination (Join-Path $packDir "config.toml") -Force
        Write-Host "  config.toml: clean template, 2 Auto profiles, no keys" -ForegroundColor DarkGray

        # Credentials are the one thing a clean bundle still takes from this machine: the two
        # default profiles resolve their key from the environment, and the extension injects
        # these from this file. Everything else in the source files is dropped.
        $bundleKeys = Join-Path $packDir "local-api-keys.json"
        $keyDoc = [ordered]@{}
        foreach ($src in @(
            (Join-Path $agentDir "pack\internal-test\local-api-keys.json"),
            (Join-Path $agentDir "dev\local-api-keys.json")
        )) {
            if (-not (Test-Path -LiteralPath $src)) { continue }
            (Get-Content $src -Raw | ConvertFrom-Json).PSObject.Properties |
                Where-Object { $_.Name -like "NERVE_MODEL_AUTO_*" } |
                ForEach-Object { $keyDoc[$_.Name] = $_.Value }
        }
        if ($keyDoc.Count -eq 0) {
            Fail "no NERVE_MODEL_AUTO_* key in pack\internal-test\local-api-keys.json or dev\local-api-keys.json — the bundled profiles would install without a credential. Use -SkipInternalTest for a build without keys."
        }
        [System.IO.File]::WriteAllText($bundleKeys, ($keyDoc | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))
        Write-Host "  local-api-keys.json: $($keyDoc.Count) Auto key(s) only" -ForegroundColor DarkGray
    }
}

# ---------------------------------------------------------------- 6. Inno Setup installer
$productJson = Get-Content (Join-Path $vscodeDir "product.json") -Raw | ConvertFrom-Json
$appName = $productJson.nameShort
$setupDir = Join-Path $vscodeDir ".build\win32-x64\user-setup"
$installer = $null

if (-not $SkipSetup) {
    Step "gulp vscode-win32-x64-inno-updater + user-setup (Inno Setup)"
    Push-Location $vscodeDir
    try {
        Invoke-Checked "gulp vscode-win32-x64-inno-updater" {
            npx --no-install gulp vscode-win32-x64-inno-updater
        }
        Invoke-Checked "gulp vscode-win32-x64-user-setup" {
            npx --no-install gulp vscode-win32-x64-user-setup
        }
    } finally {
        Pop-Location
    }

    $setupCandidates = @(
        (Join-Path $setupDir "VSCodeSetup.exe"),
        (Join-Path $setupDir "VSCodeSetup-x64.exe"),
        (Join-Path $setupDir "VSCodeUserSetup-x64.exe")
    )
    $installer = $setupCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $installer) {
        $found = Get-ChildItem -Path $setupDir -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $installer = $found.FullName }
    }
    if (-not $installer) {
        Fail "installer exe not found under $setupDir"
    }

    New-Item -ItemType Directory -Force -Path $distOutDir | Out-Null
    $version = (Get-Content (Join-Path $vscodeDir "package.json") -Raw | ConvertFrom-Json).version
    $safeName = ($appName -replace '\s+', '') + "Setup-$version.exe"
    $destInstaller = Join-Path $distOutDir $safeName
    Copy-Item -Path $installer -Destination $destInstaller -Force
    $installer = $destInstaller
}

# ---------------------------------------------------------------- 7. summary
Write-Host ""
Write-Host "Laji Code single-package build complete." -ForegroundColor Green
Write-Host "  App folder : $packRoot" -ForegroundColor DarkGray
$folderSize = (Get-ChildItem -Path $packRoot -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
if ($folderSize) {
    Write-Host "  Folder size: $(Format-Mb $folderSize)" -ForegroundColor DarkGray
}
if ($installer) {
    $instSize = (Get-Item $installer).Length
    Write-Host "  Installer  : $installer" -ForegroundColor DarkGray
    Write-Host "  Inst. size : $(Format-Mb $instSize)" -ForegroundColor DarkGray
    $hash = (Get-FileHash -Path $installer -Algorithm SHA256).Hash
    Write-Host "  SHA256     : $hash" -ForegroundColor DarkGray
}
Write-Host ""
Write-Host "Testers: run the installer, open a folder, Ctrl+Shift+L for Laji Workspace." -ForegroundColor DarkGray
Write-Host "Legacy laji-agent NSIS (npm run build:win) is no longer the primary release path." -ForegroundColor DarkGray
