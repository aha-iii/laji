# Shared sidecar hash checks for dev-windows.ps1 / build-win.ps1.
# Dot-source from repo scripts; keeps laji alive when binaries are unchanged.

function Test-DevSidecarsNeedCopy {
    param([string]$DevBin, [string]$CrossDir)
    foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
        $src = Join-Path $CrossDir $name
        $dst = Join-Path $DevBin $name
        if (-not (Test-Path $src)) { continue }
        if (-not (Test-Path $dst)) { return $true }
        $srcHash = (Get-FileHash $src -Algorithm SHA256).Hash
        $dstHash = (Get-FileHash $dst -Algorithm SHA256).Hash
        if ($srcHash -ne $dstHash) { return $true }
    }
    return $false
}

function Test-CrossSidecarsNeedBuild {
    param([string]$CrossDir, [string]$RepoRoot)
    foreach ($name in @("laji.exe", "laji_host.dll")) {
        $p = Join-Path $CrossDir $name
        if (-not (Test-Path $p)) { return $true }
    }
    $daemonExe = Join-Path $CrossDir "laji.exe"
    $exeTime = (Get-Item $daemonExe).LastWriteTimeUtc
    # Sidecars = laji.exe + laji_host.dll. Watch every crate src: a miss (e.g. laji-subagent)
    # leaves the old daemon running after `npm run build:win`.
    $watchDirs = @(
        (Join-Path $RepoRoot "apps\laji\src")
    )
    # The embedded UIA helper lives outside src, alongside the macOS Swift helper.
    foreach ($file in @("windows.cs", "windows-glow.cs", "windows-host.ps1")) {
        $source = Join-Path $RepoRoot "crates\laji-tools\computer_use\$file"
        if ((Get-Item -LiteralPath $source -ErrorAction SilentlyContinue).LastWriteTimeUtc -gt $exeTime) {
            return $true
        }
    }
    $cratesRoot = Join-Path $RepoRoot "crates"
    if (Test-Path $cratesRoot) {
        $watchDirs += Get-ChildItem -Path $cratesRoot -Directory -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName "src" }
    }
    foreach ($dir in $watchDirs) {
        if (-not (Test-Path $dir)) { continue }
        $latest = Get-ChildItem -Path $dir -Recurse -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
        if ($latest -and $latest.LastWriteTimeUtc -gt $exeTime) {
            return $true
        }
    }
    return $false
}

# Packaged renderer fallback (dist/renderer) must track laji-ui + app.css; stale dist still
# ships min(118px) turn-nav rules from older builds.
function Test-RendererDistNeedBuild {
    param(
        [string]$RepoRoot,
        [string]$DevRoot
    )
    $distDir = Join-Path $DevRoot "apps\laji-agent\dist\renderer"
    $distCss = Get-ChildItem (Join-Path $distDir "assets\editor-shell-*.css") -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if (-not $distCss) { return $true }
    if (Select-String -Path $distCss.FullName -Pattern 'min\(118px' -Quiet) { return $true }
    if (-not (Select-String -Path $distCss.FullName -Pattern 'workspace-symmetric' -Quiet)) { return $true }
    $sources = @(
        (Join-Path $RepoRoot "apps\laji-agent\vite.config.mts"),
        (Join-Path $RepoRoot "packages\laji-ui\src\styles.css"),
        (Join-Path $RepoRoot "packages\laji-markdown-render\src\styles\markdown.css"),
        (Join-Path $RepoRoot "packages\laji-ui\src\ui-styles.css"),
        (Join-Path $RepoRoot "apps\laji-agent\src\renderer\app.css"),
        (Join-Path $RepoRoot "apps\laji-agent\src\renderer\editor-shell.css"),
        (Join-Path $RepoRoot "apps\laji-agent\src\renderer\theme.css"),
        (Join-Path $RepoRoot "apps\laji-agent\src\renderer\main.tsx")
    )
    foreach ($s in $sources) {
        if (-not (Test-Path $s)) { continue }
        if ((Get-Item $s).LastWriteTimeUtc -gt $distCss.LastWriteTimeUtc) { return $true }
    }
    # 组件源码也要盯：以前只看 CSS，改 `.tsx`（Conversation / ActivityStreamFeed …）不会触发
    # 镜像 renderer 重建，于是出现「改了代码、app 里没变」的假故障（无终端时很难自己发现）。
    $srcDirs = @(
        (Join-Path $RepoRoot "packages\laji-ui\src"),
        (Join-Path $RepoRoot "packages\laji-client-core\src"),
        (Join-Path $RepoRoot "apps\laji-agent\src\renderer")
    )
    foreach ($dir in $srcDirs) {
        if (-not (Test-Path $dir)) { continue }
        $newest = Get-ChildItem -Path $dir -Recurse -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
        if ($newest -and $newest.LastWriteTimeUtc -gt $distCss.LastWriteTimeUtc) { return $true }
    }
    return $false
}

function Stop-RendererDistLockingProcesses {
    param(
        [string]$RepoRoot,
        [string]$DevRoot
    )
    $roots = @($RepoRoot, $DevRoot) | ForEach-Object {
        try { [IO.Path]::GetFullPath($_).ToLowerInvariant() } catch { $_.ToLowerInvariant() }
    }
    Get-Process -Name "electron", "Laji", "LajiAgent" -ErrorAction SilentlyContinue |
        Where-Object {
            try {
                $p = $_.Path
                if ($null -eq $p -or $p -eq "") { return $false }
                $pl = $p.ToLowerInvariant()
                foreach ($r in $roots) {
                    if ($pl.Contains($r)) { return $true }
                }
            } catch {}
            return $false
        } |
        ForEach-Object {
            Write-Host "  stop process locking renderer dist: $($_.ProcessName) pid $($_.Id)" -ForegroundColor DarkYellow
            Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
    Start-Sleep -Milliseconds 400
}

function Sync-RendererDistToRepo {
    param(
        [string]$RepoRoot,
        [string]$DevRoot
    )
    $src = Join-Path $DevRoot "apps\laji-agent\dist\renderer"
    $dst = Join-Path $RepoRoot "apps\laji-agent\dist\renderer"
    if (-not (Test-Path $src)) { return }
    New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
    $robo = Join-Path $env:SystemRoot "System32\robocopy.exe"
    if (-not (Test-Path $robo)) {
        $resolved = Get-Command robocopy -ErrorAction SilentlyContinue
        if (-not $resolved) { throw "robocopy.exe not found" }
        $robo = $resolved.Source
    }
    # Robocopy: 0-7 = success; bit 8 = copy failures (locked files, ENOSPC, etc.).
    $attempts = 4
    for ($i = 1; $i -le $attempts; $i++) {
        & $robo $src $dst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:2 | Out-Null
        $code = $LASTEXITCODE
        if ($code -lt 8) { return }
        if ($i -lt $attempts) {
            Write-Host "  robocopy renderer dist -> repo exit $code; retry ($i/$attempts)..." -ForegroundColor DarkYellow
            Stop-RendererDistLockingProcesses -RepoRoot $RepoRoot -DevRoot $DevRoot
            Start-Sleep -Seconds 1
            continue
        }
        $hint = "close Laji/Electron using this repo or laji-dev, then re-run dev-windows"
        try {
            $qual = (Split-Path -Qualifier $dst).TrimEnd(":")
            if ($qual -ne "") {
                $vol = Get-Volume -DriveLetter $qual -ErrorAction SilentlyContinue
                if ($vol -and $vol.SizeRemaining -lt 512MB) {
                    $hint = "disk $qual`: low free space ($([math]::Round($vol.SizeRemaining / 1MB)) MB); free space then re-run"
                }
            }
        } catch {}
        throw "robocopy renderer dist -> repo exited $code ($hint)"
    }
}
