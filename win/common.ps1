# 中控 Windows 脚本公共函数（兼容 Windows PowerShell 5.1 与 PowerShell 7）

$script:ZkUtf8NoBom = New-Object System.Text.UTF8Encoding($false)
$global:ZkLastExitCode = 0

function Get-ZkUtf8NoBom {
    if ($null -eq $script:ZkUtf8NoBom) {
        $script:ZkUtf8NoBom = New-Object System.Text.UTF8Encoding($false)
    }
    return $script:ZkUtf8NoBom
}

function Initialize-ZkConsole {
    $enc = Get-ZkUtf8NoBom
    $script:OutputEncoding = $enc
    $global:OutputEncoding = $enc
    try { [Console]::OutputEncoding = $enc } catch {}
    try { [Console]::InputEncoding = $enc } catch {}
    $global:ErrorActionPreference = 'Continue'
}

function Get-ZkHome {
    return (Split-Path -Parent $PSScriptRoot)
}

function Get-ZkCurrentPowerShellExe {
    if ($PSVersionTable.PSEdition -eq 'Core') {
        $candidate = Join-Path $PSHOME 'pwsh.exe'
        if ([System.IO.File]::Exists($candidate)) { return $candidate }
        return 'pwsh'
    }
    $winPs = Join-Path $PSHOME 'powershell.exe'
    if ([System.IO.File]::Exists($winPs)) { return $winPs }
    return 'powershell'
}

function Write-ZkUtf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [AllowEmptyString()][string]$Content = ''
    )
    $parent = [System.IO.Path]::GetDirectoryName($Path)
    if (-not [string]::IsNullOrWhiteSpace($parent) -and -not [System.IO.Directory]::Exists($parent)) {
        [void][System.IO.Directory]::CreateDirectory($parent)
    }
    [System.IO.File]::WriteAllText($Path, $Content, (Get-ZkUtf8NoBom))
}

function Append-ZkUtf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [AllowEmptyString()][string]$Content = ''
    )
    $parent = [System.IO.Path]::GetDirectoryName($Path)
    if (-not [string]::IsNullOrWhiteSpace($parent) -and -not [System.IO.Directory]::Exists($parent)) {
        [void][System.IO.Directory]::CreateDirectory($parent)
    }
    [System.IO.File]::AppendAllText($Path, $Content, (Get-ZkUtf8NoBom))
}

function Update-ZkProcessPath {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $parts = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($raw in @($env:PATH, $userPath, $machinePath)) {
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }
        foreach ($entry in ($raw -split ';')) {
            $trimmed = $entry.Trim()
            if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
            $norm = $trimmed.TrimEnd('\')
            if ([string]::IsNullOrWhiteSpace($norm)) { $norm = $trimmed }
            if ($seen.Add($norm)) {
                [void]$parts.Add($trimmed)
            }
        }
    }
    $env:PATH = ($parts -join ';')
}

function Format-ZkProcessArg {
    param([AllowEmptyString()][string]$Arg)
    if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"&|<>()^=;,!%]') { return $Arg }

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append([char]'"')
    $backslashes = 0
    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq [char]'\') {
            $backslashes++
        } elseif ($ch -eq [char]'"') {
            [void]$sb.Append([char]'\', ($backslashes * 2 + 1))
            [void]$sb.Append([char]'"')
            $backslashes = 0
        } else {
            if ($backslashes -gt 0) {
                [void]$sb.Append([char]'\', $backslashes)
                $backslashes = 0
            }
            [void]$sb.Append($ch)
        }
    }
    if ($backslashes -gt 0) {
        [void]$sb.Append([char]'\', ($backslashes * 2))
    }
    [void]$sb.Append([char]'"')
    return $sb.ToString()
}

function Format-ZkCommandLine {
    param([string[]]$ArgumentList = @())
    if ($null -eq $ArgumentList -or $ArgumentList.Count -eq 0) { return '' }
    $formatted = New-Object System.Collections.Generic.List[string]
    foreach ($a in $ArgumentList) {
        [void]$formatted.Add((Format-ZkProcessArg -Arg $a))
    }
    return ($formatted -join ' ')
}

function Invoke-ZkCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgumentList = @()
    )
    $oldPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    try {
        $raw = & $FilePath @ArgumentList 2>&1
        $code = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
        $lines = New-Object System.Collections.Generic.List[string]
        foreach ($item in @($raw)) {
            if ($null -eq $item) { continue }
            if ($item -is [System.Management.Automation.ErrorRecord]) {
                [void]$lines.Add($item.ToString())
            } else {
                [void]$lines.Add([string]$item)
            }
        }
        $arr = $lines.ToArray()
        return [pscustomobject]@{
            ExitCode = $code
            Lines    = $arr
            Text     = ($arr -join "`n")
        }
    } catch {
        $msg = $_.Exception.Message
        return [pscustomobject]@{
            ExitCode = 1
            Lines    = @($msg)
            Text     = $msg
        }
    } finally {
        $ErrorActionPreference = $oldPref
    }
}

# 直接在控制台运行外部命令（不接管道、不返回任何值），退出码写入 $global:ZkLastExitCode
function Invoke-ZkPassthrough {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgumentList = @()
    )
    $oldPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $global:ZkLastExitCode = 0
    try {
        & $FilePath @ArgumentList
        if ($null -eq $LASTEXITCODE) {
            $global:ZkLastExitCode = 0
        } else {
            $global:ZkLastExitCode = [int]$LASTEXITCODE
        }
    } catch {
        $global:ZkLastExitCode = 1
    } finally {
        $ErrorActionPreference = $oldPref
    }
}

function Invoke-ZkProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgumentList = @(),
        [string]$WorkingDirectory = '',
        [int]$TimeoutSec = 0,
        [switch]$CloseStdin
    )
    $enc = Get-ZkUtf8NoBom
    $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    if ($ext -eq '.cmd' -or $ext -eq '.bat') {
        $comspec = $env:ComSpec
        if ([string]::IsNullOrWhiteSpace($comspec)) { $comspec = 'cmd.exe' }
        $psi.FileName = $comspec
        $innerArgs = Format-ZkCommandLine -ArgumentList $ArgumentList
        $quotedCmd = '"' + $FilePath + '"'
        if ([string]::IsNullOrEmpty($innerArgs)) {
            $psi.Arguments = '/d /s /c "' + $quotedCmd + '"'
        } else {
            $psi.Arguments = '/d /s /c "' + $quotedCmd + ' ' + $innerArgs + '"'
        }
    } else {
        $psi.FileName = $FilePath
        $psi.Arguments = Format-ZkCommandLine -ArgumentList $ArgumentList
    }
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        $psi.WorkingDirectory = $WorkingDirectory
    }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = [bool]$CloseStdin
    $psi.StandardOutputEncoding = $enc
    $psi.StandardErrorEncoding = $enc

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $timedOut = $false
    try {
        if (-not $proc.Start()) {
            return [pscustomobject]@{
                ExitCode = 1
                Stdout   = ''
                Stderr   = "无法启动进程：$($FilePath)"
                TimedOut = $false
            }
        }
        if ($CloseStdin) {
            try { $proc.StandardInput.Close() } catch {}
        }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()

        if ($TimeoutSec -gt 0) {
            $finished = $proc.WaitForExit($TimeoutSec * 1000)
            if (-not $finished) {
                $timedOut = $true
                $oldPref = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null
                } catch {}
                $ErrorActionPreference = $oldPref
                try { [void]$proc.WaitForExit(5000) } catch {}
            }
        } else {
            $proc.WaitForExit()
        }

        $stdoutText = ''
        $stderrText = ''
        try {
            if ($stdoutTask.Wait(3000)) { $stdoutText = $stdoutTask.Result }
        } catch {}
        try {
            if ($stderrTask.Wait(3000)) { $stderrText = $stderrTask.Result }
        } catch {}

        $exitCode = 124
        if (-not $timedOut) {
            try { $exitCode = [int]$proc.ExitCode } catch { $exitCode = 1 }
        }
        return [pscustomobject]@{
            ExitCode = $exitCode
            Stdout   = $stdoutText
            Stderr   = $stderrText
            TimedOut = $timedOut
        }
    } catch {
        return [pscustomobject]@{
            ExitCode = 1
            Stdout   = ''
            Stderr   = $_.Exception.Message
            TimedOut = $false
        }
    } finally {
        try { $proc.Dispose() } catch {}
    }
}

# 在同版本 PowerShell 子进程里执行官方安装脚本（不返回任何值），退出码写入 $global:ZkLastExitCode
function Invoke-ZkRemoteInstallScript {
    param([Parameter(Mandatory = $true)][string]$Url)
    $psExe = Get-ZkCurrentPowerShellExe
    $cmd = "try { [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12 } catch {}; `$s = Invoke-RestMethod -Uri '$Url' -ErrorAction Stop; Invoke-Expression `$s"
    Invoke-ZkPassthrough -FilePath $psExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd)
}

function Resolve-ZkExistingFile {
    param([string[]]$Candidates = @())
    foreach ($c in @($Candidates)) {
        if ([string]::IsNullOrWhiteSpace($c)) { continue }
        try {
            if ([System.IO.File]::Exists($c)) {
                return [System.IO.Path]::GetFullPath($c)
            }
        } catch {}
    }
    return $null
}

function Find-ZkCommandInPath {
    param([string[]]$Names = @())
    foreach ($name in @($Names)) {
        if ([string]::IsNullOrWhiteSpace($name)) { continue }
        $cmd = Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
            if ([System.IO.File]::Exists($cmd.Source)) {
                return $cmd.Source
            }
        }
    }
    return $null
}

function Find-ZkNode {
    $candidates = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($cmd in @(Get-Command -Name 'node.exe' -All -CommandType Application -ErrorAction SilentlyContinue)) {
        if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source) -and [System.IO.File]::Exists($cmd.Source)) {
            $full = [System.IO.Path]::GetFullPath($cmd.Source)
            if ($seen.Add($full)) { [void]$candidates.Add($full) }
        }
    }
    $known = @()
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $known += (Join-Path $env:ProgramFiles 'nodejs\node.exe')
    }
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not [string]::IsNullOrWhiteSpace($pf86)) {
        $known += (Join-Path $pf86 'nodejs\node.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $known += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    }
    foreach ($p in $known) {
        if (-not [string]::IsNullOrWhiteSpace($p) -and [System.IO.File]::Exists($p)) {
            $full = [System.IO.Path]::GetFullPath($p)
            if ($seen.Add($full)) { [void]$candidates.Add($full) }
        }
    }

    if ($candidates.Count -eq 0) { return $null }
    if ($candidates.Count -eq 1) { return $candidates[0] }

    foreach ($cand in $candidates) {
        $res = Invoke-ZkProcess -FilePath $cand -ArgumentList @('--version') -TimeoutSec 10 -CloseStdin
        if ($res.ExitCode -eq 0 -and $res.Stdout -match 'v(\d+)' -and ([int]$Matches[1] -ge 22)) {
            return $cand
        }
    }
    return $candidates[0]
}

function Find-ZkNpm {
    param([string]$NodePath = '')
    if (-not [string]::IsNullOrWhiteSpace($NodePath)) {
        $nodeDir = [System.IO.Path]::GetDirectoryName($NodePath)
        if (-not [string]::IsNullOrWhiteSpace($nodeDir)) {
            $sibling = Join-Path $nodeDir 'npm.cmd'
            if ([System.IO.File]::Exists($sibling)) { return $sibling }
        }
    }
    return (Find-ZkCommandInPath -Names @('npm.cmd', 'npm'))
}

function Find-ZkGit {
    $found = Find-ZkCommandInPath -Names @('git.exe')
    if ($found) { return $found }
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $candidates += (Join-Path $env:ProgramFiles 'Git\cmd\git.exe')
        $candidates += (Join-Path $env:ProgramFiles 'Git\bin\git.exe')
    }
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not [string]::IsNullOrWhiteSpace($pf86)) {
        $candidates += (Join-Path $pf86 'Git\cmd\git.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe')
    }
    return (Resolve-ZkExistingFile -Candidates $candidates)
}

function Find-ZkClaude {
    $userProfile = $env:USERPROFILE
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        $userProfile = [Environment]::GetFolderPath('UserProfile')
    }
    $known = @()
    if (-not [string]::IsNullOrWhiteSpace($userProfile)) {
        $known += (Join-Path $userProfile '.local\bin\claude.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $known += (Join-Path $env:LOCALAPPDATA 'Programs\claude\claude.exe')
    }
    $direct = Resolve-ZkExistingFile -Candidates $known
    if ($direct) { return $direct }
    return (Find-ZkCommandInPath -Names @('claude.exe', 'claude.cmd', 'claude'))
}

function Find-ZkCodex {
    param([string]$NodePath = '')
    $directCmd = Find-ZkCommandInPath -Names @('codex.cmd')
    if ($directCmd) { return $directCmd }

    $candidates = New-Object System.Collections.Generic.List[string]
    $npmBin = Find-ZkNpm -NodePath $NodePath
    if ($npmBin) {
        $prefixRes = Invoke-ZkProcess -FilePath $npmBin -ArgumentList @('prefix', '-g') -TimeoutSec 15 -CloseStdin
        if ($prefixRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($prefixRes.Stdout)) {
            $prefix = ($prefixRes.Stdout -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1)
            if (-not [string]::IsNullOrWhiteSpace($prefix)) {
                [void]$candidates.Add((Join-Path $prefix.Trim() 'codex.cmd'))
            }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        [void]$candidates.Add((Join-Path $env:APPDATA 'npm\codex.cmd'))
    }
    if (-not [string]::IsNullOrWhiteSpace($NodePath)) {
        $nodeDir = [System.IO.Path]::GetDirectoryName($NodePath)
        if (-not [string]::IsNullOrWhiteSpace($nodeDir)) {
            [void]$candidates.Add((Join-Path $nodeDir 'codex.cmd'))
        }
    }
    $fromCandidates = Resolve-ZkExistingFile -Candidates $candidates.ToArray()
    if ($fromCandidates) { return $fromCandidates }

    $fallback = Find-ZkCommandInPath -Names @('codex', 'codex.exe')
    if ($fallback) {
        $dir = [System.IO.Path]::GetDirectoryName($fallback)
        if (-not [string]::IsNullOrWhiteSpace($dir)) {
            $siblingCmd = Join-Path $dir 'codex.cmd'
            if ([System.IO.File]::Exists($siblingCmd)) { return $siblingCmd }
        }
        return $fallback
    }
    return $null
}

function Find-ZkAgy {
    $userProfile = $env:USERPROFILE
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        $userProfile = [Environment]::GetFolderPath('UserProfile')
    }
    $known = @()
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $known += (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($userProfile)) {
        $known += (Join-Path $userProfile '.local\bin\agy.exe')
    }
    $direct = Resolve-ZkExistingFile -Candidates $known
    if ($direct) { return $direct }
    return (Find-ZkCommandInPath -Names @('agy.exe', 'agy.cmd', 'agy'))
}

function Get-ZkCoreConfig {
    param(
        [Parameter(Mandatory = $true)][string]$NodePath,
        [Parameter(Mandatory = $true)][string]$ZkHome
    )
    $coreMjs = Join-Path $ZkHome 'lib\core.mjs'
    $js = "import { pathToFileURL } from 'node:url'; const C = await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify(C.loadConfig()));"
    $res = Invoke-ZkProcess -FilePath $NodePath -ArgumentList @('--input-type=module', '-e', $js, $coreMjs) -WorkingDirectory $ZkHome -TimeoutSec 20 -CloseStdin
    if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Stdout)) {
        return $null
    }
    $lines = @($res.Stdout -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($lines.Count -eq 0) { return $null }
    try {
        return ($lines[$lines.Count - 1] | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Get-ZkHealth {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [int]$TimeoutMs = 3000
    )
    $req = $null
    $resp = $null
    $reader = $null
    try {
        $req = [System.Net.HttpWebRequest]::Create($Url)
        $req.Method = 'GET'
        $req.Timeout = $TimeoutMs
        $req.ReadWriteTimeout = $TimeoutMs
        $req.Proxy = $null
        $req.KeepAlive = $false
        $resp = $req.GetResponse()
        $code = [int]$resp.StatusCode
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), (Get-ZkUtf8NoBom))
        $body = $reader.ReadToEnd()
        return [pscustomobject]@{
            Reachable  = $true
            StatusCode = $code
            Body       = $body
        }
    } catch [System.Net.WebException] {
        if ($null -ne $_.Exception.Response) {
            $errResp = $_.Exception.Response
            $code = 0
            $body = ''
            try { $code = [int]$errResp.StatusCode } catch {}
            try {
                $sr = New-Object System.IO.StreamReader($errResp.GetResponseStream(), (Get-ZkUtf8NoBom))
                $body = $sr.ReadToEnd()
                $sr.Dispose()
            } catch {}
            try { $errResp.Dispose() } catch {}
            return [pscustomobject]@{
                Reachable  = $true
                StatusCode = $code
                Body       = $body
            }
        }
        return [pscustomobject]@{
            Reachable  = $false
            StatusCode = 0
            Body       = ''
        }
    } catch {
        return [pscustomobject]@{
            Reachable  = $false
            StatusCode = 0
            Body       = ''
        }
    } finally {
        if ($null -ne $reader) { try { $reader.Dispose() } catch {} }
        if ($null -ne $resp) { try { $resp.Dispose() } catch {} }
    }
}

function Get-ZkListeningPids {
    param([Parameter(Mandatory = $true)][int]$Port)
    $pids = New-Object System.Collections.Generic.List[int]
    $seen = New-Object 'System.Collections.Generic.HashSet[int]'

    $usedNetTcp = $false
    try {
        $conns = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop)
        $usedNetTcp = $true
        foreach ($conn in $conns) {
            $procId = [int]$conn.OwningProcess
            if ($procId -gt 0 -and $procId -ne $PID -and $seen.Add($procId)) {
                [void]$pids.Add($procId)
            }
        }
    } catch {
        # Get-NetTCPConnection 在没有监听连接时会抛异常，区分「命令存在但无连接」和「命令不可用」
        if (Get-Command -Name 'Get-NetTCPConnection' -ErrorAction SilentlyContinue) {
            $usedNetTcp = $true
        }
    }

    if (-not $usedNetTcp) {
        $res = Invoke-ZkProcess -FilePath 'netstat.exe' -ArgumentList @('-ano', '-p', 'TCP') -TimeoutSec 10 -CloseStdin
        if ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.Stdout)) {
            $pattern = '^\s*TCP\s+\S+:' + $Port + '\s+\S+\s+LISTENING\s+(\d+)\s*$'
            foreach ($line in ($res.Stdout -split "`r?`n")) {
                if ($line -match $pattern) {
                    $procId = [int]$Matches[1]
                    if ($procId -gt 0 -and $procId -ne $PID -and $seen.Add($procId)) {
                        [void]$pids.Add($procId)
                    }
                }
            }
        }
    }

    return $pids.ToArray()
}

function Confirm-ZkAction {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [switch]$Yes
    )
    if ($Yes) {
        Write-Host "  $($Message) [Y/n] Y（已自动同意）"
        return $true
    }
    Write-Host -NoNewline "  $($Message) [Y/n] "
    $answer = ''
    try { $answer = Read-Host } catch { $answer = '' }
    if ($null -eq $answer) { $answer = '' }
    $trimmed = $answer.Trim().ToLowerInvariant()
    if ($trimmed -eq 'n' -or $trimmed -eq 'no') {
        return $false
    }
    return $true
}

function Wait-ZkPause {
    param([switch]$NoPause)
    if ($NoPause) { return }
    try {
        if ([Console]::IsInputRedirected) { return }
    } catch {
        return
    }
    Write-Host -NoNewline '按回车关闭这个窗口。'
    try { [void](Read-Host) } catch {}
}
