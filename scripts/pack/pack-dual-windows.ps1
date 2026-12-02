# Pack both installers separately (dual install) and collect under release/dual/.
#
# Produces:
#   release/dual/code/     — Laji Code Inno installer (+ optional folder copy note)
#   release/dual/agent/    — Laji Agent NSIS/MSI (no embedded Code)
#   release/dual/install-both.ps1 — silent-ish sequential install helper
#   release/dual/README.txt
#
# Cross-launch after both installed:
#   Agent sidebar right-click →「在编辑器中打开」→ Laji Code
#   Code Ctrl+Shift+A / explorer →「在 Agent 中打开」→ Laji Agent
#
# Usage (from Nerve-agent/Laji):
#   powershell -ExecutionPolicy Bypass -File scripts/pack/pack-dual-windows.ps1
#     -SkipCross -SkipGulpMin -SkipAgentInstall
#
# npm: npm run pack:dual

[CmdletBinding()]
param(
    [switch]$SkipCross,
    [switch]$SkipExtensionBuild,
    [switch]$SkipGulpMin,
    [switch]$ResumeGulpMin,
    [switch]$SkipCodeBuild,
    [switch]$SkipAgentBuild,
    [switch]$SkipAgentInstall,
    [switch]$SkipInternalTest,
    [string[]]$AgentTargets = @("nsis", "msi")
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Fail($msg) {
    Write-Host "pack-dual FAIL: $msg" -ForegroundColor Red
    exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..\..")).Path
. (Join-Path $scriptDir "..\lib\invoke-windows-powershell.ps1")
$packCode = Join-Path $scriptDir "pack-code-windows.ps1"
$packAgent = Join-Path $scriptDir "pack-agent-windows.ps1"
$dualRoot = Join-Path $repoRoot "release\dual"
$codeDst = Join-Path $dualRoot "code"
$agentDst = Join-Path $dualRoot "agent"

Write-Host ""
Write-Host "==> pack-dual-windows: separate Code + Agent installers" -ForegroundColor Cyan
Write-Host "    collect: release/dual/" -ForegroundColor DarkGray

if (-not $SkipCodeBuild) {
    Step "1/2 build Laji Code installer"
    $codeArgs = @("-ExecutionPolicy", "Bypass", "-File", $packCode)
    if ($SkipCross) { $codeArgs += "-SkipCross" }
    if ($SkipExtensionBuild) { $codeArgs += "-SkipExtensionBuild" }
    if ($SkipGulpMin) { $codeArgs += "-SkipGulpMin" }
    if ($ResumeGulpMin) { $codeArgs += "-ResumeGulpMin" }
    if ($SkipInternalTest) { $codeArgs += "-SkipInternalTest" }
    $codeRc = Invoke-WindowsPowerShell -ArgumentList $codeArgs
    if ($codeRc -ne 0) { Fail "pack-code exited $codeRc" }
}
else {
    Write-Host "skipping Code build (-SkipCodeBuild)" -ForegroundColor DarkGray
}

if (-not $SkipAgentBuild) {
    Step "2/2 build Laji Agent (no embedded Code)"
    $agentArgs = @("-ExecutionPolicy", "Bypass", "-File", $packAgent, "-Targets") + $AgentTargets
    if ($SkipCross) { $agentArgs += "-SkipCross" }
    if ($SkipAgentInstall) { $agentArgs += "-SkipInstall" }
    $agentRc = Invoke-WindowsPowerShell -ArgumentList $agentArgs
    if ($agentRc -ne 0) { Fail "pack-agent exited $agentRc" }
}
else {
    Write-Host "skipping Agent build (-SkipAgentBuild)" -ForegroundColor DarkGray
}

Step "collect artifacts → release/dual/"
New-Item -ItemType Directory -Force -Path $codeDst, $agentDst | Out-Null

$codeSrcDir = Join-Path $repoRoot "vendor\dist"
$agentSrcDir = Join-Path $repoRoot "apps\laji-agent\release\win"

$copiedCode = @()
foreach ($pattern in @("*.exe")) {
    foreach ($f in Get-ChildItem -Path $codeSrcDir -Filter $pattern -File -ErrorAction SilentlyContinue) {
        Copy-Item $f.FullName -Destination (Join-Path $codeDst $f.Name) -Force
        $copiedCode += $f.Name
    }
}

$copiedAgent = @()
foreach ($pattern in @("*.exe", "*.msi", "*.blockmap", "latest.yml")) {
    foreach ($f in Get-ChildItem -Path $agentSrcDir -Filter $pattern -File -ErrorAction SilentlyContinue) {
        Copy-Item $f.FullName -Destination (Join-Path $agentDst $f.Name) -Force
        $copiedAgent += $f.Name
    }
}

if ($copiedCode.Count -eq 0) {
    Write-Host "WARNING: no Code installer in $codeSrcDir (run without -SkipCodeBuild or copy manually)" -ForegroundColor Yellow
}
if ($copiedAgent.Count -eq 0) {
    Write-Host "WARNING: no Agent artifacts in $agentSrcDir" -ForegroundColor Yellow
}

$codeInstaller = Get-ChildItem -Path $codeDst -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
$agentInstaller = Get-ChildItem -Path $agentDst -Filter "*Setup*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $agentInstaller) {
    $agentInstaller = Get-ChildItem -Path $agentDst -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
}

$installBoth = @"
# Install Laji Code then Laji Agent (dual package layout).
# Run from an elevated or normal PowerShell as needed for your installers.

`$ErrorActionPreference = 'Stop'
`$here = Split-Path -Parent `$MyInvocation.MyCommand.Path

`$code = Get-ChildItem -Path (Join-Path `$here 'code') -Filter '*.exe' -File | Select-Object -First 1
`$agent = Get-ChildItem -Path (Join-Path `$here 'agent') -Filter '*Setup*.exe' -File | Select-Object -First 1
if (-not `$agent) {
    `$agent = Get-ChildItem -Path (Join-Path `$here 'agent') -Filter '*.exe' -File | Select-Object -First 1
}

if (`$code) {
    Write-Host "Installing Laji Code: `$(`$code.Name)"
    Start-Process -FilePath `$code.FullName -Wait
}
else { Write-Warning 'Code installer not found under code/' }

if (`$agent) {
    Write-Host "Installing Laji Agent: `$(`$agent.Name)"
    Start-Process -FilePath `$agent.FullName -Wait
}
else { Write-Warning 'Agent installer not found under agent/' }

Write-Host 'Done. Test: Agent → 在编辑器中打开; Code → Ctrl+Shift+A 在 Agent 中打开'
"@
Set-Content -Path (Join-Path $dualRoot "install-both.ps1") -Value $installBoth -Encoding UTF8

$readme = @"
Laji Windows dual install (分装)
================================

Install order (recommended):
  1. code\*.exe   — Laji Code
  2. agent\*.exe  — Laji Agent (NSIS Setup)

Or run: powershell -ExecutionPolicy Bypass -File install-both.ps1

Cross-launch (like dev):
  Agent view: workspace sidebar right-click →「在编辑器中打开」
  Code view:  Ctrl+Shift+A or explorer right-click →「在 Agent 中打开」

Requires laji-agent:// registered by Laji Agent installer.

Built: $(Get-Date -Format 'yyyy-MM-dd HH:mm')
Code files: $($copiedCode -join ', ')
Agent files: $($copiedAgent -join ', ')
"@
Set-Content -Path (Join-Path $dualRoot "README.txt") -Value $readme -Encoding UTF8

Write-Host ""
Write-Host "pack-dual: ok → $dualRoot" -ForegroundColor Green
if ($codeInstaller) { Write-Host "  code : $($codeInstaller.Name)" -ForegroundColor DarkGray }
if ($agentInstaller) { Write-Host "  agent: $($agentInstaller.Name)" -ForegroundColor DarkGray }
exit 0
