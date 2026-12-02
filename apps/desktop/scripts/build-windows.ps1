# Windows installer build for the Laji desktop app (NSIS + MSI).
#
# Why a script instead of `npm run dist:win`:
#
#   1. The Windows daemon binaries are cross-compiled inside WSL
#      (scripts/cross-check-windows.sh --build), because the host has no MSVC or
#      mingw toolchain.
#   2. The repository checkout on the D: drive carries a Linux `node_modules`
#      (installed from WSL). Running `npm ci` here would overwrite it with
#      win32 binaries and break the WSL side, and npm workspaces cannot install
#      into a different directory. The sources are therefore copied to a build
#      root on %LOCALAPPDATA% (also the fastest local NTFS volume) and installed
#      and packaged there; only the artifacts come back.
#
# Steps: cross-compile → sync sources → npm ci → build → rebuild node-pty for the
# Electron ABI → electron-builder --win nsis msi → copy artifacts back with sizes
# and SHA256.
#
# Usage (Windows PowerShell, from anywhere):
#   powershell -ExecutionPolicy Bypass -File apps\desktop\scripts\build-windows.ps1
#     -SkipCross          reuse target\x86_64-pc-windows-gnullvm\release\*.exe
#     -SkipInstall        reuse the node_modules already in the build root
#     -Targets nsis       build a single target (default: nsis msi)
#     -BuildRoot <dir>    override %LOCALAPPDATA%\laji-build
#     -UpdateUrl <url>    NERVE_UPDATE_URL (default: the disabled placeholder)
#     -CursorProxyHost <ip>   NERVE_CURSOR_INFERENCE_HOST (default: 127.0.0.1; set to your LAN IP for remote Cursor)
#     -CursorProxyAuthKey <secret>  NERVE_CURSOR_INFERENCE_AUTH_KEY (must match proxy AUTH_KEY when set)
#     -Registry <url>     npm registry for the install (default: the public one,
#                         which is where package-lock.json's `resolved` URLs point;
#                         a mirror with stale metadata makes `npm ci` fail)
#
# Requirements: Node.js >= 20 and WSL on PATH (unless -SkipCross), plus network
# access for npm and the Electron / NSIS / WiX downloads electron-builder needs.

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipInstall,
    [string[]]$Targets = @("nsis", "msi"),
    [string]$BuildRoot = "",
    [string]$UpdateUrl = "",
    [string]$CursorProxyHost = "127.0.0.1",
    [string]$CursorProxyAuthKey = "",
    [string]$Registry = "https://registry.npmjs.org/"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# apps/desktop/scripts → apps/desktop → apps → repository root
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktopDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent (Split-Path -Parent $desktopDir)

# Cross-compilation output; must match the target triple in scripts/cross-check-windows.sh.
$crossTriple = "x86_64-pc-windows-gnullvm"
$crossRelDir = "target\$crossTriple\release"
# Placeholder feed recognised by src/main/updater.ts, which then disables updates.
$placeholderUpdateUrl = "https://updates.example.invalid/laji"

if ($BuildRoot -eq "") {
    $BuildRoot = Join-Path $env:LOCALAPPDATA "laji-build"
}
if ($UpdateUrl -eq "") {
    $UpdateUrl = $placeholderUpdateUrl
}
$CursorProxyHost = $CursorProxyHost.Trim()
if ($CursorProxyHost -eq "") { $CursorProxyHost = "127.0.0.1" }

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "BUILD-WINDOWS FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if ($LASTEXITCODE -ne 0) { Fail "$what exited $LASTEXITCODE" }
}

function Require-Command($name, $hint) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { Fail "$name not found on PATH. $hint" }
}

# Some IDE terminals start with a reduced PATH. The toolchain spawns
# `powershell.exe` (electron-builder's module collector), `robocopy.exe` and
# `cmd.exe` by name, so the Windows system directories must be resolvable.
$systemDirs = @(
    (Join-Path $env:SystemRoot "System32"),
    $env:SystemRoot,
    (Join-Path $env:SystemRoot "System32\Wbem"),
    (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0")
)
$pathEntries = $env:PATH -split ';' | Where-Object { $_ -ne "" }
$missingSystemDirs = $systemDirs | Where-Object { $dir = $_; -not ($pathEntries | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }) }
if ($missingSystemDirs.Count -gt 0) {
    Write-Host "adding to PATH for this build: $($missingSystemDirs -join '; ')"
    $env:PATH = ($missingSystemDirs -join ';') + ';' + $env:PATH
}

# ---------------------------------------------------------------- 1. daemon exe
Require-Command "node" "Install Node.js 20 or newer (winget install OpenJS.NodeJS.LTS)."
Require-Command "npm" "Install Node.js 20 or newer (winget install OpenJS.NodeJS.LTS)."

$crossDir = Join-Path $repoRoot $crossRelDir
if (-not $SkipCross) {
    Require-Command "wsl" "The Windows daemon binaries are cross-compiled inside WSL; use -SkipCross to reuse existing ones."
    Step "cross-compile laji.exe / lajid.exe in WSL ($crossTriple)"
    # WSL path of the repository: D:\workspace\waf\Nerve-agent -> /mnt/d/workspace/waf/Nerve-agent
    $drive = $repoRoot.Substring(0, 1).ToLower()
    $wslRepo = "/mnt/$drive" + ($repoRoot.Substring(2) -replace '\\', '/')
    # CARGO_INCREMENTAL=0: release builds gain nothing from incremental artifacts
    # and the target directory is on a nearly full volume.
    Invoke-Checked "wsl cross build" {
        wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build"
    }
}

foreach ($name in @("laji.exe", "lajid.exe", "libc++.dll", "libunwind.dll")) {
    $p = Join-Path $crossDir $name
    if (-not (Test-Path $p)) { Fail "missing $p (run without -SkipCross, or build it in WSL first)" }
}

# ---------------------------------------------------------------- 2. sync sources
# Only what the clients need: the npm workspaces root, the shared package, the
# extension (webview components reused by the desktop renderer), the desktop app,
# the proto contract and the cross-compiled binaries. node_modules, dist and
# release are never copied: the build root installs its own win32 dependencies.
Step "sync sources to $BuildRoot"
$syncItems = @(
    @{ From = "package.json"; To = "package.json" },
    @{ From = "package-lock.json"; To = "package-lock.json" },
    @{ From = "proto"; To = "proto" },
    @{ From = "packages\laji-client-core"; To = "packages\laji-client-core" },
    @{ From = "apps\vscode-extension"; To = "apps\vscode-extension" },
    @{ From = "apps\desktop"; To = "apps\desktop" }
)
$excludeDirs = @("node_modules", "dist", "release", ".vscode-test", "target")

# Absolute path: a stripped PATH (some IDE terminals) does not resolve `robocopy`.
$robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
if (-not (Test-Path $robocopy)) {
    $resolved = Get-Command robocopy -ErrorAction SilentlyContinue
    if (-not $resolved) { Fail "robocopy.exe not found (expected $robocopy)" }
    $robocopy = $resolved.Source
}

New-Item -ItemType Directory -Force -Path $BuildRoot | Out-Null
foreach ($item in $syncItems) {
    $src = Join-Path $repoRoot $item.From
    $dst = Join-Path $BuildRoot $item.To
    if (-not (Test-Path $src)) { Fail "missing source $src" }
    if (Test-Path -Path $src -PathType Leaf) {
        Copy-Item -Path $src -Destination $dst -Force
        continue
    }
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    # /MIR keeps the destination identical to the source (removing stale files),
    # /XD skips the directories that must stay local to each side.
    $roboArgs = @($src, $dst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
    foreach ($x in $excludeDirs) { $roboArgs += @("/XD", (Join-Path $dst $x)) }
    foreach ($x in $excludeDirs) { $roboArgs += @("/XD", (Join-Path $src $x)) }
    & $robocopy @roboArgs | Out-Null
    # robocopy exit codes: 0-7 are success (bit 3+ = failures).
    if ($LASTEXITCODE -ge 8) { Fail "robocopy $src -> $dst exited $LASTEXITCODE" }
}

# The binaries are referenced through NERVE_WIN_BIN_DIR; put them where the
# cross build would have written them inside the build root.
$buildCrossDir = Join-Path $BuildRoot $crossRelDir
New-Item -ItemType Directory -Force -Path $buildCrossDir | Out-Null
foreach ($name in @("laji.exe", "lajid.exe", "libc++.dll", "libunwind.dll")) {
    Copy-Item -Path (Join-Path $crossDir $name) -Destination (Join-Path $buildCrossDir $name) -Force
}

$buildDesktop = Join-Path $BuildRoot "apps\desktop"

# ---------------------------------------------------------------- 3. npm ci
Push-Location $BuildRoot
try {
    if (-not $SkipInstall) {
        Step "npm ci (win32 dependencies, npm workspaces root, registry $Registry)"
        Invoke-Checked "npm ci" { npm ci --no-audit --no-fund --registry $Registry }
    }
    else {
        if (-not (Test-Path (Join-Path $BuildRoot "node_modules"))) { Fail "-SkipInstall was given but $BuildRoot\node_modules does not exist" }
        Write-Host "skipping npm ci (reusing $BuildRoot\node_modules)"
    }
}
finally {
    Pop-Location
}

Push-Location $buildDesktop
try {
    # ------------------------------------------------------------ 4. bundles
    Step "npm run build (esbuild main/preload/smoke + vite renderer)"
    $env:NERVE_CURSOR_INFERENCE_HOST = $CursorProxyHost
    $env:NERVE_CURSOR_INFERENCE_AUTH_KEY = $CursorProxyAuthKey.Trim()
    if ($CursorProxyHost -ne "127.0.0.1") {
        Write-Host "Cursor proxy target: http://${CursorProxyHost}:8787/v1 (remote; client will not start a local proxy)"
    }
    Invoke-Checked "npm run build" { npm run build }

    Step "npm run icon (build/icon.png + build/icon.ico)"
    Invoke-Checked "npm run icon" { npm run icon }

    # ------------------------------------------------------------ 5. node-pty
    # The integrated terminal needs node-pty compiled against the Electron ABI.
    # Without a C++ toolchain this fails; the packaged app then reports the
    # loader error in the terminal tab instead of failing to start, so the
    # packaging continues with a warning.
    Step "npm run rebuild:native (node-pty for the Electron ABI)"
    npm run rebuild:native
    $nativeRc = $LASTEXITCODE
    if ($nativeRc -ne 0) {
        Write-Host "WARNING: node-pty rebuild failed ($nativeRc); the integrated terminal will be unavailable in this build." -ForegroundColor Yellow
    }

    # ------------------------------------------------------------ 6. installers
    Step "electron-builder --win $($Targets -join ' ')"
    # Must stay relative to apps/desktop: electron-builder resolves
    # `extraResources.from` against the project directory and would join an
    # absolute path onto it (silently packaging no sidecar).
    $env:NERVE_WIN_BIN_DIR = "../../$($crossRelDir -replace '\\', '/')"
    $env:NERVE_UPDATE_URL = $UpdateUrl
    # electron-builder rebuilds native deps by default; node-pty was already
    # handled above and a second pass without a toolchain would fail the build.
    $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
    Invoke-Checked "electron-builder" {
        npx --no-install electron-builder --win @Targets --config electron-builder.yml
    }
}
finally {
    Pop-Location
}

# ---------------------------------------------------------------- 7. artifacts
Step "verify the packaged sidecar"
# electron-builder only warns when an `extraResources` source is missing, which
# would ship an app that cannot start a daemon; fail here instead.
$unpackedBin = Join-Path $buildDesktop "release\win-unpacked\resources\bin"
foreach ($exe in @("laji.exe", "lajid.exe", "libc++.dll", "libunwind.dll")) {
    $p = Join-Path $unpackedBin $exe
    if (-not (Test-Path $p)) { Fail "packaged app is missing $p (check NERVE_WIN_BIN_DIR in electron-builder.yml)" }
    Write-Host ("{0,-20} {1,10} bytes" -f $exe, (Get-Item $p).Length)
}

Step "collect artifacts"
$releaseSrc = Join-Path $buildDesktop "release"
$releaseDst = Join-Path $desktopDir "release\win"
New-Item -ItemType Directory -Force -Path $releaseDst | Out-Null

$patterns = @("*.exe", "*.msi", "*.blockmap", "latest.yml")
$copied = @()
foreach ($pattern in $patterns) {
    foreach ($file in Get-ChildItem -Path $releaseSrc -Filter $pattern -File -ErrorAction SilentlyContinue) {
        $dest = Join-Path $releaseDst $file.Name
        Copy-Item -Path $file.FullName -Destination $dest -Force
        $copied += Get-Item $dest
    }
}
if ($copied.Count -eq 0) { Fail "no artifacts found in $releaseSrc" }

Write-Host ""
Write-Host "artifacts in $releaseDst" -ForegroundColor Green
foreach ($file in $copied) {
    $hash = (Get-FileHash -Path $file.FullName -Algorithm SHA256).Hash
    $mb = [math]::Round($file.Length / 1MB, 2)
    Write-Host ("{0,-42} {1,10} bytes ({2} MiB)" -f $file.Name, $file.Length, $mb)
    Write-Host ("  sha256: {0}" -f $hash.ToLower())
}

Write-Host ""
Write-Host "build-windows: ok (update feed: $UpdateUrl; cursor proxy: http://${CursorProxyHost}:8787/v1)" -ForegroundColor Green
if ($nativeRc -ne 0) { Write-Host "note: built without a working node-pty; the terminal tab will show the loader error." -ForegroundColor Yellow }
exit 0
