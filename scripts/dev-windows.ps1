# Windows dev: single Laji desktop app (laji-agent shell).
#
# Syncs sources to %LOCALAPPDATA%\laji-dev, installs win32 node_modules,
# builds vscode-extension (Laji Code sidebar webview), syncs dist into vendor +
# embedded laji-code, cross-compiles laji (WSL), then runs laji-agent.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\dev-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\dev-windows.ps1 -SkipInstall -SkipCross
#   powershell -ExecutionPolicy Bypass -File scripts\dev-windows.ps1 -SkipInstall -SkipCross -NoAutoRestart
#
# npm: npm run dev:win            (main-process edits restart Electron)
#      npm run build:win:no-restart (main-process edits rebuild dist/main only)

[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipCross,
    # Agent-driven development: keep Electron up across main-process edits. Restarting the app
    # also restarts its daemon, which fails whatever run is in flight.
    [switch]$NoAutoRestart,
    [string]$DevRoot = "",
    [string]$Registry = "https://registry.npmmirror.com"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not $env:ELECTRON_MIRROR) {
    $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$DevAppRel = "apps\laji-agent"

if ($DevRoot -eq "") {
    $DevRoot = Join-Path $env:LOCALAPPDATA "laji-dev"
}

. (Join-Path $scriptDir "lib\ensure-node-windows.ps1")

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "DEV-WINDOWS FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Invoke-Checked($what, [scriptblock]$block) {
    & $block
    if ($LASTEXITCODE -ne 0) { Fail "$what exited $LASTEXITCODE" }
}

# npm writes warnings to stderr; with $ErrorActionPreference Stop that becomes a terminating error.
function Invoke-Npm {
    param([scriptblock]$Block)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Block
        return $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevEap
    }
}

. (Join-Path $scriptDir "lib\stop-agent-daemon.ps1")
. (Join-Path $scriptDir "lib\dev-sidecar-sync.ps1")
. (Join-Path $scriptDir "lib\fix-dev-protocol-handlers.ps1")

Step "ensure Node.js (Vite 8 needs >=20.19 or >=22.12; .nvmrc in repo root)"
try {
    Ensure-NerveNode -RepoRoot $repoRoot
}
catch {
    Fail $_.Exception.Message
}

function Stop-DevElectron {
    param([string]$DevRootPath)
    $devRootNorm = try { [IO.Path]::GetFullPath($DevRootPath).ToLowerInvariant() } catch { $DevRootPath.ToLowerInvariant() }
    # Do not use Get-CimInstance Win32_Process here — WMI often hangs 30s+ on some hosts and blocks sync.
    Get-Process -Name "electron", "LajiAgent" -ErrorAction SilentlyContinue |
        Where-Object {
            try {
                $p = $_.Path
                if ($null -ne $p -and $p -ne "" -and $p.ToLowerInvariant().Contains($devRootNorm)) { return $true }
            } catch {}
            return $false
        } |
        ForEach-Object {
            Write-Host "  force-stop electron pid $($_.Id)" -ForegroundColor DarkYellow
            Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
    Start-Sleep -Milliseconds 300
}

function Assert-DevMirrorMarkdown {
    param([string]$DevRootPath, [string]$RepoRootPath)
    $checks = @(
        @{ Rel = "packages\laji-markdown-contract\src\index.ts"; Hint = "packages/laji-markdown-contract" },
        @{ Rel = "packages\laji-markdown-render\src\styles\markdown.css"; Hint = "packages/laji-markdown-render" },
        @{ Rel = "scripts\lib\laji-repo-root.mjs"; Hint = "scripts/lib/laji-repo-root.mjs" },
        @{ Rel = "apps\vscode-extension\esbuild.mjs"; Hint = "apps/vscode-extension/esbuild.mjs" }
    )
    foreach ($c in $checks) {
        $p = Join-Path $DevRootPath $c.Rel
        if (-not (Test-Path $p)) {
            Fail "dev mirror incomplete: missing $($c.Rel). Re-run dev-windows (no -SkipInstall) from $RepoRootPath; canonical source: $(Join-Path $RepoRootPath $c.Rel)"
        }
    }
}

function Repair-MarkdownPackagesInMirror {
    param([string]$DevRootPath, [string]$RepoRootPath)
    $pairs = @(
        @{ Pkg = "laji-markdown-contract"; Marker = "src\index.ts" },
        @{ Pkg = "laji-markdown-render"; Marker = "src\styles\markdown.css" }
    )
    foreach ($pair in $pairs) {
        $rel = "packages\$($pair.Pkg)"
        $dstMarker = Join-Path $DevRootPath (Join-Path $rel $pair.Marker)
        if (Test-Path $dstMarker) { continue }
        $src = Join-Path $RepoRootPath $rel
        $dst = Join-Path $DevRootPath $rel
        if (-not (Test-Path $src)) { Fail "missing canonical $src" }
        Write-Host "  repair sync $rel (incomplete in dev mirror)" -ForegroundColor DarkYellow
        if (Test-Path $dst) {
            Remove-Item -Path $dst -Recurse -Force -ErrorAction SilentlyContinue
        }
        Sync-TreeRobocopy -Src $src -Dst $dst
    }
}

function Sync-TreeRobocopy {
    param([string]$Src, [string]$Dst, [string[]]$ExtraExcludeDirs = @())

    New-Item -ItemType Directory -Force -Path $Dst | Out-Null
    $excludeDirs = @("node_modules", "dist", "release", ".vscode-test", "target") + $ExtraExcludeDirs
    $roboArgs = @($Src, $Dst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:2", "/W:2")
    foreach ($x in $excludeDirs) {
        $roboArgs += @("/XD", (Join-Path $Dst $x))
        $roboArgs += @("/XD", (Join-Path $Src $x))
    }
    $attempts = 3
    for ($i = 1; $i -le $attempts; $i++) {
        & $script:RobocopyExe @roboArgs | Out-Null
        $code = $LASTEXITCODE
        if ($code -lt 8) { return }
        if ($i -ge $attempts) { Fail "robocopy $Src -> $Dst exited $code" }
        Write-Host "  robocopy locked (exit $code); retrying ($i/$attempts)..." -ForegroundColor DarkYellow
        if ($script:DevRootForRobocopy) {
            Stop-DevElectron -DevRootPath $script:DevRootForRobocopy
            $devBin = Join-Path $script:DevRootForRobocopy "$DevAppRel\resources\bin"
            if ($script:CrossDirForRobocopy) {
                Stop-DevAgentDaemon -DevBin $devBin -CrossDir $script:CrossDirForRobocopy
            }
        }
        Start-Sleep -Seconds 1
    }
}

function Copy-DevSidecar {
    param([string]$Src, [string]$Dst, [string]$DevBin, [string]$CrossDir)
    $attempts = 6
    for ($i = 1; $i -le $attempts; $i++) {
        if (Wait-FileUnlocked -Path $Dst -TimeoutMs 2000) {
            try {
                Copy-Item -Path $Src -Destination $Dst -Force -ErrorAction Stop
                return
            } catch {
                if ($i -ge $attempts) { throw }
            }
        }
        if ($i -ge $attempts) {
            throw "Copy-Item locked: $Dst still in use after $attempts attempts"
        }
        Write-Host "  copy locked; stopping all sidecar laji.exe and retrying ($i/$attempts)..." -ForegroundColor DarkYellow
        Stop-DevAgentDaemon -DevBin $DevBin -CrossDir $CrossDir
    }
}

function Setup-CursorInferenceProxy {
    param([string]$DevRootPath, [string]$RegistryUrl)
    $proxyDir = Join-Path $DevRootPath "services\cursor-inference-proxy"
    $startScript = Join-Path $proxyDir "start.mjs"
    if (-not (Test-Path $startScript)) {
        Fail "cursor-inference-proxy missing at $startScript"
    }
    $ready = Join-Path $proxyDir "node_modules\.nerve-cursor-proxy-ready"
    if ((Test-Path $ready) -and (Test-Path (Join-Path $proxyDir "node_modules"))) {
        Write-Host "  cursor-inference-proxy dependencies already installed" -ForegroundColor DarkGray
        return
    }
    Push-Location $proxyDir
    try {
        Invoke-Checked "npm install (cursor-inference-proxy)" {
            npm install --no-audit --no-fund --registry $RegistryUrl
        }
        New-Item -ItemType File -Force -Path $ready | Out-Null
    }
    finally {
        Pop-Location
    }
}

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

Step "sync sources to $DevRoot (laji-agent shell + shared packages)"
$staleDesktop = Join-Path $DevRoot "apps\desktop"
if (Test-Path $staleDesktop) {
    Write-Host "  removing stale apps\desktop from dev mirror" -ForegroundColor DarkYellow
    Remove-Item -Path $staleDesktop -Recurse -Force -ErrorAction SilentlyContinue
}
$crossTriple = "x86_64-pc-windows-gnullvm"
$crossRelDir = "target\$crossTriple\release"
$crossDir = Join-Path $repoRoot $crossRelDir

$script:DevRootForRobocopy = $DevRoot
$script:CrossDirForRobocopy = $crossDir
# Electron locks dev mirror files during robocopy; laji does not — keep it alive so
# parallel runs survive Vite / build:win UI reload (Cursor-style: engine outlives the shell).
Stop-DevElectron -DevRootPath $DevRoot

$syncItems = @(
    @{ From = "package.json"; To = "package.json" },
    @{ From = "package-lock.json"; To = "package-lock.json" },
    @{ From = "proto"; To = "proto" },
    @{ From = "packages\laji-client-core"; To = "packages\laji-client-core" },
    @{ From = "packages\laji-bridge-client"; To = "packages\laji-bridge-client" },
    @{ From = "packages\laji-markdown-contract"; To = "packages\laji-markdown-contract" },
    @{ From = "packages\laji-markdown-render"; To = "packages\laji-markdown-render" },
    @{ From = "packages\laji-ui"; To = "packages\laji-ui" },
    @{ From = "packages\laji-workbench"; To = "packages\laji-workbench" },
    @{ From = "scripts\lib"; To = "scripts\lib" },
    @{ From = ".nvmrc"; To = ".nvmrc" },
    @{ From = "scripts\dev-windows.ps1"; To = "scripts\dev-windows.ps1" },
    @{ From = "scripts\sync-laji-logo.mjs"; To = "scripts\sync-laji-logo.mjs" },
    @{ From = "scripts\ensure-electron-binary.mjs"; To = "scripts\ensure-electron-binary.mjs" },
    @{ From = "apps\vscode-extension"; To = "apps\vscode-extension" },
    @{ From = "apps\laji-agent"; To = "apps\laji-agent"; Exclude = @("resources\bin") },
    # 桌宠的 bin/.build 是 300MB+ 的冻结产物与 PyInstaller 工作目录，不参与同步：
    # 运行用的那份已单独交付到 $DevRoot\laji-pet（见 `npm run build:pet`），把它们每轮 /MIR
    # 进镜像只会堆出多份 300MB 副本（历史上堆到过 2.2GB）。
    @{ From = "packs"; To = "packs"; Exclude = @("plugins\laji-pet\bin", "plugins\laji-pet\.build") },
    # 「下载模板」的模板源（技能包 + 专家包）。顶层 `templates/` 是产品资产：装机版经
    # extraResources 读到 `resources/templates`，开发镜像靠这一项同步进来。镜像里没有
    # 仓库的 `docs/` 树，模板一旦放回 docs 下，按钮就会在真实安装上落空。
    @{ From = "templates"; To = "templates" },
    @{ From = "tools"; To = "tools" },
    @{ From = "services\cursor-inference-proxy"; To = "services\cursor-inference-proxy" }
)

$script:RobocopyExe = Join-Path $env:SystemRoot "System32\robocopy.exe"
if (-not (Test-Path $script:RobocopyExe)) {
    $resolved = Get-Command robocopy -ErrorAction SilentlyContinue
    if (-not $resolved) { Fail "robocopy.exe not found" }
    $script:RobocopyExe = $resolved.Source
}

New-Item -ItemType Directory -Force -Path $DevRoot | Out-Null
[System.IO.File]::WriteAllText((Join-Path $DevRoot ".laji-canonical-root"), $repoRoot, (New-Object Text.UTF8Encoding $false))
foreach ($item in $syncItems) {
    $src = Join-Path $repoRoot $item.From
    $dst = Join-Path $DevRoot $item.To
    if (-not (Test-Path $src)) {
        # `Optional` items are things only the canonical repo has. The script also runs from a
        # mirror, where such a source is legitimately absent — skip instead of aborting the
        # launch, and leave the copy the repo-side run already laid down in place.
        if ($item.ContainsKey("Optional")) {
            Write-Host "  skip $($item.From) (not in this tree)" -ForegroundColor DarkGray
            continue
        }
        Fail "missing source $src"
    }
    Write-Host "  sync $($item.From)" -ForegroundColor DarkGray
    if (Test-Path -Path $src -PathType Leaf) {
        Copy-Item -Path $src -Destination $dst -Force
        continue
    }
    $extraExclude = @()
    if ($item.ContainsKey("Exclude")) { $extraExclude = @($item["Exclude"]) }
    Sync-TreeRobocopy -Src $src -Dst $dst -ExtraExcludeDirs $extraExclude
}

Repair-MarkdownPackagesInMirror -DevRootPath $DevRoot -RepoRootPath $repoRoot
Assert-DevMirrorMarkdown -DevRootPath $DevRoot -RepoRootPath $repoRoot

# laji-pet 冻结包不在这条链里重建：单独用 `npm run build:pet`
# （scripts/build-pet.ps1）—— 一次 PyInstaller --clean 要两三分钟，
# 改了 agent 壳也要陪着等。只有动过 packs/plugins/laji-pet 才需要重跑。

if (-not $SkipCross) {
    if (-not (Test-Path (Join-Path $crossDir "laji.exe"))) {
        $wsl = Join-Path $env:SystemRoot "System32\wsl.exe"
        if (-not (Test-Path $wsl)) {
            Fail "laji.exe missing and WSL not available. Run build:win once or install WSL."
        }
        Step "cross-compile laji.exe / laji_host.dll in WSL ($crossTriple)"
        $drive = $repoRoot.Substring(0, 1).ToLower()
        $wslRepo = "/mnt/$drive" + ($repoRoot.Substring(2) -replace '\\', '/')
        Invoke-Checked "wsl cross build" {
            & $wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build"
        }
    }
}
else {
    if (-not (Test-Path (Join-Path $crossDir "laji.exe"))) {
        Fail "laji.exe missing at $crossDir (run without -SkipCross first)"
    }
}

Step "copy daemon sidecars to laji-agent/resources/bin"
$devAppDir = Join-Path $DevRoot $DevAppRel
$devBin = Join-Path $devAppDir "resources\bin"
$env:LAJI_SIDECAR_BIN_DIR = $devBin
New-Item -ItemType Directory -Force -Path $devBin | Out-Null
$sidecarsNeedCopy = Test-DevSidecarsNeedCopy -DevBin $devBin -CrossDir $crossDir
if ($sidecarsNeedCopy) {
    Stop-DevAgentDaemon -DevBin $devBin -CrossDir $crossDir
    foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
        $src = Join-Path $crossDir $name
        if (-not (Test-Path $src)) { Fail "missing $src after cross build" }
        Copy-DevSidecar -Src $src -Dst (Join-Path $devBin $name) -DevBin $devBin -CrossDir $crossDir
    }
}
else {
    Write-Host "  sidecars unchanged; keeping laji running" -ForegroundColor DarkGray
}

Push-Location $DevRoot
try {
    if (-not $SkipInstall) {
        Step "npm ci (win32 dependencies, registry $Registry)"
        $ciExit = Invoke-Npm { npm ci --no-audit --no-fund --registry $Registry 2>&1 | Out-Host }
        if ($ciExit -ne 0) {
            Write-Host "  npm ci failed (exit $ciExit); retrying npm install to repair lockfile..." -ForegroundColor DarkYellow
            $installExit = Invoke-Npm { npm install --no-audit --no-fund --registry $Registry 2>&1 | Out-Host }
            if ($installExit -ne 0) { Fail "npm install exited $installExit" }
        }
    }
    elseif (-not (Test-Path (Join-Path $DevRoot "node_modules"))) {
        Fail "-SkipInstall but $DevRoot\node_modules missing; run without -SkipInstall once"
    }

    Step "ensure Electron binary (mirror: $env:ELECTRON_MIRROR)"
    $ensureElectron = Join-Path $repoRoot "scripts\ensure-electron-binary.mjs"
    if (-not (Test-Path $ensureElectron)) { Fail "missing $ensureElectron" }
    Invoke-Checked "ensure-electron-binary.mjs" { node $ensureElectron $DevRoot }
}
finally {
    Pop-Location
}

Step "build vscode-extension (Laji Code sidebar / Laji mcp webview)"
$env:LAJI_DEV_REPO = $repoRoot
Push-Location $DevRoot
try {
    Invoke-Checked "npm run build -w apps/vscode-extension" { npm run build -w apps/vscode-extension }
}
finally {
    Pop-Location
}
$extDistDev = Join-Path $DevRoot "apps\vscode-extension\dist"
$extDistRepo = Join-Path $repoRoot "apps\vscode-extension\dist"
if (-not (Test-Path (Join-Path $extDistDev "extension.js"))) {
    Fail "missing $extDistDev\extension.js after vscode-extension build"
}
New-Item -ItemType Directory -Force -Path $extDistRepo | Out-Null
Copy-Item -Path (Join-Path $extDistDev "*") -Destination $extDistRepo -Recurse -Force
Write-Host "  synced extension dist -> $extDistRepo" -ForegroundColor DarkGray

. (Join-Path $scriptDir "lib\sync-laji-extension-dist.ps1")
Sync-LajiExtensionDist -RepoRoot $repoRoot -ExtDistSrc $extDistRepo -Fail ${function:Fail}

Step "stage embedded Laji Code (vendor bundle + fresh extension dist → dev resources/laji-code)"
. (Join-Path $scriptDir "lib\stage-dev-laji-code.ps1")
Invoke-StageDevLajiCode `
    -RepoRoot $repoRoot `
    -DevAppDir $devAppDir `
    -CrossDir $crossDir `
    -Step ${function:Step} `
    -Fail ${function:Fail}
$devCodeRoot = Join-Path $devAppDir "resources\laji-code"
Sync-LajiExtensionDistToCodeTree -LajiCodeRoot $devCodeRoot -ExtDistSrc $extDistRepo

Step "setup cursor-inference-proxy (Composer backend on :8787)"
Setup-CursorInferenceProxy -DevRootPath $DevRoot -RegistryUrl $Registry

Step "npm run rebuild:native (laji-agent)"
Push-Location (Join-Path $DevRoot "apps\laji-agent")
try {
    Invoke-Checked "rebuild:native laji-agent" { npm run rebuild:native }
}
finally {
    Pop-Location
}

Step "repair dev protocol handlers (laji-agent)"
Repair-DevProtocolHandlers -DevRoot $DevRoot

Step "regenerate Laji app icon (Agent CoreX logo)"
Push-Location (Join-Path $DevRoot "apps\laji-agent")
try {
    Invoke-Checked "npm run icon" { npm run icon }
}
finally {
    Pop-Location
}

if (Test-RendererDistNeedBuild -RepoRoot $repoRoot -DevRoot $DevRoot) {
    Step "refresh renderer dist (Vite fallback CSS; fixes stale 118px turn-nav)"
    Push-Location (Join-Path $DevRoot "apps\laji-agent")
    try {
        Invoke-Checked "build:renderer laji-agent" { npm run build:renderer }
    }
    finally {
        Pop-Location
    }
    Sync-RendererDistToRepo -RepoRoot $repoRoot -DevRoot $DevRoot
    Write-Host "  synced dist/renderer -> $repoRoot\apps\laji-agent\dist\renderer" -ForegroundColor DarkGray
}
else {
    Write-Host "  renderer dist up-to-date (packaged fallback CSS)" -ForegroundColor DarkGray
}

# nvm4w is a machine-wide switch: sibling scripts (scripts\vscode\* run `nvm use 20.18.0`)
# and any other open terminal flip the active Node for everyone. The bootstrap check at the
# top of this script only proves Node was fine when the run started — these steps take
# minutes, so re-assert right before launch or the final `npm run dev` can land on a Node
# that Vite 8 rejects ("Node v20.18.0 is too old for Vite 8"). Idempotent: no-op when the
# active Node is already compatible.
Step "re-assert Node.js (nvm4w may have been flipped by a sibling run)"
try {
    Ensure-NerveNode -RepoRoot $repoRoot
}
catch {
    Fail $_.Exception.Message
}

Step "start Laji desktop app (laji-agent :5174)"
Write-Host "Dev root: $DevRoot" -ForegroundColor DarkGray
Write-Host "  Workbench: right panel (files / terminal / tree) in the same window" -ForegroundColor DarkGray
Write-Host "  Optional workbench-only preview: npm run dev:workbench -w laji-editor" -ForegroundColor DarkGray
$env:LAJI_DEV_REPO = $repoRoot
# The app runs out of the $DevRoot mirror robocopy'd above, so repo edits never reach
# Vite/Electron by themselves. Handing dev.mjs the canonical root lets it bridge the two
# while the app stays up: renderer/laji-ui edits → mirror → Vite HMR; main/shared edits →
# mirror → esbuild + Electron restart. Without this every tweak costs a full build:win run.
$env:LAJI_REPO_ROOT = $repoRoot
if ($NoAutoRestart) {
    # dev.mjs rebuilds dist/main but leaves the running Electron alone; relaunch by hand to apply.
    $env:LAJI_DEV_AUTO_RESTART = "0"
    Write-Host "  main-process edits: rebuild only (no Electron restart)" -ForegroundColor DarkYellow
}
$env:LAJI_DEV_SHELL = "1"
if (-not $env:LAJI_SKIP_STARTUP_GATE) {
    $env:LAJI_SKIP_STARTUP_GATE = "1"
}
# Code mirror stays under laji-dev; engine state shares packaged path (one laji / endpoint).
$sharedData = Join-Path $env:LOCALAPPDATA "laji"
$env:LAJI_DATA_DIR = $sharedData
$env:LAJI_CONFIG_DIR = $sharedData
if (-not $env:LAJI_MODEL_INTERACTION_LOG) {
    $env:LAJI_MODEL_INTERACTION_LOG = "1"
}
$env:NERVE_DEV_ROOT = $DevRoot
# Dev default: child `laji serve` (stable, isolated). Set LAJI_IN_PROCESS=1 to test embedded DLL.
if (-not $env:LAJI_IN_PROCESS) {
    $env:LAJI_IN_PROCESS = "0"
}
# Engine boot (MCP, migrations, cold sidecar) may exceed 30s; dev splash waits up to 5 min.
if (-not $env:NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS) {
    $env:NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS = "300000"
}
Write-Host "Engine data: $sharedData (shared with packaged LajiAgent)" -ForegroundColor DarkGray
Write-Host "Engine mode: laji serve child (LAJI_IN_PROCESS=0; set 1 to test in-process DLL)" -ForegroundColor DarkGray

Push-Location $DevRoot
try {
    Invoke-Checked "npm run dev -w laji-agent" { npm run dev -w laji-agent }
}
finally {
    Pop-Location
}
