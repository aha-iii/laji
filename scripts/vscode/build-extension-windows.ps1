# Build apps/vscode-extension for Laji built-in extension.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\build-extension-windows.ps1

$ErrorActionPreference = "Stop"

function Initialize-DevPath {
    $prepend = @(
        "$env:SystemRoot\System32",
        "$env:SystemRoot",
        "D:\soft\nvm4w\nodejs",
        "D:\soft\nvm",
        $env:NVM_SYMLINK,
        $env:NVM_HOME
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
    $env:Path = ($prepend + ($env:Path -split ';' | Where-Object { $_ })) -join ';'
}

Initialize-DevPath

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$extDir = Join-Path $repoRoot "apps\vscode-extension"

$nvmExe = @((Join-Path $env:NVM_HOME "nvm.exe"), "D:\soft\nvm\nvm.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($nvmExe) { & $nvmExe use 20.18.0 | Out-Null }

Write-Host "==> building Laji Code extension" -ForegroundColor Cyan
Push-Location $repoRoot
try {
    & npm run build -w apps/vscode-extension
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "    extension: $extDir\dist\extension.js" -ForegroundColor DarkGray
