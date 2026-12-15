# Run after NSIS has created the new links. Never pin, unpin or recreate a
# deleted shortcut. Exit 10 requests a shell refresh from the installer.
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [string]$PreviousDirectory,
    [string[]]$LinkDirectories = @(
        [Environment]::GetFolderPath('DesktopDirectory')
        (Join-Path ([Environment]::GetFolderPath('Programs')) 'Nerve')
        (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
    )
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) { exit 1 }
$current = Split-Path -Parent $Target
$roots = @($current, "$env:LOCALAPPDATA\Programs\LajiAgent", "$env:LOCALAPPDATA\Programs\Laji")
# NSIS passes "\." when there was no previous installation.
if ($PreviousDirectory -match '^[A-Za-z]:\\') {
    $roots += [IO.Path]::GetFullPath($PreviousDirectory).TrimEnd('\')
}
$known = foreach ($root in $roots) {
    "$root\LajiAgent.exe"
    "$root\Laji.exe"
}

$shell = New-Object -ComObject WScript.Shell
$changed = $false
foreach ($dir in $LinkDirectories) {
    if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
    foreach ($file in Get-ChildItem -LiteralPath $dir -Filter 'Laji*.lnk' -File) {
        try {
            $link = $shell.CreateShortcut($file.FullName)
            $old = $link.TargetPath
            if ($old -notin $known) { continue }
            if ($old -ne $Target -and (Test-Path -LiteralPath $old)) { continue }
            $icon = ($link.IconLocation -replace ',\s*-?\d+$', '').Trim('"')
            $updateIcon = $icon -in $known -and $icon -ne $Target
            if ($old -eq $Target -and -not $updateIcon) { continue }

            if ($link.WorkingDirectory -eq (Split-Path -Parent $old)) {
                $link.WorkingDirectory = $current
            }
            $link.TargetPath = $Target
            if ($updateIcon) { $link.IconLocation = "$Target,0" }
            $link.Save()
            $changed = $true
            Write-Host "Laji: repaired $($file.Name)"
        } catch {
            Write-Warning "Laji: could not repair $($file.Name): $_"
        }
    }
}
if ($changed) { exit 10 }
exit 0
