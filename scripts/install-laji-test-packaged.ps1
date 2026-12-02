# Run the combined Windows installer as `laji-test` via runas (from your main session).
# Prefer switching user manually if the installer UI does not appear (Session isolation).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\install-laji-test-packaged.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install-laji-test-packaged.ps1 -InstallerPath "...\Setup.exe"
#
# npm: npm run test:win:install

[CmdletBinding()]
param(
    [string]$InstallerPath = "",
    [string]$Password = ""
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path
. (Join-Path $scriptDir "lib\laji-test-user.ps1")

Write-Host ""
Write-Host "==> install-laji-test-packaged" -ForegroundColor Cyan

if (-not (Test-LajiTestUserExists)) {
    Write-Host "FAIL: user $($Script:LajiTestUsername) missing — run: npm run test:win:user" -ForegroundColor Red
    exit 1
}

$shared = Join-Path $Script:LajiTestPublicShare "LajiAgent-Setup-with-Code.exe"
if ($InstallerPath -ne "") {
    $installer = (Resolve-LajiTestInstaller -RepoRoot $repoRoot -InstallerPath $InstallerPath)
}
elseif (Test-Path $shared) {
    $installer = $shared
}
else {
    try {
        $installer = Resolve-LajiTestInstaller -RepoRoot $repoRoot
        $installer = Publish-LajiTestInstallerShare -InstallerPath $installer
    }
    catch {
        Write-Host "FAIL: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
}

Write-Host "  installer: $installer" -ForegroundColor DarkGray
if ($Password -eq "") { $Password = $Script:LajiTestDefaultPassword }

Write-Host ""
Write-Host "Launching runas — password for $($Script:LajiTestUsername): $Password" -ForegroundColor Cyan
Write-Host "If no installer window appears, switch user (Win+L) and run:" -ForegroundColor Yellow
Write-Host "  $installer" -ForegroundColor Yellow
Write-Host ""

Start-Process -FilePath "runas.exe" -ArgumentList @("/user:$($Script:LajiTestUsername)", "`"$installer`"")
exit 0
