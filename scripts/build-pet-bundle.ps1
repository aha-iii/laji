# 产出一个「可以直接发」的 Laji 桌宠安装包：桌宠 onedir + Laji Agent 安装包捆绑。
#
# npm run build:pet:bundle
# npm run build:pet:bundle -- -LajiAgentSetup "D:\downloads\Laji Agent-1.7.2-x64.exe"
# npm run build:pet:bundle -- -BuildPet            # 先重建桌宠冻结包（两三分钟）
#
# 一条命令从零出完整包：npm run build:pet:bundle:all
#   = -BuildPet -BuildAgent，即桌宠冻结包 + Laji Agent 安装包 + 捆绑安装包。
#   Agent 那一步会跑 WSL 交叉编译 + npm ci + electron-builder，十几分钟起步。
#
# 前置：Inno Setup 6（ISCC.exe）。缺失时脚本会给出安装命令后退出。
# 产物：<OutDir>\laji-pet-bundle-setup.exe —— 发给别人，双击装完既是桌宠，
# 「打工」也能直接拉起 Laji Agent（装到 %LOCALAPPDATA%\Programs\Laji Agent）。
#
# Laji Agent 安装包由 apps\laji-agent\scripts\build-windows.ps1 产出，落在
# apps\laji-agent\release\win\Laji Agent-<版本>-x64.exe（不是 dist）。

[CmdletBinding()]
param(
    # Laji Agent 的 NSIS 安装包；省略时自动取 apps\laji-agent\dist 里最新的 *Setup*.exe。
    [string]$LajiAgentSetup = "",
    # 桌宠 onedir 目录（含 laji-pet.exe 与 _internal）；省略时先看 <DevRoot>\laji-pet。
    [string]$PetDir = "",
    # 安装包输出目录；省略时用 packs\plugins\laji-pet\dist-onedir。
    [string]$OutDir = "",
    # dev 镜像根；只用来找 <DevRoot>\laji-pet 这份暂存的桌宠产物。
    [string]$DevRoot = "",
    # ISCC.exe 路径；省略时按常见安装位置探测。
    [string]$Iscc = "",
    # 先跑 scripts\lib\build-pet-variant.ps1 重建桌宠冻结包。
    [switch]$BuildPet,
    # 找不到 Agent 安装包时跑 build-windows.ps1 现场构建（WSL + electron-builder，十几分钟）。
    [switch]$BuildAgent,
    # -BuildAgent 时复用已有的 target\x86_64-pc-windows-gnullvm\release\*.exe，跳过交叉编译。
    [switch]$SkipCross
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir

function Step($msg) {
    Write-Host ""
    Write-Host "==> $msg" -ForegroundColor Cyan
}

function Stop-Build($msg) {
    Write-Host ""
    Write-Host "BUILD-PET-BUNDLE FAIL: $msg" -ForegroundColor Red
    exit 1
}

function Resolve-Iscc {
    param([string]$Explicit)

    if ($Explicit -ne "") {
        if (Test-Path $Explicit) { return (Resolve-Path $Explicit).Path }
        Stop-Build "ISCC not found at: $Explicit"
    }
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe") }
    $pf86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
    if ($pf86) { $candidates += (Join-Path $pf86 "Inno Setup 6\ISCC.exe") }
    $candidates += "E:\tools\InnoSetup6\ISCC.exe"
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
    }
    $command = Get-Command iscc.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    return ""
}

# Laji Agent 安装包由 scripts/build-windows.ps1 产出，落在 release\win（electron-builder 直出则是 release）：
# 单一形态：'Laji Agent Setup <ver>.exe'（合装，自带 Laji Code）。
function Find-AgentSetup {
    $dirs = @(
        (Join-Path $repoRoot "apps\laji-agent\release\win"),
        (Join-Path $repoRoot "apps\laji-agent\release")
    )
    foreach ($dir in $dirs) {
        if (-not (Test-Path $dir)) { continue }
        $found = Get-ChildItem -Path $dir -Filter "Laji Agent*.exe" -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notlike "*ninstall*" }
        # 按文件名里的版本号排，不用 mtime：旧包被复制一次就会刷新时间，能养出选中最旧的包。
        $ranked = $found |
            ForEach-Object {
                $m = [regex]::Match($_.Name, '(\d+\.\d+\.\d+)')
                [pscustomobject]@{
                    File = $_
                    Version = $(if ($m.Success) { [version]$m.Groups[1].Value } else { [version]'0.0.0' })
                }
            } |
            Sort-Object Version -Descending
        if (-not $ranked) { continue }
        # 合装包是唯一的 Windows 安装器（productName / executableName 一致，装完都是
        # {localappdata}\Programs\Laji Agent\LajiAgent.exe），直接取最新一个。
        $newest = $ranked | Select-Object -First 1
        return $newest.File.FullName
    }
    return ""
}

if ($DevRoot -eq "") {
    $DevRoot = Join-Path $env:LOCALAPPDATA "laji-dev"
}
if ($OutDir -eq "") {
    $OutDir = Join-Path $repoRoot "packs\plugins\laji-pet\dist-onedir"
}

$issPath = Join-Path $repoRoot "packs\plugins\laji-pet\src\packaging\dsh-pet.iss"
if (-not (Test-Path $issPath)) { Stop-Build "missing installer script: $issPath" }

if ($BuildPet) {
    Step "build pet variant (PyInstaller onedir)"
    . (Join-Path $scriptDir "lib\build-pet-variant.ps1")
    try {
        Build-PetVariant -RepoRootPath $repoRoot -DevRootPath $DevRoot
    }
    catch {
        Stop-Build "Build-PetVariant: $($_.Exception.Message)"
    }
}

Step "resolve pet onedir"
if ($PetDir -eq "") {
    $staged = Join-Path $DevRoot "laji-pet"
    $built = Join-Path $repoRoot "packs\plugins\laji-pet\bin\laji-pet"
    if (Test-Path (Join-Path $staged "laji-pet.exe")) {
        $PetDir = $staged
    }
    elseif (Test-Path (Join-Path $built "laji-pet.exe")) {
        $PetDir = $built
    }
    else {
        Stop-Build ("no pet bundle found. Run 'npm run build:pet', or pass -PetDir. " +
            "Looked in: $staged ; $built")
    }
}
$PetDir = (Resolve-Path $PetDir).Path
if (-not (Test-Path (Join-Path $PetDir "laji-pet.exe"))) {
    Stop-Build "not a pet onedir bundle (laji-pet.exe missing): $PetDir"
}
if (-not (Test-Path (Join-Path $PetDir "_internal"))) {
    Stop-Build "not a pet onedir bundle (_internal missing): $PetDir"
}
Write-Host "  pet: $PetDir" -ForegroundColor DarkGray

Step "resolve Laji Agent installer"
if ($LajiAgentSetup -eq "") { $LajiAgentSetup = Find-AgentSetup }
if ($LajiAgentSetup -ne "") { Write-Host "  found: $LajiAgentSetup" -ForegroundColor DarkGray }

# ISCC 探测放在 Agent 构建之前：缺 ISCC 时立刻失败，不白等十几分钟构建。
$Iscc = Resolve-Iscc -Explicit $Iscc
if ($Iscc -eq "") {
    Stop-Build ("Inno Setup 6 (ISCC.exe) not found. Install it first: " +
        "'choco install innosetup -y' or https://jrsoftware.org/isdl.php , then re-run. " +
        "Or pass -Iscc <path to ISCC.exe>.")
}

# iss 的 [Languages] 引用 ChineseSimplified.isl，而 Inno 官方安装包不带它（非官方翻译）。
# 补法与 CI 一致：packs/plugins/laji-pet/src/.github/workflows/build-windows.yml。
$langFile = Join-Path (Split-Path -Parent $Iscc) 'Languages\ChineseSimplified.isl'
if (-not (Test-Path $langFile)) {
    Write-Host "  ChineseSimplified.isl missing, downloading (CI does the same)..." -ForegroundColor DarkYellow
    $langUrl = 'https://raw.githubusercontent.com/jrsoftware/issrc/main/Files/Languages/ChineseSimplified.isl'
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $langUrl -OutFile $langFile -UseBasicParsing
    }
    catch {
        Stop-Build ("could not download ChineseSimplified.isl ($langUrl) to $langFile : " +
            $_.Exception.Message + ". Fetch it manually or install Inno with that language.")
    }
}

if (($LajiAgentSetup -eq "") -and $BuildAgent) {
    $buildWindows = Join-Path $repoRoot "apps\laji-agent\scripts\build-windows.ps1"
    if (-not (Test-Path $buildWindows)) { Stop-Build "missing agent build script: $buildWindows" }
    Write-Host "  没找到现成安装包，开始构建（约十几分钟；会清空 apps\laji-agent\release）" -ForegroundColor DarkYellow
    $bwArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $buildWindows,
        "-Targets", "nsis", "-SkipPortableZip")
    if ($SkipCross) { $bwArgs += "-SkipCross" }
    & powershell.exe @bwArgs
    if ($LASTEXITCODE -ne 0) { Stop-Build "build-windows.ps1 exited with code $LASTEXITCODE" }
    $LajiAgentSetup = Find-AgentSetup
}
if ($LajiAgentSetup -eq "") {
    Stop-Build ("no Laji Agent installer found in apps\laji-agent\release\win " +
        "(expected 'Laji Agent Setup <version>.exe'). Build one with " +
        "'powershell -File apps\laji-agent\scripts\build-windows.ps1', " +
        "re-run with -BuildAgent, or pass -LajiAgentSetup <path>.")
}
$LajiAgentSetup = (Resolve-Path $LajiAgentSetup).Path
$LajiAgentSetupName = [IO.Path]::GetFileName($LajiAgentSetup)
# 版本从文件名解析：electron-builder 安装器 exe 自身的 file version 不是产品版本，
# 而 iss 要用它判断「对方已装的那份是不是比捆绑包旧」。
$agentVerMatch = [regex]::Match($LajiAgentSetupName, '\d+\.\d+\.\d+')
if (-not $agentVerMatch.Success) {
    Stop-Build ("cannot parse Laji Agent version from '$LajiAgentSetupName' " +
        "(expected something like 'Laji Agent Setup 1.7.2.exe').")
}
$agentVersion = $agentVerMatch.Value
$agentSetupMb = [math]::Round((Get-Item $LajiAgentSetup).Length / 1MB, 1)
Write-Host "  laji agent: $LajiAgentSetup ($agentSetupMb MB, v$agentVersion)" -ForegroundColor DarkGray

Step "read pet version"
$version = "0.0.0"
$initPy = Join-Path $repoRoot "packs\plugins\laji-pet\src\pet\__init__.py"
if (Test-Path $initPy) {
    $match = Select-String -Path $initPy -Pattern "^__version__\s*=\s*'([^']+)'" | Select-Object -First 1
    if ($match) { $version = $match.Matches[0].Groups[1].Value }
}
Write-Host "  version: $version" -ForegroundColor DarkGray

Step "compile bundled installer (Inno Setup)"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
$baseName = "laji-pet-bundle-setup"

# /D 覆盖 iss 里的 #ifndef 默认值；/O /F 覆盖 OutputDir / OutputBaseFilename。
# 桌宠显示名保持 ASCII：iss 是 UTF-8 无 BOM，Inno 按 ANSI 读取字符串字面量。
$isccArgs = @(
    "/DBundleLajiAgent=1",
    "/DLajiAgentSetup=$LajiAgentSetup",
    "/DLajiAgentSetupName=$LajiAgentSetupName",
    "/DLajiAgentVersion=$agentVersion",
    "/DMyAppShortName=laji-pet",
    "/DMyAppExeName=laji-pet.exe",
    "/DMyAppDir=$PetDir",
    "/DMyAppDisplay=Laji Pet",
    "/DMyAppVersion=$version",
    "/O$OutDir",
    "/F$baseName",
    $issPath
)
& $Iscc @isccArgs
if ($LASTEXITCODE -ne 0) {
    Stop-Build "ISCC exited with code $LASTEXITCODE"
}

$setupExe = Join-Path $OutDir "$baseName.exe"
if (-not (Test-Path $setupExe)) {
    Stop-Build "installer was not produced: $setupExe"
}
$setupMb = [math]::Round((Get-Item $setupExe).Length / 1MB, 1)

Write-Host ""
Write-Host "READY TO SHIP: $setupExe ($setupMb MB)" -ForegroundColor Green
Write-Host "  pet ${version}: $PetDir" -ForegroundColor DarkGray
Write-Host "  laji agent:   $LajiAgentSetup" -ForegroundColor DarkGray
Write-Host "  对方双击安装即可；Laji Agent 会先静默装到 %LOCALAPPDATA%\Programs\Laji Agent，" -ForegroundColor DarkGray
Write-Host "  装过（该路径已有 LajiAgent.exe）则跳过，不会再装一份。" -ForegroundColor DarkGray
