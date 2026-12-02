# Pack Laji Code only (Inno Setup installer + vendor/VSCode-win32-x64 folder).
#
# Code → Agent: command palette / Ctrl+Shift+A / explorer right-click
#「在 Agent 中打开」→ laji-agent://focus (requires Laji Agent installed).
#
# Usage (from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts/pack/pack-code-windows.ps1
#     -SkipCross -SkipGulpMin -SkipSetup
#
# npm: npm run pack:code

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipExtensionBuild,
    [switch]$SkipGulpMin,
    [switch]$ResumeGulpMin,
    [switch]$SkipSetup,
    [switch]$SkipInternalTest
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
. (Join-Path $scriptDir "..\lib\invoke-windows-powershell.ps1")
. (Join-Path $scriptDir "..\lib\pack-cache-env.ps1")
Initialize-PackCacheEnv
$distScript = Join-Path $repoRoot "scripts\vscode\dist-windows.ps1"

if (-not (Test-Path $distScript)) {
    Write-Host "pack-code FAIL: missing $distScript" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "==> pack-code-windows: Laji Code single package" -ForegroundColor Cyan
Write-Host "    folder  : vendor/VSCode-win32-x64/" -ForegroundColor DarkGray
Write-Host "    installer: vendor/dist/*.exe (unless -SkipSetup)" -ForegroundColor DarkGray

$args = @("-ExecutionPolicy", "Bypass", "-File", $distScript)
if ($SkipCross) { $args += "-SkipCross" }
if ($SkipExtensionBuild) { $args += "-SkipExtensionBuild" }
if ($SkipGulpMin) { $args += "-SkipGulpMin" }
if ($ResumeGulpMin) { $args += "-ResumeGulpMin" }
if ($SkipSetup) { $args += "-SkipSetup" }
if ($SkipInternalTest) { $args += "-SkipInternalTest" }

$rc = Invoke-WindowsPowerShell -ArgumentList $args
exit $rc
