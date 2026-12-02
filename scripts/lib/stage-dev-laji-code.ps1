# Stage Laji Code next to the dev laji-agent app (resources/laji-code or laji-vscode).
# Called after dev-windows robocopy so MIR sync does not delete the bundle.
# Mirrors electron-builder combined layout (extraResources → laji-code).

function Invoke-StageDevLajiCode {
    param(
        [string]$RepoRoot,
        [string]$DevAppDir,
        [string]$CrossDir,
        [scriptblock]$Step,
        [scriptblock]$Fail
    )

    if (-not (Test-Path $DevAppDir)) {
        & $Fail "dev app dir missing: $DevAppDir (run dev-windows sync first)"
    }

    $codeMinSrc = Join-Path $RepoRoot "vendor\VSCode-win32-x64"
    $codeMinProduct = Join-Path $codeMinSrc "resources\app\product.json"
    $vscodeDevSrc = Join-Path $RepoRoot "vendor\vscode"
    $vscodeDevMain = Join-Path $vscodeDevSrc "out\main.js"
    $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
    if (-not (Test-Path $robocopy)) {
        $resolved = Get-Command robocopy -ErrorAction SilentlyContinue
        if (-not $resolved) { & $Fail "robocopy.exe not found" }
        $robocopy = $resolved.Source
    }

    if (Test-Path $codeMinProduct) {
        & $Step "stage Laji Code (vendor/VSCode-win32-x64 → dev resources/laji-code)"
        $dest = Join-Path $DevAppDir "resources\laji-code"
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        if (Test-Path $dest) {
            Remove-Item -Path $dest -Recurse -Force -ErrorAction SilentlyContinue
        }
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        $roboArgs = @($codeMinSrc, $dest, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        & $robocopy @roboArgs | Out-Null
        if ($LASTEXITCODE -ge 16) { & $Fail "robocopy laji-code exited $LASTEXITCODE" }
        if (-not (Test-Path (Join-Path $dest "resources\app\product.json"))) {
            & $Fail "laji-code staging incomplete (missing product.json)"
        }

        $embeddedBin = Join-Path $dest "resources\bin"
        New-Item -ItemType Directory -Force -Path $embeddedBin | Out-Null
        foreach ($name in @("laji.exe", "laji_host.dll", "libc++.dll", "libunwind.dll")) {
            $src = Join-Path $CrossDir $name
            if (-not (Test-Path $src)) { & $Fail "missing sidecar $src for embedded Code" }
            Copy-Item -Path $src -Destination (Join-Path $embeddedBin $name) -Force
        }
        Write-Host "  dev IDE bundle: $dest" -ForegroundColor DarkGray
        return
    }

    if (Test-Path $vscodeDevMain) {
        & $Step "stage Laji Code dev tree (vendor/vscode → dev resources/laji-vscode)"
        $ensureExt = Join-Path $RepoRoot "scripts\vscode\ensure-builtin-extension.ps1"
        if (Test-Path $ensureExt) {
            $windowsPs = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
            & $windowsPs -NoProfile -ExecutionPolicy Bypass -File $ensureExt
            if ($LASTEXITCODE -ne 0) { & $Fail "ensure-builtin-extension exited $LASTEXITCODE" }
        }
        $electronDir = Join-Path $vscodeDevSrc ".build\electron"
        $electronExe = Get-ChildItem -Path $electronDir -Filter "*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $electronExe) {
            & $Fail "vendor/vscode Electron missing — in vendor/vscode run: npm run electron"
        }
        $dest = Join-Path $DevAppDir "resources\laji-vscode"
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        if (Test-Path $dest) {
            Remove-Item -Path $dest -Recurse -Force -ErrorAction SilentlyContinue
        }
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        $exclude = @(".git", "node_modules\.cache", ".vscode-test")
        $roboArgs = @($vscodeDevSrc, $dest, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1")
        foreach ($x in $exclude) { $roboArgs += @("/XD", (Join-Path $vscodeDevSrc $x)) }
        & $robocopy @roboArgs | Out-Null
        if ($LASTEXITCODE -ge 16) { & $Fail "robocopy laji-vscode exited $LASTEXITCODE" }
        if (-not (Test-Path (Join-Path $dest "out\main.js"))) {
            & $Fail "laji-vscode staging incomplete (out/main.js missing)"
        }
        Write-Host "  dev IDE bundle: $dest (electron=$($electronExe.Name))" -ForegroundColor DarkGray
        return
    }

    & $Fail @"
Laji Code not built in repo. Run once:
  npm run vscode:dist     (minified → vendor/VSCode-win32-x64, recommended)
  — or —
  npm run start:laji:full (dev vendor/vscode compile)
Then re-run npm run build:win
"@
}
