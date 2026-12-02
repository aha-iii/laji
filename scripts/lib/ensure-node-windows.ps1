# Select a Node.js version compatible with Vite 8 / Electron 44 on Windows.
# Uses nvm-windows (nvm4w) when available; otherwise validates node on PATH.

function Test-NerveNodeVersionOk {
    param([string]$Version)
    $v = ($Version -replace '^v', '').Trim()
    if ($v -eq '') { return $false }
    $parts = $v.Split('.') | ForEach-Object { [int]$_ }
    $major = $parts[0]
    $minor = if ($parts.Count -gt 1) { $parts[1] } else { 0 }
    if ($major -gt 22) { return $true }
    if ($major -eq 22 -and $minor -ge 12) { return $true }
    if ($major -eq 21) { return $true }
    if ($major -eq 20 -and $minor -ge 19) { return $true }
    return $false
}

function Initialize-NerveDevPath {
    $prepend = @(
        (Join-Path $env:SystemRoot "System32"),
        $env:SystemRoot,
        (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0"),
        "D:\soft\Git\cmd",
        "D:\soft\nvm4w\nodejs",
        "D:\soft\nvm",
        $env:NVM_SYMLINK,
        $env:NVM_HOME
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
    $env:Path = ($prepend + ($env:Path -split ';' | Where-Object { $_ })) -join ';'
}

function Get-NvmExePath {
    @(
        if ($env:NVM_HOME) { Join-Path $env:NVM_HOME "nvm.exe" } else { $null }
        "D:\soft\nvm\nvm.exe"
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}

function Get-NvmInstalledVersions {
    param([string]$NvmExe)
    $text = (& $NvmExe list 2>&1 | Out-String)
    $matches = [regex]::Matches($text, '(?<!\d)(\d+\.\d+\.\d+)(?!\d)')
    $versions = @()
    foreach ($m in $matches) {
        $ver = $m.Groups[1].Value
        if ($versions -notcontains $ver) { $versions += $ver }
    }
    return ,$versions
}

function Compare-NerveNodeVersion {
    param([string]$Left, [string]$Right)
    $lp = ($Left -replace '^v', '').Split('.') | ForEach-Object { [int]$_ }
    $rp = ($Right -replace '^v', '').Split('.') | ForEach-Object { [int]$_ }
    for ($i = 0; $i -lt 3; $i++) {
        $l = if ($i -lt $lp.Count) { $lp[$i] } else { 0 }
        $r = if ($i -lt $rp.Count) { $rp[$i] } else { 0 }
        if ($l -ne $r) { return $l - $r }
    }
    return 0
}

function Ensure-NerveNode {
    param([string]$RepoRoot)

    Initialize-NerveDevPath

    $current = (& node -p "process.versions.node" 2>$null)
    if ($current -and (Test-NerveNodeVersionOk $current)) {
        Write-Host "  node $current (PATH)" -ForegroundColor DarkGray
        return
    }

    $nvmExe = Get-NvmExePath
    if (-not $nvmExe) {
        throw "Node $(if ($current) { $current } else { '(missing)' }) is too old for Vite 8 (need >=20.19 or >=22.12). Install nvm-windows or upgrade Node."
    }

    $nvmrcPath = Join-Path $RepoRoot ".nvmrc"
    $want = "22"
    if (Test-Path $nvmrcPath) {
        $want = (Get-Content $nvmrcPath -Raw).Trim()
    }

    $installed = Get-NvmInstalledVersions -NvmExe $nvmExe
    $target = $null

    if ($installed -contains $want) {
        $target = $want
    }
    else {
        $compatible = @(
            $installed |
                Where-Object { Test-NerveNodeVersionOk $_ } |
                Sort-Object { [version]$_ } -Descending
        )
        if ($compatible.Count -gt 0) {
            $target = $compatible[0]
            Write-Host "  .nvmrc wants $want (not installed); using compatible Node $target" -ForegroundColor DarkYellow
        }
    }

    if (-not $target) {
        Write-Host "  nvm install $want (need >=20.19 or >=22.12)" -ForegroundColor Cyan
        & $nvmExe install $want
        if ($LASTEXITCODE -ne 0) {
            throw "nvm install $want failed (exit $LASTEXITCODE)"
        }
        $target = $want
    }

    Write-Host "  nvm use $target" -ForegroundColor DarkGray
    & $nvmExe use $target | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "nvm use $target failed (exit $LASTEXITCODE)"
    }

    $nodeHome = if ($env:NVM_SYMLINK -and (Test-Path $env:NVM_SYMLINK)) {
        $env:NVM_SYMLINK
    } else {
        "D:\soft\nvm4w\nodejs"
    }
    if (Test-Path $nodeHome) {
        $env:Path = "$nodeHome;" + (
            $env:Path -split ';' |
                Where-Object { $_ -and ($_ -notmatch '(\\|/)nodejs(\\|/)?$') } |
                Select-Object -Unique
        ) -join ';'
    }

    $active = (& node -p "process.versions.node" 2>$null)
    if (-not $active -or -not (Test-NerveNodeVersionOk $active)) {
        throw "After nvm use $target, node is still '$active' (need >=20.19 or >=22.12)."
    }
    Write-Host "  node $active (nvm)" -ForegroundColor DarkGray
}
