# Persist CURSOR_API_KEY for Laji Desktop (Composer proxy).
# Usage:
#   powershell -ExecutionPolicy Bypass -File apps\desktop\scripts\set-cursor-api-key.ps1 -Key "cursor_..."
# Key source: https://cursor.com/dashboard/integrations

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Key
)

$ErrorActionPreference = "Stop"

$trimmed = $Key.Trim()
if ($trimmed -notmatch '^(cursor_|crsr_)') {
    Write-Error "Key must start with cursor_ or crsr_ (from Cursor Dashboard -> Integrations)."
}

[Environment]::SetEnvironmentVariable("CURSOR_API_KEY", $trimmed, "User")
$env:CURSOR_API_KEY = $trimmed

Write-Host "CURSOR_API_KEY saved to User environment (len=$($trimmed.Length))." -ForegroundColor Green
Write-Host "Restart Laji Desktop dev (dev-windows.ps1) so Electron picks up the new variable." -ForegroundColor Yellow
