# 在本机以 0.0.0.0 启动 cursor-inference-proxy，供内网其他机器上的 Laji 客户端连接。
#
# 用法（PowerShell，在 Nerve-agent 仓库根或任意目录）：
#   $env:CURSOR_API_KEY = "cursor_..."
#   powershell -ExecutionPolicy Bypass -File Nerve-agent\scripts\start-cursor-proxy-remote.ps1
#   powershell -ExecutionPolicy Bypass -File Nerve-agent\scripts\start-cursor-proxy-remote.ps1 -AuthKey "shared-secret"
#
# 打包远程客户端时需与 -AuthKey 一致：
#   build-windows.ps1 -CursorProxyHost 192.168.x.x -CursorProxyAuthKey shared-secret
#
# 还需：Windows 防火墙放行 TCP 8787；若在 WSL 内跑 proxy，需额外做 WSL 端口转发。

[CmdletBinding()]
param(
    [string]$ListenHost = "0.0.0.0",
    [int]$Port = 8787,
    [string]$AuthKey = "",
    [string]$Model = "composer-2.5"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$proxyDir = Join-Path $repoRoot "services\cursor-inference-proxy"

if (-not (Test-Path (Join-Path $proxyDir "start.mjs"))) {
    Write-Error "cursor-inference-proxy not found at $proxyDir"
}

$cursorKey = $env:CURSOR_API_KEY
if ([string]::IsNullOrWhiteSpace($cursorKey)) {
    Write-Error "CURSOR_API_KEY is required (Cursor Dashboard -> Integrations)"
}

if (-not (Test-Path (Join-Path $proxyDir "node_modules"))) {
    Write-Host "node_modules missing; run: bash Nerve-agent/scripts/setup-cursor-proxy.sh" -ForegroundColor Yellow
    exit 1
}

$auth = $AuthKey.Trim()
if ($auth -eq "" -and $env:AUTH_KEY) {
    $auth = $env:AUTH_KEY.Trim()
}

$env:HOST = $ListenHost
$env:PORT = "$Port"
$env:DEFAULT_MODEL = $Model
$env:CURSOR_EMIT_TOOL_CALLS = "false"
if ($auth -ne "") {
    $env:AUTH_KEY = $auth
}

Write-Host "Starting cursor-inference-proxy on http://${ListenHost}:${Port}/v1" -ForegroundColor Cyan
if ($auth -ne "") {
    Write-Host "AUTH_KEY is set — clients must send Authorization: Bearer <same value>" -ForegroundColor Cyan
} else {
    Write-Host "AUTH_KEY is not set — any Bearer/non-empty placeholder works (not recommended on LAN)" -ForegroundColor Yellow
}
Write-Host "Allow inbound TCP $Port in Windows Firewall if remote clients cannot connect." -ForegroundColor DarkYellow

Push-Location $proxyDir
try {
    npm run start
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
finally {
    Pop-Location
}
