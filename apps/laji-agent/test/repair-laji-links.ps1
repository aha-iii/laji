# Run with Windows PowerShell. All shortcuts and executables are temporary.
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ("Laji links " + [guid]::NewGuid())
$repair = Join-Path $PSScriptRoot '..\build\repair-laji-links.ps1'
$old = "$fixture\old\LajiAgent.exe"
$target = "$fixture\new\Laji.exe"
$shell = New-Object -ComObject WScript.Shell
New-Item -ItemType Directory -Path "$fixture\old","$fixture\new" | Out-Null
try {
    New-Item -ItemType File -Path $target | Out-Null
    function New-TestLink($name, $exe, $icon) {
        $link = $shell.CreateShortcut("$fixture\$name.lnk")
        $link.TargetPath = $exe
        $link.WorkingDirectory = Split-Path -Parent $exe
        $link.IconLocation = "$icon,0"
        $link.Arguments = '--test'
        $link.Save()
    }
    New-TestLink 'Laji' $old $old
    New-TestLink 'Laji Agent' $target $old
    New-TestLink 'Laji custom' $old "$fixture\custom.ico"
    New-TestLink 'Laji other' "$fixture\other\Laji.exe" $old
    New-TestLink 'Laji CLI' "$fixture\new\resources\bin\laji.exe" $old
    foreach ($expected in 10,0) {
        & $repair -Target $target -PreviousDirectory "$fixture\old\." -LinkDirectories @($fixture)
        if ($LASTEXITCODE -ne $expected) { throw "Expected $expected, got $LASTEXITCODE" }
    }
    foreach ($name in 'Laji','Laji Agent','Laji custom') {
        $link = $shell.CreateShortcut("$fixture\$name.lnk")
        $icon = if ($name -eq 'Laji custom') { "$fixture\custom.ico" } else { $target }
        if ($link.TargetPath -ne $target -or $link.WorkingDirectory -ne "$fixture\new" -or
            $link.Arguments -ne '--test' -or $link.IconLocation.Split(',')[0] -ne $icon) {
            throw "Unexpected shortcut properties for $name"
        }
    }
    foreach ($name in 'Laji other','Laji CLI') {
        if ($shell.CreateShortcut("$fixture\$name.lnk").TargetPath -eq $target) {
            throw "Unrelated shortcut changed: $name"
        }
    }
    Write-Host 'Shortcut repair passed'
} finally {
    Remove-Item -LiteralPath $fixture -Recurse -Force
}
