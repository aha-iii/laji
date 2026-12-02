# Install Visual Studio 2022 Build Tools C++ workload (required for native modules).
# Run this script from an elevated (Administrator) PowerShell if passive install does not progress.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\vscode\install-vc-tools-windows.ps1

$ErrorActionPreference = "Stop"

$installPath = "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
$bootstrapper = Join-Path $env:TEMP "vs_buildtools.exe"

if (-not (Test-Path $bootstrapper)) {
    Write-Host "Downloading VS Build Tools bootstrapper..."
    Invoke-WebRequest -Uri "https://aka.ms/vs/17/release/vs_buildtools.exe" -OutFile $bootstrapper -UseBasicParsing
}

Write-Host "Installing MSVC v143 + Windows SDK into Build Tools..."
Write-Host "If a UAC prompt appears, click Yes." -ForegroundColor Yellow

$args = @(
    "modify",
    "--installPath", $installPath,
    "--add", "Microsoft.VisualStudio.Workload.VCTools",
    "--includeRecommended",
    "--passive",
    "--wait",
    "--norestart"
)

$p = Start-Process -FilePath $bootstrapper -ArgumentList $args -Wait -PassThru -Verb RunAs
Write-Host "Installer exit code: $($p.ExitCode)"

$msvc = Get-ChildItem "$installPath\VC\Tools\MSVC" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($msvc) {
    Write-Host "VC++ toolset installed: $($msvc.FullName)" -ForegroundColor Green
    exit 0
}

Write-Host "VC++ toolset still missing. Open Visual Studio Installer manually and add 'Desktop development with C++'." -ForegroundColor Red
exit 1
