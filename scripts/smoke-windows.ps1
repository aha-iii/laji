# Windows 原生冒烟：构建（可选）→ daemon start → daemon status → ping → tools → runs list → daemon stop。
#
# 与 scripts/smoke-daemon.sh 不同，本脚本在 Windows 宿主 PowerShell 内直接运行原生 exe，
# 用于验证 TCP + token 传输与 Windows 进程管理；所有状态写入临时目录，不触碰 %LOCALAPPDATA%\laji。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1              # 用 cargo 构建 release 后运行
#   powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1 -NoBuild     # 使用已存在的二进制
#   powershell -ExecutionPolicy Bypass -File scripts\smoke-windows.ps1 -BinDir <dir> # 指定 laji.exe 所在目录
#                                                                                    #（例如 WSL 交叉构建产物 target\x86_64-pc-windows-gnullvm\release）
param(
    [switch]$NoBuild,
    [string]$BinDir = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

function Fail($msg) { Write-Error "SMOKE-WINDOWS FAIL: $msg"; exit 1 }
function Step($msg) { Write-Host ""; Write-Host "==> $msg" }

if ($BinDir -eq "") {
    if (-not $NoBuild) {
        Step "cargo build --release -p laji -p laji-host"
        cargo build --release -p laji -p laji-host
        if ($LASTEXITCODE -ne 0) { Fail "cargo build failed ($LASTEXITCODE)" }
    }
    $BinDir = Join-Path $root "target\release"
}
$cli = Join-Path $BinDir "laji.exe"
if (-not (Test-Path $cli)) { Fail "missing $cli" }

$tmp = Join-Path $env:TEMP ("nerve-smoke-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
$env:LAJI_DATA_DIR = Join-Path $tmp "data"
$env:LAJI_CONFIG_DIR = Join-Path $tmp "config"
Remove-Item Env:XDG_RUNTIME_DIR -ErrorAction SilentlyContinue
Remove-Item Env:LAJI_TOKEN -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $env:LAJI_CONFIG_DIR | Out-Null
$epf = Join-Path $env:LAJI_DATA_DIR "run\daemon.endpoint"

# 默认 listen = auto → Windows 上为 tcp；index 关闭以加快启动。
@"
[daemon]
listen = "auto"
audit_log = false

[index]
enabled = false
"@ | Set-Content -Path (Join-Path $env:LAJI_CONFIG_DIR "config.toml") -Encoding UTF8

# 原生程序的 stderr 在 `2>&1` 下会变成 ErrorRecord；ErrorActionPreference=Stop 时第一行 stderr 就会中止脚本，
# 因此调用期间切回 Continue，只按退出码判定。
function Invoke-Cli([string[]]$cliArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $lines = & $cli @cliArgs 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ } }
        $script:lastRc = $LASTEXITCODE
        return ($lines -join "`n")
    }
    finally {
        $ErrorActionPreference = $prev
    }
}

function Run($label, [string[]]$cliArgs) {
    Write-Host "`$ laji $($cliArgs -join ' ')"
    $out = Invoke-Cli $cliArgs
    Write-Host $out
    if ($script:lastRc -ne 0) { Fail "$label exited $($script:lastRc)" }
    return $out
}

function RunExpectFail($label, [string[]]$cliArgs) {
    Write-Host "`$ laji $($cliArgs -join ' ')   # expected to fail"
    $out = Invoke-Cli $cliArgs
    Write-Host $out
    if ($script:lastRc -eq 0) { Fail "$label should have failed" }
    return $out
}

try {
    Step "daemon status (not running)"
    $out = Run "status" @("daemon", "status")
    if ($out -notmatch "not running") { Fail "expected not running" }

    Step "daemon start"
    $out = Run "start" @("daemon", "start")
    if ($out -notmatch "daemon started \(tcp://127\.0\.0\.1:") { Fail "expected tcp endpoint in start output" }
    if (-not (Test-Path $epf)) { Fail "endpoint file missing at $epf" }
    $ep = Get-Content $epf -Raw | ConvertFrom-Json
    if ($ep.kind -ne "tcp") { Fail "endpoint kind must be tcp" }
    if ($ep.token.Length -ne 64) { Fail "token must be 64 hex chars" }
    Write-Host "endpoint file: kind=$($ep.kind) addr=$($ep.addr) pid=$($ep.pid) version=$($ep.daemon_version)"

    Step "daemon start (idempotent)"
    $out = Run "start2" @("daemon", "start")
    if ($out -notmatch "already running") { Fail "expected already running" }

    Step "daemon status"
    $out = Run "status2" @("daemon", "status")
    if ($out -notmatch "transport:  tcp") { Fail "expected tcp transport" }
    if ($out -notmatch "auth:       bearer token") { Fail "expected bearer auth" }
    if ($out -match $ep.token) { Fail "status must not print the token" }

    Step "ping"
    $out = Run "ping" @("ping")
    if ($out -notmatch "endpoint=tcp://") { Fail "ping should show tcp endpoint" }

    Step "tools"
    $out = Run "tools" @("tools")
    if ($out -notmatch "builtin:run_terminal\s+execute") { Fail "run_terminal missing" }
    if ($out -notmatch "PowerShell") { Fail "run_terminal description should name PowerShell on Windows" }

    Step "runs list"
    $out = Run "runs" @("runs", "list")
    if ($out -notmatch "no runs") { Fail "expected no runs" }

    Step "wrong token / no token -> unauthenticated"
    $env:LAJI_TOKEN = "deadbeef"
    $out = RunExpectFail "wrong-token" @("runs", "list")
    if ($out -notmatch "unauthenticated: invalid authorization token") { Fail "expected invalid token rejection" }
    # PowerShell 把空值赋值当作删除环境变量，因此用 CLI 约定的哨兵 `none` 表示「不携带 token」。
    $env:LAJI_TOKEN = "none"
    $out = RunExpectFail "no-token" @("ping")
    if ($out -notmatch "unauthenticated: missing authorization token") { Fail "expected missing token rejection" }
    Remove-Item Env:LAJI_TOKEN

    Step "daemon stop"
    $out = Run "stop" @("daemon", "stop")
    if ($out -notmatch "daemon stopped") { Fail "expected daemon stopped" }
    if (Test-Path $epf) { Fail "endpoint file not cleaned" }
    $out = Run "stop2" @("daemon", "stop")
    if ($out -notmatch "not running") { Fail "second stop should be idempotent" }

    Write-Host ""
    Write-Host "smoke-windows: all checks passed"
}
finally {
    Invoke-Cli @("daemon", "stop") | Out-Null
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
