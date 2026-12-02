# Dot-source helper: nested PowerShell when PATH lacks powershell.exe (common in IDE terminals).

function Get-WindowsPowerShellExe {
    $exe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    if (-not (Test-Path $exe)) {
        throw "powershell.exe not found at $exe"
    }
    return $exe
}

function Invoke-WindowsPowerShell {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$ArgumentList
    )
    $exe = Get-WindowsPowerShellExe
    & $exe -NoProfile @ArgumentList | Out-Host
    $code = $LASTEXITCODE
    if ($null -eq $code) { $code = 0 }
    return [int]$code
}
