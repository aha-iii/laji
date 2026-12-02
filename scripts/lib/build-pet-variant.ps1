# 构建 laji-pet 冻结包（PyInstaller onedir）并交付到 <DevRoot>\laji-pet。
#
# 单独入口：npm run build:pet（scripts/build-pet.ps1，dot-source 本文件后调用
# Build-PetVariant）。build:win / dev:win 都不再重建它：--clean 一趟要两三分钟，
# 每次只改了 agent 壳也要陪着等；只有动过 packs/plugins/laji-pet 才需要跑一次。
#
# 失败一律 throw，由调用方决定怎么报（dev 脚本用红色 FAIL + exit 1）。

function Resolve-PetRobocopyExe {
    $exe = Join-Path $env:SystemRoot "System32\robocopy.exe"
    if (Test-Path $exe) { return $exe }
    $resolved = Get-Command robocopy -ErrorAction SilentlyContinue
    if (-not $resolved) { throw "robocopy.exe not found" }
    return $resolved.Source
}

function Build-PetVariant {
    # packs/plugins/laji-pet/src → 冻结包 → <DevRoot>\laji-pet\。
    # 交付到 userData 而不是仓库 bin/：pet-dsh 的 searchRoots 只从 <userData>/laji-pet
    # 探测可执行文件，bin/ 只是构建产物（也因此不进镜像同步）。
    param([string]$RepoRootPath, [string]$DevRootPath)

    $robocopyExe = Resolve-PetRobocopyExe
    $pluginRoot = Join-Path $RepoRootPath "packs\plugins\laji-pet"
    $builder = Join-Path $pluginRoot "build_laji_pet.py"
    if (-not (Test-Path $builder)) { throw "missing $builder" }
    # PyInstaller + PySide6 + grpc 只装在这个 venv 里；系统 python 不满足 spec。
    # 探测顺序：<DevRoot>\dsh-pet-src-venv → <RepoRoot>\.venvs\dsh-pet →
    # <RepoRoot 上两级>\.venvs\dsh-pet（RUNBOOK 的正式 venv 位置）。
    $python = $null
    foreach ($cand in @(
        (Join-Path $DevRootPath "dsh-pet-src-venv\Scripts\python.exe"),
        (Join-Path $RepoRootPath ".venvs\dsh-pet\Scripts\python.exe"),
        (Join-Path (Split-Path -Parent (Split-Path -Parent $RepoRootPath)) ".venvs\dsh-pet\Scripts\python.exe")
    )) {
        if (Test-Path $cand) { $python = $cand; break }
    }
    if ($null -eq $python) {
        Write-Host "  no pet build venv (tried dsh-pet-src-venv / .venvs\dsh-pet) — leaving the staged pet untouched" -ForegroundColor DarkYellow
        return
    }
    Write-Host "  using pet build venv: $python" -ForegroundColor DarkGray

    # PyInstaller 把进度写 stderr；Stop 会把它当成 terminating error。
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $python $builder
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevEap
    }
    if ($code -ne 0) { throw "build_laji_pet.py exited $code" }

    $built = Join-Path $pluginRoot "bin\laji-pet"
    if (-not (Test-Path (Join-Path $built "laji-pet.exe"))) {
        throw "pet variant output missing: $built"
    }
    $target = Join-Path $DevRootPath "laji-pet"
    # 旧实例会锁住 laji-pet.exe 与 _internal 里的 DLL：不先停掉，/MIR 就是一堆 ERROR 32
    # （实测 exe/libcrypto/libssl 全部复制失败，而 robocopy 仍会返回非致命的 exit code）。
    # 只停从交付目录起的那些，不碰开发机上其它位置在跑的实例。
    $targetNorm = $target.ToLowerInvariant()
    Get-Process -Name "laji-pet" -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            $procPath = $_.Path
            if ($procPath -and $procPath.ToLowerInvariant().StartsWith($targetNorm)) {
                $_.Kill()
                $null = $_.WaitForExit(5000)
            }
        }
        catch {}
    }
    Start-Sleep -Milliseconds 800
    # /MIR 而不是 /E：_internal 里删掉的模块不能留在新包里，否则冻结包 import 到旧文件。
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    $roboArgs = @($built, $target, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:2", "/W:2")
    & $robocopyExe @roboArgs | Out-Null
    $roboCode = $LASTEXITCODE
    if ($roboCode -ge 8) { throw "robocopy $built -> $target exited $roboCode" }
    Write-Host "  staged $target" -ForegroundColor DarkGray
}
