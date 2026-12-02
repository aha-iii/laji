# Adds or removes the bundled CLI directory in the current user's PATH.
#
# Called by the NSIS installer / uninstaller (build/installer.nsh). PowerShell
# does the edit instead of NSIS registry writes because `[Environment]::
# SetEnvironmentVariable(..., 'User')` has no string-length limit (NSIS
# `ReadRegStr` truncates at NSIS_MAX_STRLEN and would corrupt a long PATH) and it
# broadcasts the environment change to running processes itself.
#
# Exit codes: 0 = PATH is in the requested state, 1 = the edit failed.
param(
    [Parameter(Mandatory = $true)][ValidateSet("add", "remove")][string]$Action,
    [Parameter(Mandatory = $true)][string]$Directory
)

$ErrorActionPreference = "Stop"

try {
    $target = $Directory.TrimEnd('\')
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $current) { $current = "" }
    # Split on ';' and compare case-insensitively without trailing separators:
    # Windows paths are case-insensitive and `C:\x` and `C:\x\` are the same entry.
    $entries = $current.Split(';') | Where-Object { $_.Trim() -ne "" }
    $kept = $entries | Where-Object { $_.TrimEnd('\') -ne $target }

    if ($Action -eq "add") {
        $next = (@($kept) + @($target)) -join ';'
    }
    else {
        if ($kept.Count -eq $entries.Count) {
            Write-Host "laji: $target was not in the user PATH"
            exit 0
        }
        $next = ($kept -join ';')
    }

    [Environment]::SetEnvironmentVariable('Path', $next, 'User')
    Write-Host "laji: user PATH ${Action}: $target"
    exit 0
}
catch {
    Write-Host "laji: failed to $Action '$Directory' in the user PATH: $($_.Exception.Message)"
    exit 1
}
