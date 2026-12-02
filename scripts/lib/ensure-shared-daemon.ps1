# Ensure the shared dev engine (%LOCALAPPDATA%\laji) is running before Laji Code starts.
# Same data dir as laji-agent dev-windows.ps1 / packaged Agent.

function Initialize-SharedLajiDataEnv {
    $sharedData = Join-Path $env:LOCALAPPDATA "laji"
    $env:LAJI_DATA_DIR = $sharedData
    $env:LAJI_CONFIG_DIR = $sharedData
    return $sharedData
}

function Invoke-LajiCli {
    param(
        [string]$LajiExe,
        [string[]]$CliArgs
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $lines = & $LajiExe @CliArgs 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message }
            else { [string]$_ }
        }
        return @{
            ExitCode = $LASTEXITCODE
            Output   = ($lines -join "`n")
        }
    }
    finally {
        $ErrorActionPreference = $prev
    }
}

function Test-SharedDaemonRunning {
    param([string]$LajiExe)
    $ping = Invoke-LajiCli -LajiExe $LajiExe -CliArgs @("ping")
    if ($ping.ExitCode -ne 0) { return $false }
    return $ping.Output -match "endpoint="
}

function Invoke-EnsureSharedDaemonRunning {
    param(
        [string]$LajiExe,
        [scriptblock]$Step,
        [scriptblock]$Fail
    )

    if (-not (Test-Path -LiteralPath $LajiExe)) {
        & $Fail "missing $LajiExe (cross-compile failed or WSL unavailable)"
    }

    $dataDir = Initialize-SharedLajiDataEnv
    $env:LAJI_DAEMON_PATH = $LajiExe
    $env:LAJI_SIDECAR_BIN = Split-Path -Parent $LajiExe

    if (Test-SharedDaemonRunning -LajiExe $LajiExe) {
        Write-Host "  shared engine already running ($dataDir)" -ForegroundColor DarkGray
        return
    }

    & $Step "start shared engine (laji daemon start)"
    $start = Invoke-LajiCli -LajiExe $LajiExe -CliArgs @("daemon", "start")
    Write-Host $start.Output
    if ($start.ExitCode -ne 0) {
        & $Fail "laji daemon start exited $($start.ExitCode)"
    }
    if (-not (Test-SharedDaemonRunning -LajiExe $LajiExe)) {
        & $Fail "engine started but ping failed (check Output -> Laji / $dataDir)"
    }
    Write-Host "  engine ready ($dataDir)" -ForegroundColor DarkGray
}
