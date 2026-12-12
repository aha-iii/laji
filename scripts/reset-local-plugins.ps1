# Reset the local plugin installation to a clean, re-installable state.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/reset-local-plugins.ps1
#
# The desktop app must be fully quit first: while it runs it holds the registry
# in memory and rewrites the file, and it re-seeds bundled packs on every start.
# Bundled ids are marked `dismissed` so that seeding skips them; installing from
# the market clears that flag again, so the plugin stays installed afterwards.
param(
  [string]$LajiDataRoot = (Join-Path $env:LOCALAPPDATA 'laji'),
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$running = Get-Process -Name 'Laji', 'LajiAgent', 'laji' -ErrorAction SilentlyContinue
if ($running) {
  Write-Host ("App still running (PID: {0}). Quit it and run this again." -f ($running.Id -join ', ')) -ForegroundColor Red
  exit 1
}

if (-not (Test-Path $LajiDataRoot)) { Write-Host "No data root at $LajiDataRoot"; exit 0 }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $LajiDataRoot "uninstalled-$stamp"
Write-Host "data root : $LajiDataRoot"
Write-Host "backup    : $backup"
if ($DryRun) { Write-Host '(dry run - nothing is moved)' -ForegroundColor Yellow }
else { New-Item -ItemType Directory -Force -Path $backup | Out-Null }

function Move-Aside([string]$path, [string]$label) {
  if (-not (Test-Path $path)) { return }
  Get-ChildItem -Force $path | ForEach-Object {
    $dest = Join-Path $backup ("$label-" + $_.Name)
    if ($DryRun) { Write-Host "  would move $label/$($_.Name)" }
    else {
      try {
        Move-Item -LiteralPath $_.FullName -Destination $dest -Force
        Write-Host "  moved $label/$($_.Name)"
      } catch {
        Write-Host "  LOCKED $label/$($_.Name) - a process still holds it" -ForegroundColor Yellow
      }
    }
  }
}

# Registry first (read + build, no writes): a failure here must not leave the
# directories moved while the registry still claims they are installed.
Write-Host '--- registry ---'
$regPath = Join-Path $LajiDataRoot 'plugins-registry.json'
$newRegJson = $null
if (Test-Path $regPath) {
  # Get-Content honours the ANSI code page on Windows PowerShell 5.1 and turns
  # UTF-8 titles into mojibake (dropping quotes with it), so read bytes as UTF-8.
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $reg = [System.IO.File]::ReadAllText($regPath, $utf8) | ConvertFrom-Json
  foreach ($key in @('installed', 'enabled', 'intro', 'skinPacks', 'workbenchSkin', 'workbenchTrusted')) {
    $reg | Add-Member -NotePropertyName $key -NotePropertyValue ([pscustomobject]@{}) -Force
  }

  # Bundled pack ids: seeding skips any id flagged here, so clearing the
  # installation without this flag just re-installs everything on next launch.
  $dismissed = [ordered]@{}
  $bundled = Join-Path $RepoRoot 'packs\plugins'
  if (Test-Path $bundled) {
    Get-ChildItem -Directory $bundled | ForEach-Object {
      $manifest = Join-Path $_.FullName 'laji.plugin.toml'
      if (-not (Test-Path $manifest)) { return }
      $line = Select-String -Path $manifest -Pattern '^\s*id\s*=\s*"([^"]+)"' | Select-Object -First 1
      if ($line) { $dismissed[$line.Matches[0].Groups[1].Value] = $true }
    }
  }
  $reg | Add-Member -NotePropertyName 'dismissed' -NotePropertyValue ([pscustomobject]$dismissed) -Force
  $newRegJson = $reg | ConvertTo-Json -Depth 12
  Write-Host ("  bundled ids flagged dismissed: {0}" -f ($dismissed.Keys -join ', '))
}

Write-Host '--- plugin dirs ---'
Move-Aside (Join-Path $LajiDataRoot 'plugins') 'plugins'
Write-Host '--- plugin data ---'
Move-Aside (Join-Path $LajiDataRoot 'plugin-data') 'plugin-data'
Write-Host '--- market download cache ---'
foreach ($sub in @('packs', 'catalogs')) {
  Move-Aside (Join-Path $LajiDataRoot "pluginhub\$sub") "hub-$sub"
}

if ($newRegJson) {
  if ($DryRun) { Write-Host '  would rewrite plugins-registry.json' }
  else {
    if (Test-Path $regPath) { Copy-Item $regPath (Join-Path $backup 'plugins-registry.json') -Force }
    [System.IO.File]::WriteAllText($regPath, $newRegJson, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host '  plugins-registry.json rewritten (installed cleared, bundled ids dismissed)'
  }
}

if ($DryRun) { Write-Host 'Dry run complete.'; exit 0 }
$size = (Get-ChildItem -Recurse -Force $backup | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("Done. Backed up {0:N1} MB to {1}" -f $size, $backup)
Write-Host 'Start the app and install plugins from the market.'
