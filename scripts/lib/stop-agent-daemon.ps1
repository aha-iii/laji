# Stop `laji` sidecars that lock cross-compile outputs under target/ or dev resources/bin.
# Dot-source from dev-windows.ps1 / build-win.ps1.
#
# Orphan `laji serve` processes accumulate when `daemon stop` only tears down the
# endpoint pid. Copy then fails because Windows keeps the exe mapped. Enumerate
# with Get-Process (not Win32_Process CIM — it hangs or returns a partial set).

function Get-LajiRuntimePaths {
    $dataDir = if ($env:LAJI_DATA_DIR) {
        $env:LAJI_DATA_DIR
    } else {
        Join-Path $env:LOCALAPPDATA "laji"
    }
    $runDir = if ($env:XDG_RUNTIME_DIR) {
        Join-Path $env:XDG_RUNTIME_DIR "laji"
    } else {
        Join-Path $dataDir "run"
    }
    @{
        DataDir      = $dataDir
        EndpointFile = Join-Path $runDir "daemon.endpoint"
        PidFile      = Join-Path $dataDir "daemon.pid"
    }
}

function Remove-NerveAgentEndpointArtifacts {
    param($RuntimePaths)
    foreach ($f in @($RuntimePaths.EndpointFile, $RuntimePaths.PidFile)) {
        if (Test-Path $f) {
            Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
        }
    }
}

function Get-LajiProcessesAtSidecarPaths {
    param([string[]]$SidecarPaths)
    $normalized = @($SidecarPaths | ForEach-Object {
        try { [IO.Path]::GetFullPath($_).ToLowerInvariant() } catch { $_.ToLowerInvariant() }
    })
    $out = @()
    Get-Process -Name "laji" -ErrorAction SilentlyContinue | ForEach-Object {
        $exe = $null
        try { $exe = $_.Path } catch { return }
        if ($null -eq $exe -or $exe -eq "") { return }
        try {
            $full = [IO.Path]::GetFullPath($exe).ToLowerInvariant()
        } catch {
            return
        }
        if ($normalized -notcontains $full) { return }
        $out += $_
    }
    return @($out)
}

function Stop-LajiProcessesAtSidecarPaths {
    param([string[]]$SidecarPaths, [string]$Reason)
    $procs = @(Get-LajiProcessesAtSidecarPaths -SidecarPaths $SidecarPaths)
    if (@($procs).Count -eq 0) { return 0 }
    $ids = @($procs | ForEach-Object { $_.Id })
    Write-Host "  force-stop $($ids.Count) laji pid(s) [$($ids -join ',')] ($Reason)" -ForegroundColor DarkYellow
    foreach ($id in $ids) {
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
    return @($ids).Count
}

function Test-FileUnlocked {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $true }
    try {
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $fs.Dispose()
        return $true
    } catch {
        return $false
    }
}

function Wait-FileUnlocked {
    param([string]$Path, [int]$TimeoutMs = 8000)
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (Test-FileUnlocked -Path $Path) { return $true }
        Start-Sleep -Milliseconds 150
    }
    return (Test-FileUnlocked -Path $Path)
}

function Stop-DevAgentDaemon {
    param([string]$DevBin, [string]$CrossDir)

    $runtimePaths = Get-LajiRuntimePaths
    $sidecarPaths = @(
        (Join-Path $DevBin "laji.exe"),
        (Join-Path $CrossDir "laji.exe")
    ) | ForEach-Object {
        try { [IO.Path]::GetFullPath($_).ToLowerInvariant() } catch { $_.ToLowerInvariant() }
    }

    # Kill every mapped laji.exe first. `laji daemon stop` only stops the
    # endpoint pid and itself opens the dest exe (keeps the lock).
    [void](Stop-LajiProcessesAtSidecarPaths -SidecarPaths $sidecarPaths -Reason "pre-copy")

    $deadline = [DateTime]::UtcNow.AddSeconds(8)
    $quietRounds = 0
    while ([DateTime]::UtcNow -lt $deadline) {
        $left = @(Get-LajiProcessesAtSidecarPaths -SidecarPaths $sidecarPaths)
        if (@($left).Count -eq 0) {
            $quietRounds++
            if ($quietRounds -ge 2) { break }
        } else {
            $quietRounds = 0
            [void](Stop-LajiProcessesAtSidecarPaths -SidecarPaths $sidecarPaths -Reason "respawn")
        }
        Start-Sleep -Milliseconds 200
    }

    $left = @(Get-LajiProcessesAtSidecarPaths -SidecarPaths $sidecarPaths)
    if (@($left).Count -gt 0) {
        [void](Stop-LajiProcessesAtSidecarPaths -SidecarPaths $sidecarPaths -Reason "deadline")
    }

    Remove-NerveAgentEndpointArtifacts -RuntimePaths $runtimePaths

    $exe = Join-Path $DevBin "laji.exe"
    if (-not (Wait-FileUnlocked -Path $exe -TimeoutMs 4000)) {
        Write-Host "  warn: $exe still locked after stop" -ForegroundColor DarkYellow
    }
}
