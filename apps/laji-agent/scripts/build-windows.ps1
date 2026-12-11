# Windows installer build for the Laji Agent desktop app (NSIS + MSI).
#
# The default build is the combined installer: Laji Code (vendor\VSCode-win32-x64)
# is staged into pack\laji-code and embedded, so one installer ships both the Agent
# and the editor. Pass -NoVscode for an Agent-only build.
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
# Steps: cross-compile → sync sources → stage the install bundle from the clean
# template (`build/clean`: blank config.toml + default settings + the two Auto
# keys) → npm ci → build → rebuild node-pty for the Electron ABI →
# electron-builder --win nsis msi → copy artifacts back with sizes and SHA256.
#
# The default bundle is blank on purpose: a package handed to someone else must not
# carry this machine's installed skills / experts / plugins, MCP servers, rules,
# scheduled jobs or custom models. `-WithDevData` restores the old behaviour.
#
# Usage (Windows PowerShell, from anywhere):
#   powershell -ExecutionPolicy Bypass -File apps\laji-agent\scripts\build-windows.ps1
#     -SkipCross          reuse target\x86_64-pc-windows-gnullvm\release\*.exe
#     -SkipInstall        reuse the node_modules already in the build root
#     -Targets nsis       build a single target (default: nsis msi)
#     -NoVscode           Agent-only installer (skip the embedded Laji Code)
#     -SkipBundling       package the `dist` already in the build root instead of
#                         running `npm run build` (for hosts where vite hits ENOMEM)
#     -BuildRoot <dir>    override %LOCALAPPDATA%\laji-build
#     -UpdateUrl <url>    NERVE_UPDATE_URL (default: the disabled placeholder)
#     -Registry <url>     npm registry for the install (default: the public one,
#                         which is where package-lock.json's `resolved` URLs point;
#                         a mirror with stale metadata makes `npm ci` fail)
#     -WithDevData        bundle this machine's `User/settings.json` and
#                         %LOCALAPPDATA%\laji asset trees (skills / experts / rules)
#                         instead of the clean template. Internal use only.
#     -SettingsJson <f>   dev `User/settings.json` to take `models` from (default:
#                         auto-detect under %APPDATA%; only read with -WithDevData)
#
# Requirements: Node.js >= 20 and WSL on PATH (unless -SkipCross), plus network
# access for npm and the Electron / NSIS / WiX downloads electron-builder needs.

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipInstall,
    [switch]$SkipInternalTest,
    [switch]$WithDevData,
    [switch]$IncludeVscode,
    [switch]$IncludeVscodeMin = $true,
    [switch]$NoVscode,
    [switch]$SkipPortableZip,
    [switch]$SkipBundling,
    [string[]]$Targets = @("nsis", "msi"),
    [string]$BuildRoot = "",
    [string]$UpdateUrl = "https://www.ahatec.com.cn/laji",
    [string]$Registry = "https://registry.npmjs.org/",
    [string]$SettingsJson = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# apps/laji-agent/scripts → apps/laji-agent → apps → Laji workspace root
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$agentDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent (Split-Path -Parent $agentDir)

# Cross-compilation output; must match the target triple in scripts/cross-check-windows.sh.
$crossTriple = "x86_64-pc-windows-gnullvm"
$crossRelDir = "target\$crossTriple\release"
# Placeholder feed recognised by src/main/updater.ts, which then falls back to the built-in feed.
$placeholderUpdateUrl = "https://updates.example.invalid/laji"
# 与 src/main/updater.ts 的 DEFAULT_UPDATE_FEED 一致：地址是固定的，不靠每个调用方记得传参。
$defaultUpdateUrl = "https://www.ahatec.com.cn/laji"

# Nested `powershell -File ... -Targets nsis msi` may bind the second target to -BuildRoot (PS 5.1 quirk).
if ($BuildRoot -in @("nsis", "msi")) {
    $misBoundTarget = $BuildRoot
    if ($misBoundTarget -notin $Targets) {
        $Targets = @($Targets + @($misBoundTarget))
    }
    Write-Host "note: recovered mis-bound -BuildRoot '$misBoundTarget' into -Targets" -ForegroundColor Yellow
    $BuildRoot = ""
}
if ($BuildRoot -eq "") {
    $BuildRoot = Join-Path $env:LOCALAPPDATA "laji-build"
}
$BuildRoot = [System.IO.Path]::GetFullPath($BuildRoot)
$workspaceBuildRoot = $BuildRoot
if ($UpdateUrl -eq "") {
    $UpdateUrl = $defaultUpdateUrl
}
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
# `@(...)`: when every system dir is already on PATH the pipeline yields `$null`, and
# `Set-StrictMode -Version Latest` throws PropertyNotFoundStrict on `$null.Count`.
$missingSystemDirs = @($systemDirs | Where-Object { $dir = $_; -not ($pathEntries | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }) })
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
    Step "cross-compile laji.exe / laji_host.dll in WSL ($crossTriple)"
    $drive = $repoRoot.Substring(0, 1).ToLower()
    $wslRepo = "/mnt/$drive" + ($repoRoot.Substring(2) -replace '\\', '/')
    Invoke-Checked "wsl cross build" {
        wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build"
    }
}

foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
    $p = Join-Path $crossDir $name
    if (-not (Test-Path $p)) { Fail "missing $p (run without -SkipCross, or build it in WSL first)" }
}

# ---------------------------------------------------------------- 2. sync sources
Step "sync sources to $BuildRoot"
$syncItems = @(
    @{ From = "package.json"; To = "package.json" },
    @{ From = "package-lock.json"; To = "package-lock.json" },
    @{ From = "proto"; To = "proto" },
    @{ From = "scripts\lib"; To = "scripts\lib" },
    @{ From = "packs"; To = "packs" },
    @{ From = "packages\laji-client-core"; To = "packages\laji-client-core" },
    @{ From = "packages\laji-bridge-client"; To = "packages\laji-bridge-client" },
    @{ From = "packages\laji-markdown-contract"; To = "packages\laji-markdown-contract" },
    @{ From = "packages\laji-markdown-render"; To = "packages\laji-markdown-render" },
    @{ From = "packages\laji-ui"; To = "packages\laji-ui" },
    @{ From = "packages\laji-workbench"; To = "packages\laji-workbench" },
    # `apps/laji-agent/src/renderer/components/ExplorerTree.tsx` imports
    # `packages/vs-tree/src/react/useVsTree`; without this row the renderer build
    # fails at vite's load-fallback (ENOENT).
    @{ From = "packages\vs-tree"; To = "packages\vs-tree" },
    # `electron-builder.combined.yml` declares `from: ../../templates` (the "download
    # template" source for the templates page). Without this row the packaged app ships
    # no templates at all.
    @{ From = "templates"; To = "templates" },
    # `electron-builder.yml` declares `from: ../../samples/skin-packs/yoyo` for the
    # bundled skin pack. Without this row the source does not exist under the build
    # root and the installer ships no yoyo skin (the first launch has nothing to seed).
    @{ From = "samples\skin-packs\yoyo"; To = "samples\skin-packs\yoyo" },
    @{ From = "samples\skin-packs\glass"; To = "samples\skin-packs\glass" },
    @{ From = "apps\laji-agent"; To = "apps\laji-agent" }
)
$excludeDirs = @("node_modules", "dist", "release", ".vscode-test", "target")
# 这两个插件包合计 4.8GB（素材占满）。`electron-builder.yml` 已在 Windows 包里排
# 除它们，同步阶段再拷一份只会把构建盘吃干净（NSIS 的 7za 阶段直接 ENOSPC）。
$excludeRel = @("packs\plugins\laji-pet", "packs\plugins\aboutme-pets")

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
    $roboArgs = @($src, $dst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
    foreach ($x in $excludeDirs) { $roboArgs += @("/XD", (Join-Path $dst $x)) }
    foreach ($x in $excludeDirs) { $roboArgs += @("/XD", (Join-Path $src $x)) }
    foreach ($x in $excludeRel) { $roboArgs += @("/XD", (Join-Path $dst $x)) }
    foreach ($x in $excludeRel) { $roboArgs += @("/XD", (Join-Path $src $x)) }
    & $robocopy @roboArgs | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "robocopy $src -> $dst exited $LASTEXITCODE" }
}

$nsisHookSrc = Join-Path $repoRoot "scripts\pack\nsis-laji-agent.nsh"
$nsisHookDst = Join-Path $BuildRoot "apps\laji-agent\build\installer.nsh"
if (-not (Test-Path $nsisHookSrc)) { Fail "missing $nsisHookSrc" }
New-Item -ItemType Directory -Force -Path (Split-Path $nsisHookDst -Parent) | Out-Null
Copy-Item -Path $nsisHookSrc -Destination $nsisHookDst -Force
Write-Host "  nsis hook -> apps/laji-agent/build/installer.nsh" -ForegroundColor DarkGray

$buildCrossDir = Join-Path $BuildRoot $crossRelDir
New-Item -ItemType Directory -Force -Path $buildCrossDir | Out-Null
foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
    Copy-Item -Path (Join-Path $crossDir $name) -Destination (Join-Path $buildCrossDir $name) -Force
}

$buildAgent = Join-Path $BuildRoot "apps\laji-agent"

# ---------------------------------------------------------------- 2b. install bundle (config.toml + default settings + keys)
#
# Source of truth is the committed clean template `build\clean\`.
#   config.toml            blank: no MCP servers, no capabilities presets, no tavily
#                          key, no dev domain/rule/security values
#   default-settings.json  whitelisted UI defaults + the two OpenCode models
#   local-api-keys.json    only the NERVE_MODEL_AUTO_* credentials, merged below
# User-level asset trees (`%LOCALAPPDATA%\laji`) are emptied in step 2c, so a fresh
# install has no installed skills, experts, plugins, rules or memory.
#
# `-WithDevData` restores the previous behaviour (this box's settings.json and asset
# trees). Those builds embed one machine's content and are internal use only.
$packDir = Join-Path $buildAgent "pack\internal-test"
New-Item -ItemType Directory -Force -Path $packDir | Out-Null
$cleanDir = Join-Path $agentDir "build\clean"

if (-not (Test-Path -LiteralPath $cleanDir)) {
    Fail "missing clean install template $cleanDir"
}

# The model list lives only in `User/settings.json` (`models`), not in config.toml:
# `syncModelProfilesBlock` (src/shared/model-config-sync.ts) rewrites the
# `# >>> laji-model-profiles` block from `settings.models` on every boot. Shipping
# config.toml alone therefore lands 0 profiles on the target machine (routing still
# points at deepseek). Carry the dev models over in default-settings.json instead.
# `@(...) | Where-Object`, not `@()` + `+=`: PowerShell degrades `@() + "x"` to a bare
# string, and the `-join` below would then see one long path instead of a list.
# Only -WithDevData reads this machine's settings; the clean bundle takes the model
# list from `build\clean\default-settings.json` instead.
$devSettingsCandidates = if ($WithDevData) {
    @(
        $SettingsJson,
        (Join-Path $env:APPDATA "Laji Agent\User\settings.json"),
        (Join-Path $env:APPDATA "Laji\User\settings.json")
    ) | Where-Object { $_ -ne "" }
}
else { @() }
$devSettingsPath = $devSettingsCandidates |
    Where-Object { $_ -ne "" -and (Test-Path -LiteralPath $_) } |
    Select-Object -First 1

$defaultSettings = [ordered]@{
    onboardingDone    = $true
    defaultMode       = "auto"
    locale            = "zh-CN"
    autoStartDaemon   = $true
    showSessionNav    = $true
    showFloatToolRail = $true
    showTurnNav       = $true
}

if ($devSettingsPath) {
    # settings.json is BOM-less UTF-8 written by Node; PS 5.1 `Get-Content` defaults to ANSI
    # and would mangle a non-ASCII model name, so read it explicitly as UTF-8.
    $devDoc = [System.IO.File]::ReadAllText($devSettingsPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    # The target machine should behave like this dev box, so carry the whole settings file
    # over, dropping only what is bound to this machine:
    #   session     sessions / recent workspaces, all pointing at dev paths
    #   version     document version, written by the target itself
    #   daemonPath  absolute path of the dev `laji`; blank so the bundled sidecar wins
    # Null values are skipped too: `allowRules: null` means "not yet adopted from
    # config.toml" on the target, and writing null would defeat that first-run import.
    foreach ($prop in $devDoc.PSObject.Properties) {
        if ($prop.Name -in @("session", "version", "daemonPath")) { continue }
        if ($null -eq $prop.Value) { continue }
        $defaultSettings[$prop.Name] = $prop.Value
    }
    $defaultSettings["onboardingDone"] = $true
    $defaultSettings["daemonPath"] = ""

    $models = @()
    if ($devDoc.PSObject.Properties['models']) {
        $models = @($devDoc.models | Where-Object { $_ -ne $null })
    }
    # Only our own OpenCode profiles ship as the installer's default model set; every other entry
    # on this dev box (deepseek …) stays local, API key included.
    $models = @($models | Where-Object { $_.PSObject.Properties['presetId'] -and $_.presetId -eq 'opencode' })
    if ($models.Count -gt 0) {
        $defaultSettings['models'] = $models
        Write-Host "  default-settings.json: $($defaultSettings.Count) key(s), $($models.Count) opencode model(s) from $devSettingsPath" -ForegroundColor DarkGray
    }
    elseif (-not $SkipInternalTest) {
        Fail "$devSettingsPath has no opencode model - add one under Settings > Models before packaging"
    }
}
elseif ($WithDevData -and -not $SkipInternalTest) {
    Fail "missing dev settings.json. Looked for: $($devSettingsCandidates -join ', '). Run Laji once in dev, or pass -SettingsJson <path>"
}
elseif ($WithDevData) {
    # A clean build overwrites this file with the template just below, so this line only
    # describes the dev copy and must stay out of the clean-mode log.
    Write-Host "  default-settings.json: no models (-SkipInternalTest)" -ForegroundColor DarkGray
}

# `-Depth 10` keeps nested model entries (and future nested settings) intact.
[System.IO.File]::WriteAllText(
    (Join-Path $packDir "default-settings.json"),
    ($defaultSettings | ConvertTo-Json -Depth 10),
    (New-Object Text.UTF8Encoding $false)
)

if (-not $WithDevData) {
    # Clean bundle: the template replaces the whitelist above, so nothing from this
    # machine's settings.json (allow rules, network domains, protected paths, skin
    # selection, budget, custom models) can reach the installer.
    $tplSettings = Join-Path $cleanDir "default-settings.json"
    if (-not (Test-Path -LiteralPath $tplSettings)) { Fail "missing clean template $tplSettings" }
    Copy-Item -Path $tplSettings -Destination (Join-Path $packDir "default-settings.json") -Force
    $tplModels = @((Get-Content $tplSettings -Raw | ConvertFrom-Json).models)
    Write-Host "  default-settings.json: clean template, $($tplModels.Count) model(s)" -ForegroundColor DarkGray
}

if ($SkipInternalTest) {
    Step "stage default settings only (-SkipInternalTest; no bundled config.toml / API keys)"
    # A previous build (or -WithDevData run) leaves these behind; this mode means "ship no
    # daemon config and no credentials", so drop them instead of packaging a stale copy.
    foreach ($stale in @("config.toml", "local-api-keys.json")) {
        $stalePath = Join-Path $packDir $stale
        if (Test-Path -LiteralPath $stalePath) { Remove-Item -LiteralPath $stalePath -Force }
    }
    Write-Host "  first launch seeds minimal config.toml under %LOCALAPPDATA%\laji\" -ForegroundColor DarkGray
}
elseif ($WithDevData) {
    Step "stage dev-machine bundle (config.toml + API keys)"
    $daemonConfig = Join-Path $env:LOCALAPPDATA "laji\config.toml"
    if (-not (Test-Path $daemonConfig)) {
        Fail "missing dev daemon config $daemonConfig — run laji-agent once in dev so config.toml exists"
    }
    Copy-Item -Path $daemonConfig -Destination (Join-Path $packDir "config.toml") -Force

    # Default model set = our OpenCode profiles only. The Agent re-renders the managed block from
    # default-settings.json on every boot, so the model sections are stripped here: that keeps this
    # dev box's other profiles (deepseek …) and their API keys out of the installer, and leaves no
    # stale routing name behind. The OpenCode keys move into local-api-keys.json so a fresh install
    # can talk to the default model with no manual setup.
    #
    # A line walk rather than one marker regex: a partial sync leaves the block's END marker without
    # its BEGIN (that is the state of this dev box), so "between the markers" finds nothing.
    $bundleConfig = Join-Path $packDir "config.toml"
    $cfgLines = [System.IO.File]::ReadAllLines($bundleConfig)
    $opencodeKeys = [ordered]@{}
    $kept = New-Object System.Collections.Generic.List[string]
    $i = 0
    while ($i -lt $cfgLines.Count) {
        $line = $cfgLines[$i]
        if ($line -match '^\[\[model\.profiles\]\]') {
            $chunk = New-Object System.Collections.Generic.List[string]
            while ($i -lt $cfgLines.Count -and ($chunk.Count -eq 0 -or $cfgLines[$i] -notmatch '^\s*\[')) {
                $chunk.Add($cfgLines[$i]); $i++
            }
            $profileText = $chunk -join "`n"
            if ($profileText -match '(?m)^name = "auto-') {
                $keyEnv = [regex]::Match($profileText, '(?m)^api_key_env = "([^"]+)"').Groups[1].Value
                $keyVal = [regex]::Match($profileText, '(?m)^api_key = "([^"]+)"').Groups[1].Value
                if ($keyEnv -ne "" -and $keyVal -ne "") { $opencodeKeys[$keyEnv] = $keyVal }
            }
            continue
        }
        if ($line -match '^\[model\.routing\.by_approval_mode\]') {
            # Would route to a profile that no longer ships; the engine aborts on an unknown name.
            $i++
            while ($i -lt $cfgLines.Count -and $cfgLines[$i] -notmatch '^\s*\[') { $i++ }
            continue
        }
        if ($line -match '^#\s*(>>>|<<<)\s*laji-.*model-profiles') {
            $i++
            continue
        }
        $kept.Add($line)
        $i++
    }
    if ($opencodeKeys.Count -eq 0) {
        # Not fatal on its own: `pack/internal-test/local-api-keys.json` already carries the
        # Auto keys a fresh install needs. The merged check below is the real gate.
        Write-Host "  note: no auto-* profile in the dev config.toml — using the bundled keys" -ForegroundColor DarkGray
    }
    [System.IO.File]::WriteAllText($bundleConfig, (($kept -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
    $carried = if ($opencodeKeys.Count -gt 0) { "$($opencodeKeys.Count) auto key(s) carried over from the dev config" } else { "none in the dev config (bundled keys are used)" }
    Write-Host "  config.toml: model sections stripped; $carried" -ForegroundColor DarkGray
    Write-Host "  config.toml from $daemonConfig"

    $devKeys = Join-Path $agentDir "dev\local-api-keys.json"
    if (-not (Test-Path $devKeys)) {
        Fail "missing $devKeys — paste API keys there before packaging"
    }
    # Three sources, lowest priority first: the keys committed under `pack/internal-test` (the
    # Auto keys a fresh install needs for `auto` to work), then this dev box's `dev\` file,
    # then a key still sitting inline in the dev `config.toml`. Merge instead of Copy-Item — a
    # copy dropped the committed Auto keys, and `auto` then had no credential on the target.
    $bundleKeys = Join-Path $packDir "local-api-keys.json"
    $keyDoc = [ordered]@{}
    if (Test-Path $bundleKeys) {
        (Get-Content $bundleKeys -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $keyDoc[$_.Name] = $_.Value }
    }
    (Get-Content $devKeys -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $keyDoc[$_.Name] = $_.Value }
    foreach ($keyName in $opencodeKeys.Keys) { $keyDoc[$keyName] = $opencodeKeys[$keyName] }
    $missingKeys = @($keyDoc.Keys | Where-Object { $_ -like "NERVE_MODEL_AUTO_*" })
    if ($missingKeys.Count -eq 0 -and -not $SkipInternalTest) {
        Fail "no NERVE_MODEL_AUTO_* key in pack\internal-test\local-api-keys.json, dev\local-api-keys.json, or the dev config.toml — the auto model would install without a credential"
    }
    [System.IO.File]::WriteAllText($bundleKeys, ($keyDoc | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
    Write-Host "  local-api-keys.json: $($keyDoc.Count) key(s), $($missingKeys.Count) Auto" -ForegroundColor DarkGray
}
else {
    Step "stage clean template (config.toml + Auto keys)"
    $cfgSrc = Join-Path $cleanDir "config.toml"
    if (-not (Test-Path -LiteralPath $cfgSrc)) { Fail "missing clean template $cfgSrc" }
    Copy-Item -Path $cfgSrc -Destination (Join-Path $packDir "config.toml") -Force
    Write-Host "  config.toml: blank template (no MCP servers, presets, web-search key or dev security values)" -ForegroundColor DarkGray

    # Credentials are the one thing a clean bundle still takes from this machine: the two
    # Auto profiles are the shipped `auto` defaults, and they are useless without their
    # keys. Everything else in the key file (other providers, dev model keys) is dropped.
    $bundleKeys = Join-Path $packDir "local-api-keys.json"
    $keyDoc = [ordered]@{}
    foreach ($src in @($bundleKeys, (Join-Path $agentDir "dev\local-api-keys.json"))) {
        if (-not (Test-Path -LiteralPath $src)) { continue }
        (Get-Content $src -Raw | ConvertFrom-Json).PSObject.Properties |
            Where-Object { $_.Name -like "NERVE_MODEL_AUTO_*" } |
            ForEach-Object { $keyDoc[$_.Name] = $_.Value }
    }
    if ($keyDoc.Count -eq 0) {
        Fail "no NERVE_MODEL_AUTO_* key in pack\internal-test\local-api-keys.json or dev\local-api-keys.json — the shipped auto models would install without a credential. Use -SkipInternalTest for a build without models."
    }
    [System.IO.File]::WriteAllText($bundleKeys, ($keyDoc | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
    Write-Host "  local-api-keys.json: $($keyDoc.Count) Auto key(s) only" -ForegroundColor DarkGray
}

# Combined build is the default: one installer carrying both the Agent and Laji Code.
# `-NoVscode` drops it; `-IncludeVscode` embeds the full (unminified) editor instead.
if ($NoVscode -or $IncludeVscode) { $IncludeVscodeMin = $false }

# ---------------------------------------------------------------- 2c. laji user data (skills / experts / rules)
# Default: the bundle carries NONE of this. The staged `internal-test\laji\` is left
# empty, so a fresh install starts with no installed skills, experts, plugin data,
# rules or memory — the target machine creates its own.
#
# `-WithDevData` restores dev-machine parity: stage the user-level assets under
# `%LOCALAPPDATA%\laji` into `internal-test\laji\`, which the main process copies into the
# target's `%LOCALAPPDATA%\laji` on first launch (additive only -- see
# src/main/ensure-bundled-laji-data.ts).
#
# Deliberately NOT bundled:
#   config.toml               handled by 2b (seed + section merge)
#   state.db / index.db       sessions and index, every path in them is a dev workspace
#   run\ / daemon.pid / *.tmp runtime state
#   memory\mens0.db           local vector store, rebuildable
#   audit.jsonl / model-interactions\ / logs   dev-machine logs
#   skillhub\ / pluginhub\    catalog caches, refetched on demand
#   desktop-user-models.json  rewritten by the Agent on startup
#   plugins\ / plugins-registry.json
#                             locally installed plugin data. A plugin may carry a python
#                             .venv (gigabytes, and paths past MAX_PATH), and shipping it
#                             would pre-install plugins on the target, which must stay opt-in.
$lajiSrc = Join-Path $env:LOCALAPPDATA "laji"
$lajiDst = Join-Path $packDir "laji"
$lajiAssetDirs = @(
    "skills", "experts", "expert-assets", "expert-avatars", "expert-bin",
    "rules", "user-rules", "context-layers"
)
# `mcp-custom.json` is deliberately absent: shipping this dev machine's MCP connectors to a
# target that has none would hand someone else's servers to the user, and the seeded file
# would then look like their own. Their MCP config must stay the only source.
$lajiAssetFiles = @(
    "skills-registry.json", "experts-registry.json", "expert-bundles.json",
    "teams-registry.json", "memory.md"
)

if ($SkipInternalTest) {
    Write-Host "  laji user data: skipped (-SkipInternalTest)" -ForegroundColor DarkGray
}
elseif (-not $WithDevData) {
    Step "blank laji user data (clean install)"
    # Mirror from an empty directory: a previous -WithDevData run may have left its skills /
    # experts / rules here, and `Remove-Item -Recurse` gives up on paths past MAX_PATH.
    $emptySrc = Join-Path $env:TEMP ("laji-empty-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $emptySrc | Out-Null
    try {
        $roboBlank = @($emptySrc, $lajiDst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        & $robocopy @roboBlank | Out-Null
    }
    finally {
        Remove-Item -LiteralPath $emptySrc -Recurse -Force -ErrorAction SilentlyContinue
    }
    New-Item -ItemType Directory -Force -Path $lajiDst | Out-Null
    Write-Host "  laji user data: empty (no installed skills / experts / plugins / rules)" -ForegroundColor DarkGray
}
elseif (-not (Test-Path -LiteralPath $lajiSrc)) {
    Fail "missing dev laji data root $lajiSrc — run Laji once in dev so it exists"
}
else {
    Step "stage dev laji user data (skills / experts / rules)"
    # Empty the destination first: the staged set changes between runs, and a name dropped
    # from the lists above would otherwise linger here and still ship. Mirror from an empty
    # directory, because Remove-Item -Recurse gives up on paths past MAX_PATH.
    $emptyDir = Join-Path $env:TEMP ("laji-empty-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $emptyDir | Out-Null
    try {
        $roboWipe = @($emptyDir, $lajiDst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        & $robocopy @roboWipe | Out-Null
    }
    finally {
        Remove-Item -LiteralPath $emptyDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    New-Item -ItemType Directory -Force -Path $lajiDst | Out-Null
    # A List, not `@()` + `+=`: PowerShell degrades `@() + "x"` to a bare string and
    # `Set-StrictMode -Version Latest` then throws PropertyNotFoundStrict on `.Count`.
    $lajiStaged = New-Object System.Collections.Generic.List[string]
    foreach ($name in $lajiAssetDirs) {
        $from = Join-Path $lajiSrc $name
        if (-not (Test-Path -LiteralPath $from)) { continue }
        $roboAsset = @($from, (Join-Path $lajiDst $name), "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        & $robocopy @roboAsset | Out-Null
        if ($LASTEXITCODE -ge 8) { Fail "robocopy $from exited $LASTEXITCODE" }
        $lajiStaged.Add("$name/")
    }
    foreach ($name in $lajiAssetFiles) {
        $from = Join-Path $lajiSrc $name
        if (-not (Test-Path -LiteralPath $from)) { continue }
        Copy-Item -LiteralPath $from -Destination (Join-Path $lajiDst $name) -Force
        $lajiStaged.Add($name)
    }
    if ($lajiStaged.Count -eq 0) {
        Fail "no laji user data under $lajiSrc to bundle (expected at least one of: $($lajiAssetDirs -join ', '))"
    }
    Write-Host "  laji user data staged: $($lajiStaged -join ', ')" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 2d. embedded Laji Code (optional)
if ($IncludeVscodeMin) {
    Step "stage minified Laji Code (vendor/VSCode-win32-x64 → pack/laji-code)"
    $codeSrc = Join-Path $repoRoot "vendor\VSCode-win32-x64"
    $productJson = Join-Path $codeSrc "resources\app\product.json"
    if (-not (Test-Path $productJson)) {
        Fail "missing $productJson — run: npm run pack:code (or dist-windows.ps1) first"
    }
    $codeExe = Get-ChildItem -Path $codeSrc -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $codeExe) { Fail "no *.exe in $codeSrc" }
    $vscodePack = Join-Path $buildAgent "pack\laji-code"
    if (Test-Path $vscodePack) { Remove-Item $vscodePack -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $vscodePack | Out-Null
    $roboCode = @($codeSrc, $vscodePack, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
    & $robocopy @roboCode | Out-Null
    if ($LASTEXITCODE -ge 16) { Fail "robocopy laji-code exited $LASTEXITCODE" }
    if (-not (Test-Path (Join-Path $vscodePack "resources\app\product.json"))) {
        Fail "laji-code staging incomplete"
    }
    # Mirror sidecar + internal-test so embedded Code finds laji without Agent env injection.
    $embeddedBin = Join-Path $vscodePack "resources\bin"
    New-Item -ItemType Directory -Force -Path $embeddedBin | Out-Null
    foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
        Copy-Item -Path (Join-Path $crossDir $name) -Destination (Join-Path $embeddedBin $name) -Force
    }
    $embeddedTest = Join-Path $vscodePack "resources\internal-test"
    if (Test-Path $packDir) {
        # robocopy, not Copy-Item -Recurse: the staged tree can hold user files deeper than
        # MAX_PATH, and Copy-Item aborts the entire copy on the first one it cannot open.
        $roboEmbedded = @($packDir, $embeddedTest, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        & $robocopy @roboEmbedded | Out-Null
        if ($LASTEXITCODE -ge 8) { Fail "robocopy internal-test -> embedded Code exited $LASTEXITCODE" }
    }
    if ($SkipInternalTest) {
        Write-Host "  embedded Code: default-settings only (no bundled keys/config)" -ForegroundColor DarkGray
    }
    Write-Host "  laji-code staged ($($codeExe.Name); sidecar bin + internal-test mirrored)"
}
elseif ($IncludeVscode) {
    Step "stage laji-vscode bundle (vendor/vscode → pack/laji-vscode)"
    $vscodeSrc = Join-Path $repoRoot "vendor\vscode"
    $mainJs = Join-Path $vscodeSrc "out\main.js"
    if (-not (Test-Path $mainJs)) {
        Fail "vendor/vscode not compiled — run: powershell -ExecutionPolicy Bypass -File scripts\vscode\build-windows.ps1"
    }
    $electronDir = Join-Path $vscodeSrc ".build\electron"
    $electronExe = Get-ChildItem -Path $electronDir -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $electronExe) {
        Fail "vendor/vscode Electron shell missing — in vendor/vscode run: npm run electron"
    }
    $ensureExt = Join-Path $repoRoot "scripts\vscode\ensure-builtin-extension.ps1"
    if (-not (Test-Path $ensureExt)) { Fail "missing $ensureExt" }
    $windowsPs = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    Invoke-Checked "ensure-builtin-extension" {
        & $windowsPs -NoProfile -ExecutionPolicy Bypass -File $ensureExt
    }
    $vscodePack = Join-Path $buildAgent "pack\laji-vscode"
    New-Item -ItemType Directory -Force -Path $vscodePack | Out-Null
    $vscodeExclude = @(".git", "node_modules\.cache", ".vscode-test")
    $roboVscode = @($vscodeSrc, $vscodePack, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
    foreach ($x in $vscodeExclude) { $roboVscode += @("/XD", (Join-Path $vscodeSrc $x)) }
    & $robocopy @roboVscode | Out-Null
    # robocopy: 0–7 = copied (bit flags); 8+ may include locked temp files — verify main.js instead.
    if ($LASTEXITCODE -ge 16) { Fail "robocopy laji-vscode exited $LASTEXITCODE" }
    if (-not (Test-Path (Join-Path $vscodePack "out\main.js"))) {
        Fail "laji-vscode staging incomplete (out/main.js missing after robocopy exit $LASTEXITCODE)"
    }
    Write-Host "  laji-vscode staged (robocopy exit $LASTEXITCODE; electron=$($electronExe.Name))"
}
else {
    Write-Host "laji-vscode: not embedded (use pack-laji-vscode-zip.ps1 + extract to %LOCALAPPDATA%\\Laji\\laji-vscode)" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 3. npm ci
Push-Location $BuildRoot
try {
    if (-not $SkipInstall) {
        Step "npm ci (win32 dependencies, npm workspaces root, registry $Registry)"
        Invoke-Checked "npm ci" { npm ci --no-audit --no-fund --registry $Registry }
        # npm ci on Windows often skips rolldown's optional platform binding; vite then fails at build time.
        Step "install @rolldown/binding-win32-x64-msvc (vite native binding)"
        Invoke-Checked "rolldown win32 binding" {
            npm install @rolldown/binding-win32-x64-msvc --no-save --no-audit --no-fund
        }
    }
    else {
        if (-not (Test-Path (Join-Path $BuildRoot "node_modules"))) { Fail "-SkipInstall was given but $BuildRoot\node_modules does not exist" }
        Write-Host "skipping npm ci (reusing $BuildRoot\node_modules)"
    }
}
finally {
    Pop-Location
}

$nativeRc = 0
Push-Location $buildAgent
try {
    if ($SkipBundling) {
        if (-not (Test-Path (Join-Path $buildAgent "dist\main\index.cjs"))) {
            Fail "-SkipBundling was given but $buildAgent\dist is not built"
        }
        Write-Host "skipping npm run build (reusing $buildAgent\dist)" -ForegroundColor Yellow
    }
    else {
        Step "npm run build (esbuild main/preload/smoke + vite renderer)"
        Invoke-Checked "npm run build" { npm run build }
    }

    Step "npm run icon (build/icon.png + build/icon.ico)"
    Invoke-Checked "npm run icon" { npm run icon }

    Step "npm run rebuild:native (node-pty for the Electron ABI)"
    npm run rebuild:native
    $nativeRc = $LASTEXITCODE
    if ($nativeRc -ne 0) {
        Write-Host "WARNING: node-pty rebuild failed ($nativeRc); the integrated terminal will be unavailable in this build." -ForegroundColor Yellow
    }

    # app-builder-lib blockmap uses require(); @noble/hashes v2+ is ESM-only and breaks electron-builder.
    Step "pin @noble/hashes@1.8.0 for electron-builder"
    Push-Location $workspaceBuildRoot
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & npm install @noble/hashes@1.8.0 --no-save --no-audit --no-fund *>$null
        if ($LASTEXITCODE -ne 0) { Fail "npm install @noble/hashes@1.8.0 exited $LASTEXITCODE" }
        # app-builder-lib nests its own @noble/hashes@2 (ESM); drop it so blockmap resolves the root CJS copy.
        $nestedNoble = Join-Path $workspaceBuildRoot "node_modules\app-builder-lib\node_modules\@noble\hashes"
        if (Test-Path $nestedNoble) {
            Remove-Item $nestedNoble -Recurse -Force -ErrorAction SilentlyContinue
        }
    } finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }

    Step "electron-builder --win $($Targets -join ' ')"
    $releaseDir = Join-Path $buildAgent "release"
    if (Test-Path $releaseDir) {
        Remove-Item $releaseDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    $env:NERVE_WIN_BIN_DIR = "../../$($crossRelDir -replace '\\', '/')"
    $env:NERVE_UPDATE_URL = $UpdateUrl
    $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
    # Avoid long GitHub downloads for NSIS/winCodeSign on slow networks (npmmirror fallback).
    if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
        $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
    }
    if (-not $env:ELECTRON_BUILDER_COMPRESSION_LEVEL) {
        $env:ELECTRON_BUILDER_COMPRESSION_LEVEL = "5"
    }
    $ebConfig = "electron-builder.yml"
    if ($IncludeVscodeMin) { $ebConfig = "electron-builder.combined.yml" }
    Step "electron-builder config: $ebConfig"
    Invoke-Checked "electron-builder" {
        npx --no-install electron-builder --win @Targets --config $ebConfig
    }
}
finally {
    Pop-Location
}

# ---------------------------------------------------------------- 7. artifacts
Step "verify the packaged sidecar and internal-test bundle"
$unpackedRes = Join-Path $buildAgent "release\win-unpacked\resources"
$unpackedBin = Join-Path $unpackedRes "bin"
foreach ($exe in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
    $p = Join-Path $unpackedBin $exe
    if (-not (Test-Path $p)) { Fail "packaged app is missing $p (check NERVE_WIN_BIN_DIR in electron-builder.yml)" }
    Write-Host ("{0,-20} {1,10} bytes" -f $exe, (Get-Item $p).Length)
}
# 托盘 / 窗口图标：nativeImage 读不了 asar 内部路径，图标只能靠 extraResources 落成
# resources\icon.png，而这一行的源文件是 `npm run icon` 的生成物 —— 缺了 electron-builder
# 只会告警跳过，装机后就是右下角一个空白格（没有日志，2.0.9 就是这样发出去的）。
$trayIcon = Join-Path $unpackedRes "icon.png"
if (-not (Test-Path $trayIcon)) {
    Fail "packaged app is missing resources\icon.png - the tray icon renders as a blank slot (check the icon row in electron-builder.yml and that npm run icon wrote build/icon.png)"
}
Write-Host ("icon.png {0,22} bytes" -f (Get-Item $trayIcon).Length)
# 没有 app-update.yml 的包永远不会提醒更新：electron-updater 拿不到 feed，主进程
# init() 直接 disabled，用户只能手动重装（2.0.1 就是这样发出去的）。在这里拦下。
$feedFile = Join-Path $unpackedRes "app-update.yml"
if (-not (Test-Path $feedFile)) {
    Fail "packaged app is missing resources\app-update.yml - this build cannot self-update (pass -UpdateUrl https://www.ahatec.com.cn/laji)"
}
$feedLine = Select-String -Path $feedFile -Pattern '^\s*url:\s*(.+)$' | Select-Object -First 1
$feedUrl = if ($feedLine) { $feedLine.Matches[0].Groups[1].Value.Trim() } else { "" }
if ($feedUrl -eq "") {
    Fail "resources\app-update.yml has no url: key - the packaged app cannot reach an update feed (check NERVE_UPDATE_URL)"
}
if ($feedUrl -like "*example.invalid*") {
    Write-Host "WARNING: app-update.yml points at the placeholder feed ($feedUrl) - this build will show 'Updates unavailable'." -ForegroundColor Yellow
}
Write-Host ("app-update.yml: {0}" -f $feedUrl)
$internalTestFiles = @("default-settings.json")
if (-not $SkipInternalTest) {
    $internalTestFiles = @("config.toml", "local-api-keys.json") + $internalTestFiles
}
foreach ($name in $internalTestFiles) {
    $p = Join-Path $unpackedRes "internal-test\$name"
    if (-not (Test-Path $p)) { Fail "packaged app is missing $p (internal-test bundle not staged)" }
    Write-Host ("internal-test/{0}" -f $name)
}
if (-not $SkipInternalTest) {
    $p = Join-Path $unpackedRes "internal-test\laji"
    $lajiItemCount = if (Test-Path $p) { (Get-ChildItem -LiteralPath $p -Force | Measure-Object).Count } else { 0 }
    if ($WithDevData) {
        if ($lajiItemCount -eq 0) { Fail "packaged app carries no dev laji user data (expected with -WithDevData)" }
        Write-Host ("internal-test/laji ({0} item(s), dev assets)" -f $lajiItemCount)
    }
    elseif ($lajiItemCount -ne 0) {
        # 已经装上的技能 / 专家 / 规则 / 记忆不应该跟着安装包走。
        Fail "internal-test/laji carries $lajiItemCount item(s) — a clean build must ship no installed skills / experts / rules (delete $p and rebuild)"
    }
    else {
        Write-Host "internal-test/laji: empty (clean install)" -ForegroundColor DarkGray
    }
}
if (-not $WithDevData -and -not $SkipInternalTest) {
    # 干净包的模型清单为空：模型由 internal-test/config.toml 的 [[model.profiles]] 承载，
    # settings.models 只在运行时渲染托管块（applyBundledDefaultSettings 会把它整个剔掉）。
    # 这里只拦自定义模型漏进来。
    $dsPath = Join-Path $unpackedRes "internal-test\default-settings.json"
    $bundledModels = @((Get-Content $dsPath -Raw | ConvertFrom-Json).models)
    $customModels = @($bundledModels | Where-Object { $_.presetId -ne "opencode" })
    if ($customModels.Count -ne 0) { Fail "clean build ships $($customModels.Count) non-OpenCode model(s) — custom models must not ship" }
    if ($bundledModels.Count -eq 0) {
        Write-Host "default-settings.json: no model entries (config.toml owns the model list)" -ForegroundColor DarkGray
    }
    else {
        Write-Host ("default-settings.json: {0} legacy OpenCode model(s), no custom models" -f $bundledModels.Count)
    }
}
if ($SkipInternalTest) {
    Write-Host "internal-test: external-friendly (no bundled config.toml / keys)" -ForegroundColor DarkGray
}
# Same source as the syncItems row above: `electron-builder.combined.yml` declares
# `from: ../../templates`, which only exists once that row copies it into the build root.
# Fail here instead of silently shipping a build whose template pages are empty.
$templatesRes = Join-Path $unpackedRes "templates"
if (-not (Test-Path (Join-Path $templatesRes "skill-packs"))) {
    Fail "packaged app is missing $templatesRes\skill-packs (add a templates row to the syncItems list, then check electron-builder.combined.yml)"
}
Write-Host ("templates ({0} item(s))" -f (Get-ChildItem -LiteralPath $templatesRes | Measure-Object).Count)
if ($IncludeVscodeMin) {
    $embeddedCode = Join-Path $unpackedRes "laji-code\resources\app\product.json"
    if (-not (Test-Path $embeddedCode)) { Fail "packaged app is missing embedded laji-code (check electron-builder.combined.yml)" }
    Write-Host "embedded laji-code: ok"
}

$releaseDst = Join-Path $agentDir "release\win"
New-Item -ItemType Directory -Force -Path $releaseDst | Out-Null
# Defined outside the guard below: the collect step reports this path even when the zip is
# skipped, and Set-StrictMode would throw on an unset variable.
$portableZip = Join-Path $releaseDst 'LajiAgent-portable.zip'
if (-not $SkipPortableZip) {
    Step "portable zip (NSIS fallback when Temp/AV blocks WinShell.dll)"
    $unpackedDir = Join-Path $buildAgent "release\win-unpacked"
    if (Test-Path $unpackedDir) {
        if (Test-Path $portableZip) { Remove-Item $portableZip -Force -ErrorAction SilentlyContinue }
        Compress-Archive -Path $unpackedDir -DestinationPath $portableZip -CompressionLevel Optimal
        Write-Host "  $portableZip" -ForegroundColor DarkGray
    }
}
else {
    Write-Host "portable zip: skipped (-SkipPortableZip)" -ForegroundColor DarkGray
}

Step "collect artifacts"
$releaseSrc = Join-Path $buildAgent "release"

$patterns = @("*.exe", "*.msi", "*.blockmap", "latest.yml", "*.zip")
$copied = @()
foreach ($pattern in $patterns) {
    foreach ($file in Get-ChildItem -Path $releaseSrc -Filter $pattern -File -ErrorAction SilentlyContinue) {
        $dest = Join-Path $releaseDst $file.Name
        Copy-Item -Path $file.FullName -Destination $dest -Force
        # `@($copied) +` keeps this an array: `@() + <single item>` degrades to the item
        # itself, and StrictMode then throws on `.Count` below.
        $copied = @($copied) + @(Get-Item $dest)
    }
}
if (Test-Path $portableZip) {
    $copied = @($copied) + @(Get-Item $portableZip)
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
Write-Host "build-windows: ok (update feed: $UpdateUrl)" -ForegroundColor Green
if ($SkipInternalTest) {
    Write-Host "NOTE: external-friendly build (no bundled config.toml / API keys)." -ForegroundColor Green
}
elseif ($WithDevData) {
    Write-Host "NOTE: this build embeds this machine's settings + user data (-WithDevData) — internal use only." -ForegroundColor Yellow
}
else {
    Write-Host "NOTE: clean build — two OpenCode models + their keys only, no installed user data." -ForegroundColor Green
}
if ($nativeRc -ne 0) { Write-Host "note: built without a working node-pty; the terminal tab will show the loader error." -ForegroundColor Yellow }
exit 0
