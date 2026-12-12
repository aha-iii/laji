# Shared helpers for the local Windows test account `laji-test` (packaged fresh-install simulation).
# Dot-source from setup-laji-test-user.ps1 / reset-laji-test-data.ps1 / install-laji-test-packaged.ps1.

$Script:LajiTestUsername = "laji-test"
$Script:LajiTestPublicShare = Join-Path $env:Public "LajiTest"
$Script:LajiTestDefaultPassword = "LajiTest!2026"

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-LajiTestAdministrator {
    if (-not (Test-IsAdministrator)) {
        throw "Administrator privileges required (elevated PowerShell)."
    }
}

function Test-LajiTestUserExists {
    param([string]$Username = $Script:LajiTestUsername)
    $null -ne (Get-LocalUser -Name $Username -ErrorAction SilentlyContinue)
}

function Get-LajiTestUserProfile {
    param([string]$Username = $Script:LajiTestUsername)

    $user = Get-LocalUser -Name $Username -ErrorAction SilentlyContinue
    if ($null -eq $user) { return $null }

    $profileRoot = Join-Path $env:SystemDrive "Users\$Username"
    if (Test-Path $profileRoot) { return $profileRoot }

    try {
        $cim = Get-CimInstance Win32_UserAccount -Filter "Name='$Username' AND LocalAccount=True" -ErrorAction Stop
        if ($null -ne $cim -and $cim.SID) {
            $regPath = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($cim.SID)"
            if (Test-Path $regPath) {
                $profileImagePath = (Get-ItemProperty -Path $regPath -Name ProfileImagePath -ErrorAction SilentlyContinue).ProfileImagePath
                if ($profileImagePath -and (Test-Path $profileImagePath)) {
                    return $profileImagePath
                }
            }
        }
    }
    catch {
        # Profile not created until first interactive logon — expected for a new test user.
    }

    return $profileRoot
}

function Get-LajiTestDataPaths {
    param([string]$ProfileRoot)

    if (-not $ProfileRoot) { return @() }

    @(
        (Join-Path $ProfileRoot "AppData\Local\laji"),
        (Join-Path $ProfileRoot "AppData\Roaming\Laji"),
        (Join-Path $ProfileRoot "AppData\Roaming\Laji Agent"),
        (Join-Path $ProfileRoot ".laji"),
        (Join-Path $ProfileRoot "AppData\Local\Programs\Laji"),
        (Join-Path $ProfileRoot "AppData\Local\Programs\Laji Agent"),
        (Join-Path $ProfileRoot "AppData\Local\laji-dev")
    )
}

function Get-LajiTestInstallerCandidates {
    param([string]$RepoRoot)

    $dirs = @(
        (Join-Path $RepoRoot "apps\laji-agent\release\win"),
        (Join-Path $RepoRoot "apps\laji-agent\release")
    )
    $patterns = @("Laji Setup*.exe", "Laji-*-x64.exe", "Laji Agent Setup*.exe", "Laji Agent-*-x64.exe")

    $found = @()
    foreach ($dir in $dirs) {
        if (-not (Test-Path $dir)) { continue }
        foreach ($pattern in $patterns) {
            $found += Get-ChildItem -Path $dir -Filter $pattern -File -ErrorAction SilentlyContinue
        }
    }
    $byPath = @{}
    foreach ($item in ($found | Sort-Object LastWriteTime -Descending)) {
        if (-not $byPath.ContainsKey($item.FullName)) {
            $byPath[$item.FullName] = $item
        }
    }
    return @($byPath.Values | Sort-Object LastWriteTime -Descending)
}

function Resolve-LajiTestInstaller {
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [string]$InstallerPath = ""
    )

    if ($InstallerPath -ne "") {
        if (-not (Test-Path $InstallerPath)) {
            throw "installer not found: $InstallerPath"
        }
        return (Resolve-Path $InstallerPath).Path
    }

    $candidates = Get-LajiTestInstallerCandidates -RepoRoot $RepoRoot
    if (@($candidates).Count -eq 0) {
        throw "no packaged installer under apps/laji-agent/release — run npm run pack:combined first, or pass -InstallerPath"
    }
    return $candidates[0].FullName
}

function New-LajiTestCredential {
    param(
        [Parameter(Mandatory)][string]$Password,
        [string]$Username = $Script:LajiTestUsername
    )
    $secure = ConvertTo-SecureString $Password -AsPlainText -Force
    $account = if ($Username -match '\\') { $Username } else { "$env:COMPUTERNAME\$Username" }
    return New-Object System.Management.Automation.PSCredential($account, $secure)
}

function Ensure-LajiTestUser {
    param(
        [string]$Password = $Script:LajiTestDefaultPassword,
        [string]$Username = $Script:LajiTestUsername
    )

    if ($Password.Length -lt 8) {
        throw "password must be at least 8 characters"
    }

    $existing = Get-LocalUser -Name $Username -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        $secure = ConvertTo-SecureString $Password -AsPlainText -Force
        New-LocalUser -Name $Username -Password $secure -FullName "Laji packaged install test" `
            -Description "Laji packaged install test account" | Out-Null
        Write-Host "  created local user $Username" -ForegroundColor Green
    }
    else {
        Write-Host "  local user $Username already exists" -ForegroundColor DarkGray
        if ($Password -ne $Script:LajiTestDefaultPassword) {
            $secure = ConvertTo-SecureString $Password -AsPlainText -Force
            Set-LocalUser -Name $Username -Password $secure
            Write-Host "  password updated for $Username" -ForegroundColor DarkGray
        }
    }

    if (-not (Get-LocalGroupMember -Group "Users" -Member $Username -ErrorAction SilentlyContinue)) {
        Add-LocalGroupMember -Group "Users" -Member $Username
    }
}

function Stop-LajiTestUserProcesses {
    param([string]$Username = $Script:LajiTestUsername)

    $names = @("Laji", "LajiAgent", "laji", "Code")
    foreach ($name in $names) {
        Get-CimInstance Win32_Process -Filter "Name='$name.exe'" -ErrorAction SilentlyContinue |
            ForEach-Object {
                try {
                    $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction Stop
                    if ($owner.User -eq $Username) {
                        Write-Host "  stop $($_.Name) pid $($_.ProcessId) ($Username)" -ForegroundColor DarkYellow
                        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
                    }
                }
                catch {
                    # Ignore processes we cannot inspect (e.g. access denied on other sessions).
                }
            }
    }
    Start-Sleep -Milliseconds 400
}

function Clear-LajiTestUserData {
    param(
        [string]$ProfileRoot,
        [switch]$IncludeInstallDir
    )

    if (-not $ProfileRoot) {
        Write-Host "  profile not created yet (user never logged on) — nothing to clear" -ForegroundColor DarkGray
        return
    }

    $paths = Get-LajiTestDataPaths -ProfileRoot $ProfileRoot
    if (-not $IncludeInstallDir) {
        $installDir = Join-Path $ProfileRoot "AppData\Local\Programs\Laji"
        $paths = @($paths | Where-Object { $_ -ne $installDir })
    }

    foreach ($p in $paths) {
        if (-not (Test-Path $p)) { continue }
        Write-Host "  remove $p" -ForegroundColor DarkGray
        Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
    }

    $runDir = Join-Path $ProfileRoot "AppData\Local\laji\run"
    if (Test-Path $runDir) {
        Remove-Item -LiteralPath (Join-Path $runDir "daemon.endpoint") -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $runDir "daemon.pid") -Force -ErrorAction SilentlyContinue
    }
}

function Publish-LajiTestInstallerShare {
    param(
        [Parameter(Mandatory)][string]$InstallerPath,
        [string]$ShareRoot = $Script:LajiTestPublicShare
    )

    New-Item -ItemType Directory -Force -Path $ShareRoot | Out-Null
    $dest = Join-Path $ShareRoot "LajiAgent-Setup-with-Code.exe"
    Copy-Item -LiteralPath $InstallerPath -Destination $dest -Force
    return $dest
}

function Write-LajiTestInstructions {
    param(
        [string]$Username = $Script:LajiTestUsername,
        [string]$Password,
        [string]$SharedInstaller,
        [string]$ShareRoot = $Script:LajiTestPublicShare
    )

    $readme = @"
Laji packaged install test account
==================================

Account : $Username
Password: $Password

This account is for simulating a clean end-user install without touching your dev profile.

First-time setup
----------------
1. Win+L (or Start → user icon) → switch to $Username and sign in once (creates the profile).
2. Run the installer from:
   $SharedInstaller
   (same file also under $ShareRoot)
3. Open Laji Agent only — wait up to ~90s for daemon on first run (Defender may scan laji.exe).
4. Then open the embedded editor from Agent.

Reset before another test (run from your main account, elevated)
----------------------------------------------------------------
  npm run test:win:reset
  npm run test:win:reset -- -Uninstall

Collect logs on failure
-----------------------
  %LOCALAPPDATA%\laji\
  %APPDATA%\Laji Agent\logs\desktop.log
  Laji Code → Output → channel "Laji"
"@

    $readmePath = Join-Path $ShareRoot "README-laji-test.txt"
    Set-Content -LiteralPath $readmePath -Value $readme -Encoding UTF8
    Write-Host ""
    Write-Host $readme -ForegroundColor Cyan
    Write-Host ""
    Write-Host "README: $readmePath" -ForegroundColor DarkGray
}
