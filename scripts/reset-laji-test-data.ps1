# Reset Laji user data for the `laji-test` account only (does not touch your dev profile).
#
# Requires: elevated PowerShell (Administrator).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\reset-laji-test-data.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\reset-laji-test-data.ps1 -Uninstall
#
# npm: npm run test:win:reset

[CmdletBinding()]
param(
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $scriptDir "lib\laji-test-user.ps1")

Write-Host ""
Write-Host "==> reset-laji-test-data ($($Script:LajiTestUsername))" -ForegroundColor Cyan

try {
    Assert-LajiTestAdministrator
}
catch {
    Write-Host "FAIL: $_" -ForegroundColor Red
    Write-Host "Re-run from an elevated PowerShell (Run as administrator)." -ForegroundColor Yellow
    exit 1
}

if (-not (Test-LajiTestUserExists)) {
    Write-Host "user $($Script:LajiTestUsername) does not exist — run: npm run test:win:user" -ForegroundColor Yellow
    exit 0
}

$profile = Get-LajiTestUserProfile
Write-Host "  profile: $(if ($profile) { $profile } else { '(not created — user never signed in)' })" -ForegroundColor DarkGray

Write-Host "==> stop $($Script:LajiTestUsername) Laji processes" -ForegroundColor Cyan
Stop-LajiTestUserProcesses

Write-Host "==> clear user data$(if ($Uninstall) { ' + install dir' } else { ' (keep install dir)' })" -ForegroundColor Cyan
Clear-LajiTestUserData -ProfileRoot $profile -IncludeInstallDir:$Uninstall.IsPresent

Write-Host ""
Write-Host "Done. Switch to $($Script:LajiTestUsername) and launch Laji Agent for a fresh run." -ForegroundColor Green
if (-not $Uninstall) {
    Write-Host "Tip: use -Uninstall to also remove AppData\Local\Programs\Laji Agent before reinstalling." -ForegroundColor DarkGray
}
exit 0
