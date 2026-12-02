# Repair dev protocol handlers under HKCU\Software\Classes\{laji-agent,laji-editor}.
# Stale registrations used process.argv[1] when it was "--disable-gpu", producing:
#   …\apps\laji-editor\--disable-gpu
# which triggers "Unable to find Electron app" on every laji-editor:// open.

function Set-DevProtocolHandler {
    param(
        [Parameter(Mandatory = $true)][string]$Scheme,
        [Parameter(Mandatory = $true)][string]$AppDir,
        [Parameter(Mandatory = $true)][string]$ElectronExe
    )

    if (-not (Test-Path $ElectronExe)) { return $false }
    if (-not (Test-Path $AppDir)) { return $false }

    $appPath = (Resolve-Path $AppDir).Path
    $electronPath = (Resolve-Path $ElectronExe).Path
    $command = "`"$electronPath`" `"$appPath`" `"%1`""

    $root = "HKCU:\Software\Classes\$Scheme"
    $cmdKey = Join-Path $root "shell\open\command"

    $prev = $null
    try {
        $prev = (Get-ItemProperty -LiteralPath $cmdKey -ErrorAction SilentlyContinue).'(default)'
    }
    catch {
        $prev = $null
    }

    New-Item -Path $root -Force | Out-Null
    New-ItemProperty -Path $root -Name "URL Protocol" -Value "" -PropertyType String -Force | Out-Null
    Set-ItemProperty -Path $root -Name "(default)" -Value "URL:$Scheme" -Force | Out-Null
    New-Item -Path $cmdKey -Force | Out-Null
    Set-ItemProperty -Path $cmdKey -Name "(default)" -Value $command -Force | Out-Null

    if ($prev -and $prev -ne $command) {
        if ($prev -match '--disable-gpu') {
            Write-Host "  repaired stale ${Scheme}:// handler (removed --disable-gpu path)" -ForegroundColor DarkYellow
        }
        else {
            Write-Host "  updated ${Scheme}:// handler" -ForegroundColor DarkGray
        }
    }
    return $true
}

function Repair-DevProtocolHandlers {
    param(
        [Parameter(Mandatory = $true)][string]$DevRoot
    )

    $electron = Join-Path $DevRoot "node_modules\electron\dist\electron.exe"
    $agentApp = Join-Path $DevRoot "apps\laji-agent"
    $editorApp = Join-Path $DevRoot "apps\laji-editor"

    $ok = $false
    if (Set-DevProtocolHandler -Scheme "laji-agent" -AppDir $agentApp -ElectronExe $electron) { $ok = $true }
    if (Set-DevProtocolHandler -Scheme "laji-editor" -AppDir $editorApp -ElectronExe $electron) { $ok = $true }
    if (-not $ok) {
        Write-Host "  skip protocol repair (electron or app dirs missing under $DevRoot)" -ForegroundColor DarkGray
    }
}
