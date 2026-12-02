# Copy laji-build win-unpacked to repo + optional portable zip for testing.

$ErrorActionPreference = "Stop"

$src = Join-Path $env:LOCALAPPDATA "laji-build\apps\laji-agent\release\win-unpacked"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
$dstRepo = Join-Path $repoRoot "apps\laji-agent\release\win-unpacked"
$pub = Join-Path $env:Public "LajiTest"

if (-not (Test-Path (Join-Path $src "LajiAgent.exe"))) {
    Write-Error "missing $src — run scripts/pack/finish-combined-pack.ps1 first"
}

if (Test-Path $dstRepo) { Remove-Item $dstRepo -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Split-Path $dstRepo) | Out-Null
$robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
& $robocopy $src $dstRepo /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
Write-Host "copied to $dstRepo" -ForegroundColor Green

New-Item -ItemType Directory -Force -Path $pub | Out-Null
$zip = Join-Path $pub "LajiAgent-0.1.0-with-Code-portable.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Write-Host "creating $zip ..."
Compress-Archive -Path $src -DestinationPath $zip -CompressionLevel Optimal
Write-Host "portable zip ready" -ForegroundColor Green
Write-Host "run: $src\LajiAgent.exe"
