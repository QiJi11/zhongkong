# 中控自检（Windows 版）：用很短的问题分别叫一次 Claude Code、Codex（写/审两个模型）、Antigravity，确认都能用。
# 每家都会用掉一点点额度。结果写到 state/selfcheck-report.txt。
[CmdletBinding()]
param(
    [switch]$NoPause
)

. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-ZkConsole
Update-ZkProcessPath

$zkHome = Get-ZkHome
$stateDir = Join-Path $zkHome 'state'
if (-not [System.IO.Directory]::Exists($stateDir)) {
    [void][System.IO.Directory]::CreateDirectory($stateDir)
}
$reportPath = Join-Path $stateDir 'selfcheck-report.txt'
Write-ZkUtf8NoBom -Path $reportPath -Content ''

function Write-Report {
    param([AllowEmptyString()][string]$Message = '')
    Write-Host $Message
    Append-ZkUtf8NoBom -Path $reportPath -Content ($Message + "`r`n")
}

$nodeBin = Find-ZkNode
if (-not $nodeBin) {
    Write-Report '没找到 Node.js，先运行 _zhongkong 里的「安装.cmd」。'
    Wait-ZkPause -NoPause:$NoPause
    exit 1
}

$cfg = Get-ZkCoreConfig -NodePath $nodeBin -ZkHome $zkHome
if ($null -eq $cfg) {
    Write-Report '读取中控配置（lib/core.mjs）失败。'
    Wait-ZkPause -NoPause:$NoPause
    exit 1
}

function Resolve-SelfcheckTool {
    param(
        [string]$ConfiguredCommand,
        [string]$Kind
    )
    if (-not [string]::IsNullOrWhiteSpace($ConfiguredCommand)) {
        if ([System.IO.File]::Exists($ConfiguredCommand)) {
            return $ConfiguredCommand
        }
        $inPath = Find-ZkCommandInPath -Names @($ConfiguredCommand)
        if ($inPath) {
            if ($Kind -eq 'codex') {
                $dir = [System.IO.Path]::GetDirectoryName($inPath)
                if (-not [string]::IsNullOrWhiteSpace($dir)) {
                    $cmdSibling = Join-Path $dir 'codex.cmd'
                    if ([System.IO.File]::Exists($cmdSibling)) { return $cmdSibling }
                }
            }
            return $inPath
        }
    }
    if ($Kind -eq 'claude') { return (Find-ZkClaude) }
    if ($Kind -eq 'codex') { return (Find-ZkCodex -NodePath $nodeBin) }
    if ($Kind -eq 'gemini') { return (Find-ZkAgy) }
    return $null
}

$claudeCmd = [string]$cfg.claude.command
$claudeModel = [string]$cfg.claude.model
$codexCmd = [string]$cfg.codex.command
$codexWriteModel = [string]$cfg.codex.write.model
$codexReviewModel = [string]$cfg.codex.review.model
$agyCmd = [string]$cfg.gemini.command
$agyModel = [string]$cfg.gemini.model

$script:AnyFailed = $false

function Invoke-SelfcheckItem {
    param(
        [int]$TimeoutSec,
        [string]$Name,
        [string]$ConfiguredCommand,
        [string]$Kind,
        [string[]]$Arguments,
        [string]$WorkDir
    )
    Write-Report ("== " + $Name)
    $resolved = Resolve-SelfcheckTool -ConfiguredCommand $ConfiguredCommand -Kind $Kind
    $displayCmd = if ($resolved) { $resolved } else { $ConfiguredCommand }
    $cmdLine = '$ ' + $displayCmd
    if ($null -ne $Arguments -and $Arguments.Count -gt 0) {
        $cmdLine = $cmdLine + ' ' + ($Arguments -join ' ')
    }
    if ($cmdLine.Length -gt 300) {
        $cmdLine = $cmdLine.Substring(0, 300)
    }
    Write-Report $cmdLine

    if (-not $resolved) {
        Write-Report ("（找不到命令：" + $ConfiguredCommand + "）")
        Write-Report '（退出码 127）'
        Write-Report ''
        $script:AnyFailed = $true
        return
    }

    $res = Invoke-ZkProcess -FilePath $resolved -ArgumentList $Arguments -WorkingDirectory $WorkDir -TimeoutSec $TimeoutSec -CloseStdin
    $combined = ''
    if (-not [string]::IsNullOrEmpty($res.Stdout) -and -not [string]::IsNullOrEmpty($res.Stderr)) {
        $combined = $res.Stdout.TrimEnd("`r", "`n") + "`r`n" + $res.Stderr
    } elseif (-not [string]::IsNullOrEmpty($res.Stdout)) {
        $combined = $res.Stdout
    } elseif (-not [string]::IsNullOrEmpty($res.Stderr)) {
        $combined = $res.Stderr
    }

    if (-not [string]::IsNullOrEmpty($combined)) {
        if ($combined.Length -gt 8000) {
            $combined = $combined.Substring(0, 8000)
        }
        Write-Report ($combined.TrimEnd("`r", "`n"))
    }
    if ($res.TimedOut) {
        Write-Report ("（超过 " + $TimeoutSec + " 秒，停掉了）")
        $script:AnyFailed = $true
    } elseif ($res.ExitCode -ne 0) {
        $script:AnyFailed = $true
    }
    Write-Report ("（退出码 " + $res.ExitCode + "）")
    Write-Report ''
}

Write-Report ("中控自检 " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Write-Report ''

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("zk-selfcheck-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
[void][System.IO.Directory]::CreateDirectory($tmpDir)

try {
    Invoke-SelfcheckItem -TimeoutSec 150 -Name ("Claude Code（" + $claudeModel + "）") -ConfiguredCommand $claudeCmd -Kind 'claude' -Arguments @('-p', '只回复两个字：收到', '--model', $claudeModel) -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 30 -Name 'codex exec 的参数' -ConfiguredCommand $codexCmd -Kind 'codex' -Arguments @('exec', '--help') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 30 -Name 'codex exec resume 的参数' -ConfiguredCommand $codexCmd -Kind 'codex' -Arguments @('exec', 'resume', '--help') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 240 -Name ("Codex 写代码模型（" + $codexWriteModel + "）") -ConfiguredCommand $codexCmd -Kind 'codex' -Arguments @('exec', '--skip-git-repo-check', '-c', "windows.sandbox='unelevated'", '--sandbox', 'read-only', '--json', '-m', $codexWriteModel, '只回复两个字：收到') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 240 -Name ("Codex 审查模型（" + $codexReviewModel + "）") -ConfiguredCommand $codexCmd -Kind 'codex' -Arguments @('exec', '--skip-git-repo-check', '-c', "windows.sandbox='unelevated'", '--sandbox', 'read-only', '-m', $codexReviewModel, '只回复两个字：收到') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 30 -Name 'agy 的参数' -ConfiguredCommand $agyCmd -Kind 'gemini' -Arguments @('--help') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 60 -Name 'agy 可用模型' -ConfiguredCommand $agyCmd -Kind 'gemini' -Arguments @('models') -WorkDir $tmpDir
    Invoke-SelfcheckItem -TimeoutSec 240 -Name ("Antigravity（" + $agyModel + "）") -ConfiguredCommand $agyCmd -Kind 'gemini' -Arguments @('-p', '只回复两个字：收到', '--output-format', 'stream-json', '--model', $agyModel) -WorkDir $tmpDir
} finally {
    try {
        if ([System.IO.Directory]::Exists($tmpDir)) {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

Write-Host ''
Write-Host ("自检完成，结果在：" + $reportPath)
Write-Host '回到 Claude 对话里说一声「自检好了」，我来看结果、调整设置。'
Wait-ZkPause -NoPause:$NoPause

if ($script:AnyFailed) {
    exit 1
}
exit 0
