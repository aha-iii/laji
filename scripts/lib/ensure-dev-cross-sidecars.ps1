# Cross-compile Windows laji sidecars when stale (shared by build-win.ps1 / start-laji.ps1).
# Dot-source after stop-agent-daemon.ps1 + dev-sidecar-sync.ps1 are loaded.

function Initialize-WslDevPath {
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
}

function Get-DevCrossSidecarDir {
    param([string]$RepoRoot)
    $crossTriple = "x86_64-pc-windows-gnullvm"
    $crossRelDir = "target\$crossTriple\release"
    return @{
        CrossDir    = Join-Path $RepoRoot $crossRelDir
        CrossTriple = $crossTriple
    }
}

function Invoke-EnsureDevCrossSidecars {
    param(
        [string]$RepoRoot,
        [scriptblock]$Step,
        [scriptblock]$Fail,
        [scriptblock]$InvokeChecked,
        [switch]$StopDaemonWhenStaleCopy
    )

    Initialize-WslDevPath

    $wsl = Join-Path $env:SystemRoot "System32\wsl.exe"
    if (-not (Test-Path $wsl)) {
        & $Fail "wsl.exe not found at $wsl (needed to cross-compile laji.exe)"
    }

    $paths = Get-DevCrossSidecarDir -RepoRoot $RepoRoot
    $crossDir = $paths.CrossDir
    $crossTriple = $paths.CrossTriple
    $devBin = Join-Path $env:LOCALAPPDATA "laji-dev\apps\laji-agent\resources\bin"

    $sidecarsNeedBuild = Test-CrossSidecarsNeedBuild -CrossDir $crossDir -RepoRoot $RepoRoot
    $sidecarsNeedCopy = Test-DevSidecarsNeedCopy -DevBin $devBin -CrossDir $crossDir

    if ($sidecarsNeedBuild) {
        & $Step "stop laji before cross-compile (unlock target/*.exe)"
        Stop-DevAgentDaemon -DevBin $devBin -CrossDir $crossDir

        & $Step "cross-compile laji.exe / laji_host.dll in WSL ($crossTriple)"
        $drive = $RepoRoot.Substring(0, 1).ToLower()
        $wslRepo = "/mnt/$drive" + ($RepoRoot.Substring(2) -replace '\\', '/')
        & $InvokeChecked "wsl cross build (laji + laji)" {
            & $wsl -e bash -lc "cd '$wslRepo' && CARGO_INCREMENTAL=0 bash scripts/cross-check-windows.sh --build"
        }

        foreach ($exe in @("laji.exe", "laji_host.dll")) {
            $p = Join-Path $crossDir $exe
            if (-not (Test-Path $p)) {
                & $Fail "missing $p after cross build"
            }
        }
    }
    elseif ($sidecarsNeedCopy) {
        if ($StopDaemonWhenStaleCopy) {
            & $Step "sidecars stale in dev mirror; stop laji before copy"
            Stop-DevAgentDaemon -DevBin $devBin -CrossDir $crossDir
        }
        else {
            Write-Host "  sidecars stale in dev mirror (start-laji: skip dev-bin copy)" -ForegroundColor DarkGray
        }
    }
    else {
        Write-Host "  sidecars unchanged; keeping laji running (active runs continue)" -ForegroundColor DarkGray
    }

    return $crossDir
}
