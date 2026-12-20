# 中控安装（Windows 版）：检查并安装需要的工具。可以重复运行，已经装好的会跳过。
[CmdletBinding()]
param(
    [switch]$Yes,
    [switch]$NoPause,
    [switch]$SkipTools
)

. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-ZkConsole

$zkHome = Get-ZkHome
$stateDir = Join-Path $zkHome 'state'
if (-not [System.IO.Directory]::Exists($stateDir)) {
    [void][System.IO.Directory]::CreateDirectory($stateDir)
}
$reportPath = Join-Path $stateDir 'setup-report.txt'
Write-ZkUtf8NoBom -Path $reportPath -Content ''

function Write-Log {
    param([AllowEmptyString()][string]$Message = '')
    Write-Host $Message
    Append-ZkUtf8NoBom -Path $reportPath -Content ($Message + "`r`n")
}

function Write-Title {
    param([Parameter(Mandatory = $true)][string]$Text)
    Write-Host ''
    Write-Host $Text -ForegroundColor Cyan
    Append-ZkUtf8NoBom -Path $reportPath -Content ("`r`n## " + $Text + "`r`n")
}

function Write-Ok {
    param([string]$Message)
    Write-Log ("  ✅ " + $Message)
}

function Write-Warn {
    param([string]$Message)
    Write-Log ("  ⚠️  " + $Message)
}

function Write-Bad {
    param([string]$Message)
    Write-Log ("  ❌ " + $Message)
}

function Ask-Install {
    param([string]$Message)
    if ($Yes) {
        Write-Log ("  " + $Message + " [Y/n] Y（已自动同意）")
        return $true
    }
    return (Confirm-ZkAction -Message $Message)
}

function Finish-Install {
    param([int]$ExitCode = 0)
    Write-Host ''
    Write-Host ("报告已保存到：" + $reportPath)
    Wait-ZkPause -NoPause:$NoPause
    exit $ExitCode
}

function Get-WindowsBuildInfo {
    $productName = 'Windows'
    $displayVer = ''
    $major = [System.Environment]::OSVersion.Version.Major
    $build = [System.Environment]::OSVersion.Version.Build
    try {
        $cv = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        if ($cv.ProductName) { $productName = [string]$cv.ProductName }
        if ($cv.DisplayVersion) {
            $displayVer = [string]$cv.DisplayVersion
        } elseif ($cv.ReleaseId) {
            $displayVer = [string]$cv.ReleaseId
        }
        if ($cv.CurrentBuildNumber) {
            $parsedBuild = 0
            if ([int]::TryParse([string]$cv.CurrentBuildNumber, [ref]$parsedBuild) -and $parsedBuild -gt 0) {
                $build = $parsedBuild
            }
        }
        if ($cv.CurrentMajorVersionNumber) {
            $major = [int]$cv.CurrentMajorVersionNumber
        }
    } catch {}
    return [pscustomobject]@{
        ProductName    = $productName
        DisplayVersion = $displayVer
        Major          = $major
        Build          = $build
    }
}

function Test-InOneDrive {
    param([string]$TargetPath)
    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return $false }
    $normTarget = [System.IO.Path]::GetFullPath($TargetPath).TrimEnd('\')
    foreach ($envVar in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
        if ([string]::IsNullOrWhiteSpace($envVar)) { continue }
        try {
            $normOd = [System.IO.Path]::GetFullPath($envVar).TrimEnd('\')
            if ($normTarget.Equals($normOd, [System.StringComparison]::OrdinalIgnoreCase) -or
                $normTarget.StartsWith($normOd + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
                return $true
            }
        } catch {}
    }
    if ($normTarget -match '(?i)(^|\\)OneDrive(\s*-\s*[^\\]+)?(\\|$)') {
        return $true
    }
    return $false
}

function Get-NodeMajorVersion {
    param([string]$NodeBin)
    if ([string]::IsNullOrWhiteSpace($NodeBin)) {
        return [pscustomobject]@{ Raw = ''; Major = 0 }
    }
    $res = Invoke-ZkProcess -FilePath $NodeBin -ArgumentList @('--version') -TimeoutSec 15 -CloseStdin
    $line = ''
    if ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.Stdout)) {
        $line = ($res.Stdout -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1).Trim()
    }
    $major = 0
    if ($line -match '^v(\d+)') {
        $major = [int]$Matches[1]
    }
    return [pscustomobject]@{ Raw = $line; Major = $major }
}

function Test-DirInPathString {
    param([string]$TargetDir, [string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($TargetDir) -or [string]::IsNullOrWhiteSpace($PathValue)) { return $false }
    $normTarget = [Environment]::ExpandEnvironmentVariables($TargetDir).Trim().TrimEnd('\')
    foreach ($entry in ($PathValue -split ';')) {
        $trimmed = $entry.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
        $expanded = [Environment]::ExpandEnvironmentVariables($trimmed).Trim().TrimEnd('\')
        if ([string]::Equals($expanded, $normTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Test-DirInSystemOrUserPath {
    param([string]$TargetDir)
    $curUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $curMachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    return ((Test-DirInPathString -TargetDir $TargetDir -PathValue $curUserPath) -or
            (Test-DirInPathString -TargetDir $TargetDir -PathValue $curMachinePath))
}

function Add-UserPathDirectory {
    param([Parameter(Mandatory = $true)][string]$Directory)
    $envKey = $null
    try {
        $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        if ($null -eq $envKey) {
            $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
        }
        $rawPath = $envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $rawPath) { $rawPath = '' }
        $rawPath = [string]$rawPath

        $valueKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        try {
            $existingKind = $envKey.GetValueKind('Path')
            if ($existingKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
                $valueKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
            } else {
                $valueKind = $existingKind
            }
        } catch {
            $valueKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        }

        if ([string]::IsNullOrWhiteSpace($rawPath)) {
            $newPath = $Directory
        } elseif ($rawPath.EndsWith(';')) {
            $newPath = $rawPath + $Directory
        } else {
            $newPath = $rawPath + ';' + $Directory
        }
        $envKey.SetValue('Path', $newPath, $valueKind)
    } catch {
        # 没有这个 catch，读取出错时 PowerShell 会接着往下走，把用户原来的 PATH 覆盖掉
        throw
    } finally {
        if ($null -ne $envKey) { try { $envKey.Close() } catch {} }
    }

    # 通过设置并删除临时用户环境变量，触发系统广播环境变量变更
    $pingVar = 'ZK_PATH_REFRESH_' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    try {
        [Environment]::SetEnvironmentVariable($pingVar, '1', 'User')
    } finally {
        try { [Environment]::SetEnvironmentVariable($pingVar, $null, 'User') } catch {}
    }
    Update-ZkProcessPath
}

function Ensure-UserPathDir {
    param(
        [Parameter(Mandatory = $true)][string]$DirPath,
        [Parameter(Mandatory = $true)][string]$WarnMessage,
        [Parameter(Mandatory = $true)][string]$AskMessage,
        [string]$AlreadyOkMessage = '',
        [string]$NoteAfter = ''
    )
    if (Test-DirInSystemOrUserPath -TargetDir $DirPath) {
        if (-not [string]::IsNullOrWhiteSpace($AlreadyOkMessage)) {
            Write-Ok $AlreadyOkMessage
        }
        return $true
    }
    Write-Warn $WarnMessage
    if (Ask-Install $AskMessage) {
        try {
            Add-UserPathDirectory -Directory $DirPath
        } catch {
            Write-Warn ("没能改用户 PATH（原来的内容没动）：" + $_.Exception.Message)
            return $false
        }
        Write-Ok ("已将 " + $DirPath + " 追加到用户 PATH")
        if (-not [string]::IsNullOrWhiteSpace($NoteAfter)) {
            Write-Log ("     " + $NoteAfter)
        }
        return $true
    }
    return $false
}

function Get-FirstOutputLine {
    param([string]$Stdout, [string]$Stderr)
    $combined = ''
    if (-not [string]::IsNullOrWhiteSpace($Stdout)) {
        $combined = $Stdout
    } elseif (-not [string]::IsNullOrWhiteSpace($Stderr)) {
        $combined = $Stderr
    }
    if ([string]::IsNullOrWhiteSpace($combined)) { return '' }
    $line = ($combined -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1)
    if ($null -eq $line) { return '' }
    return $line.Trim()
}

$winInfo = Get-WindowsBuildInfo
$arch = $env:PROCESSOR_ARCHITECTURE
if ([string]::IsNullOrWhiteSpace($arch)) { $arch = 'unknown' }
$verDesc = $winInfo.ProductName
if (-not [string]::IsNullOrWhiteSpace($winInfo.DisplayVersion)) {
    $verDesc = "$($verDesc) $($winInfo.DisplayVersion)"
}

Write-Log ("中控安装报告 " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Write-Log ("系统：" + $verDesc + "（Build " + $winInfo.Build + "，" + $arch + "）")
Write-Log ("PowerShell：" + $PSVersionTable.PSVersion.ToString() + "（" + $PSVersionTable.PSEdition + "）")
Write-Log ("中控目录：" + $zkHome)

# ---------- 1. 系统版本与安装位置 ----------
Write-Title '1. 系统版本与安装位置'
if ($winInfo.Major -lt 10 -or ($winInfo.Major -eq 10 -and $winInfo.Build -lt 17763)) {
    Write-Bad ("当前系统版本过低（Build " + $winInfo.Build + "），中控需要 Windows 10 1809（Build 17763）或 Windows 11 及以上版本，暂不支持当前系统。")
    Finish-Install 1
}
Write-Ok ("系统版本满足要求（Build " + $winInfo.Build + "）")

$userProfile = $env:USERPROFILE
if ([string]::IsNullOrWhiteSpace($userProfile)) {
    $userProfile = [Environment]::GetFolderPath('UserProfile')
}
$suggestedDir = Join-Path $userProfile 'General'

if (Test-InOneDrive -TargetPath $zkHome) {
    Write-Warn ("中控当前放在 OneDrive 同步的文件夹里（" + $zkHome + "），同步会锁文件、可能丢改动，建议挪到 " + $suggestedDir)
} else {
    Write-Ok '不在 OneDrive 同步目录下'
}

if ($zkHome.Length -gt 80) {
    Write-Warn ("中控所在路径较长（当前 " + $zkHome.Length + " 个字符，超过 80 个字符），部分 Windows 工具可能出错，建议挪到更短的路径（例如 " + $suggestedDir + "）")
} else {
    Write-Ok ("路径长度正常（" + $zkHome.Length + " 个字符）")
}

# 解除解压后脚本可能携带的「来自网络」标记
$unblockedCount = 0
foreach ($f in @(Get-ChildItem -LiteralPath $zkHome -Filter '*.cmd' -File -ErrorAction SilentlyContinue)) {
    try {
        Unblock-File -LiteralPath $f.FullName -ErrorAction SilentlyContinue
        $unblockedCount++
    } catch {}
}
$winScriptsDir = Join-Path $zkHome 'win'
if ([System.IO.Directory]::Exists($winScriptsDir)) {
    foreach ($f in @(Get-ChildItem -LiteralPath $winScriptsDir -Filter '*.ps1' -File -ErrorAction SilentlyContinue)) {
        try {
            Unblock-File -LiteralPath $f.FullName -ErrorAction SilentlyContinue
            $unblockedCount++
        } catch {}
    }
}
Write-Ok ("已检查并解除本目录脚本的「来自网络」标记（" + $unblockedCount + " 个文件）")

# ---------- 2. 基础工具：Node.js、Git ----------
Write-Title '2. 基础工具：Node.js、Git'
Update-ZkProcessPath
$wingetBin = Find-ZkCommandInPath -Names @('winget.exe', 'winget')

$nodeBin = Find-ZkNode
$nodeInfo = Get-NodeMajorVersion -NodeBin $nodeBin
if ($nodeBin -and $nodeInfo.Major -ge 22) {
    Write-Ok ("Node.js " + $nodeInfo.Raw + "（" + $nodeBin + "）")
} else {
    if ($nodeBin) {
        Write-Warn ("当前 Node.js 版本为 " + $nodeInfo.Raw + "，低于中控要求的 22")
    } else {
        Write-Warn '没装 Node.js（需要 22 及以上版本）'
    }
    if (-not $wingetBin) {
        Write-Bad '系统里没有 winget，无法自动安装 Node.js。'
        Write-Log '     请前往官网下载安装 Node.js 22 及以上 LTS 版本：https://nodejs.org/'
        Finish-Install 1
    }
    if (Ask-Install '用 winget 安装 Node.js LTS（OpenJS.NodeJS.LTS）？') {
        Invoke-ZkPassthrough -FilePath $wingetBin -ArgumentList @('install', '--id', 'OpenJS.NodeJS.LTS', '-e', '--accept-source-agreements', '--accept-package-agreements')
        $rc = $global:ZkLastExitCode
        if ($rc -ne 0) {
            Write-Warn ("winget 安装 Node.js 返回退出码 " + $rc + "，下面以实际检测结果为准。")
        }
        Update-ZkProcessPath
        $nodeBin = Find-ZkNode
        $nodeInfo = Get-NodeMajorVersion -NodeBin $nodeBin
        if (-not $nodeBin -or $nodeInfo.Major -lt 22) {
            Write-Bad 'Node.js 安装失败或版本仍低于 22。请前往官网下载安装：https://nodejs.org/'
            Finish-Install 1
        }
        Write-Ok ("Node.js 装好了：" + $nodeInfo.Raw + "（" + $nodeBin + "）")
    } else {
        Write-Bad '没装 Node.js 22 及以上版本，中控跑不起来'
        Finish-Install 1
    }
}

$gitBin = Find-ZkGit
if ($gitBin) {
    $gitVerRes = Invoke-ZkProcess -FilePath $gitBin -ArgumentList @('--version') -TimeoutSec 15 -CloseStdin
    $gitVer = Get-FirstOutputLine -Stdout $gitVerRes.Stdout -Stderr $gitVerRes.Stderr
    Write-Ok ($gitVer + "（" + $gitBin + "）")
} else {
    Write-Warn '没装 Git。没有 Git 中控跑不起来（写代码要用隔离副本），它还带 Claude Code 要用的 Git Bash。'
    if (-not $wingetBin) {
        Write-Bad '系统里没有 winget，无法自动安装 Git。'
        Write-Log '     请前往官网下载安装 Git for Windows：https://git-scm.com/download/win'
        Finish-Install 1
    }
    if (Ask-Install '用 winget 安装 Git（Git.Git）？') {
        Invoke-ZkPassthrough -FilePath $wingetBin -ArgumentList @('install', '--id', 'Git.Git', '-e', '--accept-source-agreements', '--accept-package-agreements')
        $rc = $global:ZkLastExitCode
        if ($rc -ne 0) {
            Write-Warn ("winget 安装 Git 返回退出码 " + $rc + "，下面以实际检测结果为准。")
        }
        Update-ZkProcessPath
        $gitBin = Find-ZkGit
        if (-not $gitBin) {
            Write-Bad 'Git 安装失败。请前往官网下载安装：https://git-scm.com/download/win'
            Finish-Install 1
        }
        $gitVerRes = Invoke-ZkProcess -FilePath $gitBin -ArgumentList @('--version') -TimeoutSec 15 -CloseStdin
        $gitVer = Get-FirstOutputLine -Stdout $gitVerRes.Stdout -Stderr $gitVerRes.Stderr
        Write-Ok ("Git 装好了：" + $gitVer + "（" + $gitBin + "）")
    } else {
        Write-Bad '没装 Git，中控跑不起来'
        Finish-Install 1
    }
}

# 检查用户级 Git 长路径设置
$longPathsRes = Invoke-ZkProcess -FilePath $gitBin -ArgumentList @('config', '--global', '--get', 'core.longpaths') -TimeoutSec 15 -CloseStdin
$longPathsVal = (Get-FirstOutputLine -Stdout $longPathsRes.Stdout -Stderr '').ToLowerInvariant()
if ($longPathsVal -eq 'true') {
    Write-Ok 'Git 长路径支持（core.longpaths）已开启'
} else {
    Write-Warn 'Git 还没开启长路径支持（core.longpaths），Windows 上路径较深时可能报错。'
    if (Ask-Install '开启当前用户的 Git 长路径支持（git config --global core.longpaths true）？') {
        $setLpRes = Invoke-ZkProcess -FilePath $gitBin -ArgumentList @('config', '--global', 'core.longpaths', 'true') -TimeoutSec 15 -CloseStdin
        if ($setLpRes.ExitCode -eq 0) {
            Write-Ok '已开启 Git 长路径支持（core.longpaths = true）'
        } else {
            Write-Warn '没能开启 Git 长路径支持，可稍后手动运行：git config --global core.longpaths true'
        }
    }
}

# 检查 Git 提交身份（照 Mac 版写）
$gitEmailRes = Invoke-ZkProcess -FilePath $gitBin -ArgumentList @('config', '--global', '--get', 'user.email') -TimeoutSec 15 -CloseStdin
$gitEmail = Get-FirstOutputLine -Stdout $gitEmailRes.Stdout -Stderr ''
if ([string]::IsNullOrWhiteSpace($gitEmail)) {
    Write-Warn 'git 还没设置提交用的名字和邮箱。Claude Code 提交代码时会用「中控」这个名字代替。'
    Write-Log '     想用自己的名字，在终端运行：git config --global user.name "你的名字" 和 git config --global user.email "你的邮箱"'
}

$missingTools = $false

# ---------- 3. Claude Code ----------
Write-Title '3. Claude Code（主控）'
$claudeBin = Find-ZkClaude
if (-not $claudeBin) {
    Write-Warn '没装 Claude Code'
    if ($SkipTools) {
        Write-Log '  已指定 -SkipTools，跳过安装 Claude Code'
    } elseif (Ask-Install '用官方命令安装 Claude Code？') {
        Invoke-ZkRemoteInstallScript -Url 'https://claude.ai/install.ps1'
        $rc = $global:ZkLastExitCode
        if ($rc -ne 0) {
            Write-Warn ("Claude Code 安装命令返回退出码 " + $rc + "，下面以实际检测结果为准。")
        }
        Update-ZkProcessPath
        $claudeBin = Find-ZkClaude
    }
}
if ($claudeBin) {
    $cvRes = Invoke-ZkProcess -FilePath $claudeBin -ArgumentList @('--version') -TimeoutSec 20 -CloseStdin
    $cv = Get-FirstOutputLine -Stdout $cvRes.Stdout -Stderr $cvRes.Stderr
    Write-Ok ("Claude Code " + $cv + "（" + $claudeBin + "）")

    $claudeDir = [System.IO.Path]::GetDirectoryName($claudeBin)
    [void](Ensure-UserPathDir -DirPath $claudeDir -WarnMessage ("Claude Code 所在目录（" + $claudeDir + "）不在你的用户 PATH 里，新开终端直接运行 claude 可能找不到。") -AskMessage ("把 " + $claudeDir + " 追加到你的用户 PATH？"))
} else {
    Write-Bad 'Claude Code 没装上'
    $missingTools = $true
}

$claudeSettingsPath = Join-Path $userProfile '.claude\settings.json'
if ([System.IO.File]::Exists($claudeSettingsPath)) {
    try {
        $settingsText = [System.IO.File]::ReadAllText($claudeSettingsPath, (Get-ZkUtf8NoBom))
        $matchesFound = [regex]::Matches($settingsText, '"ANTHROPIC_[A-Z_]*"')
        $keySet = New-Object 'System.Collections.Generic.SortedSet[string]'
        foreach ($m in $matchesFound) {
            [void]$keySet.Add($m.Value)
        }
        if ($keySet.Count -gt 0) {
            Write-Log ("  Claude Code 设置里有这些接口相关的键：" + (($keySet | ForEach-Object { $_ }) -join ' '))
        }
        if ($settingsText.Contains('"ANTHROPIC_BASE_URL"')) {
            Write-Warn '设置里有 ANTHROPIC_BASE_URL：Claude Code 现在可能走的是第三方接口（比如 CC Switch 配的），不是你的 Claude 订阅。'
        }
    } catch {}
}
if (-not [string]::IsNullOrEmpty($env:ANTHROPIC_BASE_URL)) {
    Write-Warn '终端环境里设置了 ANTHROPIC_BASE_URL，Claude Code 可能不走你的订阅。'
}
if (-not [string]::IsNullOrEmpty($env:ANTHROPIC_API_KEY)) {
    Write-Warn '终端环境里设置了 ANTHROPIC_API_KEY，Claude Code 可能按 API 计费，而不是用你的订阅。'
}

# ---------- 4. Codex ----------
Write-Title '4. Codex 命令行（写代码 / 审查）'
$codexBin = Find-ZkCodex -NodePath $nodeBin
if (-not $codexBin) {
    Write-Warn '没装 Codex 命令行'
    if ($SkipTools) {
        Write-Log '  已指定 -SkipTools，跳过安装 Codex 命令行'
    } elseif (Ask-Install '用 npm 安装 Codex 命令行（@openai/codex）？') {
        $npmBin = Find-ZkNpm -NodePath $nodeBin
        if (-not $npmBin) {
            Write-Bad '没找到 npm，无法安装 Codex 命令行'
        } else {
            Invoke-ZkPassthrough -FilePath $npmBin -ArgumentList @('install', '-g', '@openai/codex', '--no-audit', '--no-fund', '--loglevel=error')
            $rc = $global:ZkLastExitCode
            if ($rc -ne 0) {
                Write-Warn ("npm 安装 Codex 返回退出码 " + $rc + "，下面以实际检测结果为准。")
            }
            Update-ZkProcessPath
            $codexBin = Find-ZkCodex -NodePath $nodeBin
        }
    }
}

$ignoreUserConfig = $false
if ($codexBin) {
    $cxvRes = Invoke-ZkProcess -FilePath $codexBin -ArgumentList @('--version') -TimeoutSec 20 -CloseStdin
    $cxv = Get-FirstOutputLine -Stdout $cxvRes.Stdout -Stderr $cxvRes.Stderr
    Write-Ok ($cxv + "（" + $codexBin + "）")

    $loginRes = Invoke-ZkProcess -FilePath $codexBin -ArgumentList @('login', 'status') -TimeoutSec 20 -CloseStdin
    $loginLine = Get-FirstOutputLine -Stdout $loginRes.Stdout -Stderr $loginRes.Stderr
    Write-Log ("  登录状态：" + $loginLine)

    $helpRes = Invoke-ZkProcess -FilePath $codexBin -ArgumentList @('exec', '--help') -TimeoutSec 20 -CloseStdin
    $helpText = $helpRes.Stdout + "`n" + $helpRes.Stderr
    if ($helpText.Contains('--ignore-user-config')) {
        $ignoreUserConfig = $true
        Write-Ok '支持 --ignore-user-config：派活时不加载你自己的 Codex 配置'
    }

    $codexHome = $env:CODEX_HOME
    if ([string]::IsNullOrWhiteSpace($codexHome)) {
        $codexHome = Join-Path $userProfile '.codex'
    }
    $codexConfigPath = Join-Path $codexHome 'config.toml'
    if ([System.IO.File]::Exists($codexConfigPath)) {
        try {
            $cfgLines = [System.IO.File]::ReadAllLines($codexConfigPath, (Get-ZkUtf8NoBom))
            $picked = @($cfgLines | Where-Object { $_ -match '^\s*(model|model_provider|model_reasoning_effort|sandbox_mode|approval_policy)\s*=' })
            if ($picked.Count -gt 0) {
                $joined = ($picked -join ' ')
                Write-Log ("  你的 Codex 配置里：" + $joined)
                if ($joined.Contains('danger-full-access')) {
                    Write-Warn '你的 Codex 默认是完全访问。中控派活时会强制用沙箱，不受影响。'
                }
                if ($joined.Contains('model_provider')) {
                    Write-Warn '你的 Codex 配了 model_provider，可能走的不是 ChatGPT 订阅。'
                }
            }
        } catch {}
    }
} else {
    Write-Bad 'Codex 没装上'
    $missingTools = $true
}

# ---------- 5. Antigravity ----------
Write-Title '5. Antigravity 命令行 agy'
$agyBin = Find-ZkAgy
if (-not $agyBin) {
    Write-Warn '没装 Antigravity 命令行'
    if ($SkipTools) {
        Write-Log '  已指定 -SkipTools，跳过安装 Antigravity 命令行'
    } elseif (Ask-Install '用 Google 官方命令安装 Antigravity 命令行？') {
        Invoke-ZkRemoteInstallScript -Url 'https://antigravity.google/cli/install.ps1'
        $rc = $global:ZkLastExitCode
        if ($rc -ne 0) {
            Write-Warn ("Antigravity 安装命令返回退出码 " + $rc + "，下面以实际检测结果为准。")
        }
        Update-ZkProcessPath
        $agyBin = Find-ZkAgy
    }
}
if ($agyBin) {
    $agyVerRes = Invoke-ZkProcess -FilePath $agyBin -ArgumentList @('--version') -TimeoutSec 20 -CloseStdin
    $agyVer = Get-FirstOutputLine -Stdout $agyVerRes.Stdout -Stderr $agyVerRes.Stderr
    Write-Ok ("agy " + $agyVer + "（" + $agyBin + "）")
} else {
    Write-Bad 'Antigravity 命令行没装上'
    $missingTools = $true
}

# ---------- 6. 记下找到的程序位置 ----------
Write-Title '6. 记录程序位置'
$detectedPath = Join-Path $stateDir 'detected.json'
$env:ZK_DETECTED_OUT = $detectedPath
$env:ZK_CLAUDE = if ($claudeBin) { $claudeBin } else { '' }
$env:ZK_CODEX = if ($codexBin) { $codexBin } else { '' }
$env:ZK_AGY = if ($agyBin) { $agyBin } else { '' }
$env:ZK_IGN = if ($ignoreUserConfig) { 'true' } else { 'false' }

$writeJs = "const fs = require('node:fs'); const e = process.env, d = {}; if (e.ZK_CLAUDE) d.claude = { command: e.ZK_CLAUDE }; if (e.ZK_CODEX) d.codex = { command: e.ZK_CODEX, ignoreUserConfig: e.ZK_IGN === 'true' }; if (e.ZK_AGY) d.gemini = { command: e.ZK_AGY }; fs.writeFileSync(e.ZK_DETECTED_OUT, JSON.stringify(d, null, 2), 'utf8');"
$writeRes = Invoke-ZkProcess -FilePath $nodeBin -ArgumentList @('-e', $writeJs) -WorkingDirectory $zkHome -TimeoutSec 15 -CloseStdin

Remove-Item Env:ZK_DETECTED_OUT, Env:ZK_CLAUDE, Env:ZK_CODEX, Env:ZK_AGY, Env:ZK_IGN -ErrorAction SilentlyContinue

if ($writeRes.ExitCode -eq 0) {
    Write-Ok '已写入 state/detected.json'
} else {
    Write-Bad ("写入 state/detected.json 失败：" + $writeRes.Stderr)
    Finish-Install 1
}

# ---------- 7. 在终端里直接用 zk ----------
Write-Title '7. 在终端里直接用 zk'
$zkBinDir = Join-Path $zkHome 'bin'
$zkPathNote = '加上以后，Claude Code 和终端里可以直接用 zk 命令；新开的窗口才生效。'
[void](Ensure-UserPathDir -DirPath $zkBinDir -AlreadyOkMessage ("中控命令行目录已在 PATH 里（" + $zkBinDir + "）") -WarnMessage ("中控命令行目录（" + $zkBinDir + "）不在你的用户 PATH 里。" + $zkPathNote) -AskMessage ("把 " + $zkBinDir + " 追加到你的用户 PATH？") -NoteAfter $zkPathNote)

# ---------- 下一步 ----------
Write-Title '下一步：登录三家（各做一次）'
Write-Log '  1) Claude Code：在终端运行 claude ，按提示用你的 Claude 订阅账号登录，进去后输入 /exit 退出。'
Write-Log '  2) Codex：在终端运行 codex login ，选用 ChatGPT 账号登录。'
Write-Log '  3) Antigravity：在终端运行 agy ，用 Google 账号登录，进去后退出。'
Write-Log '  都登录好以后，双击「自检.cmd」检查三家能不能叫通，再双击「启动中控.cmd」。'

if (-not $SkipTools -and $missingTools) {
    Finish-Install 1
}
Finish-Install 0
