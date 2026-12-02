# Create (or update) local Windows user `laji-test` for packaged fresh-install testing.
# Does not modify your main account's dev data (%LOCALAPPDATA%\laji-dev, cargo PATH, etc.).
#
# Requires: elevated PowerShell (Administrator).
#
# Usage (from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts\setup-laji-test-user.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup-laji-test-user.ps1 -Password "MyTestPass1"
#   powershell -ExecutionPolicy Bypass -File scripts\setup-laji-test-user.ps1 -InstallerPath "apps\laji-agent\release\win\....exe"
#   powershell -ExecutionPolicy Bypass -File scripts\setup-laji-test-user.ps1 -LaunchRunAs
#
# npm: npm run test:win:user

[CmdletBinding()]
param(
    [string]$Password = "",
    [string]$InstallerPath = "",
    [switch]$LaunchRunAs,
    [switch]$ResetExisting
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path
. (Join-Path $scriptDir "lib\laji-test-user.ps1")

Write-Host ""
Write-Host "==> setup-laji-test-user" -ForegroundColor Cyan

try {
    Assert-LajiTestAdministrator
}
catch {
    Write-Host "FAIL: $_" -ForegroundColor Red
    Write-Host "Re-run from an elevated PowerShell (Run as administrator)." -ForegroundColor Yellow
    exit 1
}

if ($Password -eq "") { $Password = $Script:LajiTestDefaultPassword }

Write-Host "==> ensure local user $($Script:LajiTestUsername)" -ForegroundColor Cyan
Ensure-LajiTestUser -Password $Password

$profile = Get-LajiTestUserProfile
if ($ResetExisting -and $profile) {
    Write-Host "==> reset existing $($Script:LajiTestUsername) data (-ResetExisting)" -ForegroundColor Cyan
    Stop-LajiTestUserProcesses
    Clear-LajiTestUserData -ProfileRoot $profile -IncludeInstallDir
}

$sharedInstaller = $null
try {
    $resolvedInstaller = Resolve-LajiTestInstaller -RepoRoot $repoRoot -InstallerPath $InstallerPath
    Write-Host "==> publish installer to $($Script:LajiTestPublicShare)" -ForegroundColor Cyan
    Write-Host "  source: $resolvedInstaller" -ForegroundColor DarkGray
    $sharedInstaller = Publish-LajiTestInstallerShare -InstallerPath $resolvedInstaller
    Write-Host "  shared: $sharedInstaller" -ForegroundColor Green
}
catch {
    Write-Host "WARN: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "      Copy the Laji Agent Setup .exe into $($Script:LajiTestPublicShare) manually after pack:combined." -ForegroundColor DarkGray
}

Write-LajiTestInstructions -Password $Password -SharedInstaller $(if ($sharedInstaller) { $sharedInstaller } else { "(run pack:combined, then re-run this script)" })

if ($LaunchRunAs -and $sharedInstaller) {
    Write-Host "==> launch runas installer (enter password: $Password)" -ForegroundColor Cyan
    Start-Process -FilePath "runas.exe" -ArgumentList @("/user:$($Script:LajiTestUsername)", "`"$sharedInstaller`"")
}
elseif ($LaunchRunAs) {
    Write-Host "WARN: -LaunchRunAs skipped — no shared installer published" -ForegroundColor Yellow
}

Write-Host "Next: switch to $($Script:LajiTestUsername) (Win+L) and run the shared installer." -ForegroundColor Green
exit 0
