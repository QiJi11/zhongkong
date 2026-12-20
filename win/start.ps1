# 启动中控网页（Windows 版）。这个窗口开着，中控就开着；关掉它不会影响正在跑的 Claude 和派出去的活。
[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$NoPause
)

. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-ZkConsole
Update-ZkProcessPath

$zkHome = Get-ZkHome
$appDir = Join-Path $zkHome 'app'
$serverMjs = Join-Path $appDir 'server.mjs'

$nodeBin = Find-ZkNode
if (-not $nodeBin) {
    Write-Host '没找到 Node.js，先运行 _zhongkong 里的「安装.cmd」。'
    Wait-ZkPause -NoPause:$NoPause
    exit 1
}

$port = 7788
$envPortNum = 0
if (-not [string]::IsNullOrWhiteSpace($env:ZK_PORT) -and
    [int]::TryParse($env:ZK_PORT.Trim(), [ref]$envPortNum) -and
    $envPortNum -ge 1 -and $envPortNum -le 65535) {
    $port = $envPortNum
} else {
    $cfg = Get-ZkCoreConfig -NodePath $nodeBin -ZkHome $zkHome
    if ($null -ne $cfg -and $cfg.PSObject.Properties['port']) {
        $cfgPortNum = 0
        if ([int]::TryParse([string]$cfg.port, [ref]$cfgPortNum) -and $cfgPortNum -ge 1 -and $cfgPortNum -le 65535) {
            $port = $cfgPortNum
        }
    }
}

$version = ''
if ([System.IO.File]::Exists($serverMjs)) {
    try {
        $serverText = [System.IO.File]::ReadAllText($serverMjs, (Get-ZkUtf8NoBom))
        if ($serverText -match "(?m)^export const ZK_VERSION = '([^']*)'") {
            $version = $Matches[1]
        }
    } catch {}
}

$url = "http://127.0.0.1:$($port)"
$healthUrl = "$($url)/healthz"

function Test-ZkHealthPayload {
    param([object]$HealthResult)
    if ($null -eq $HealthResult -or -not $HealthResult.Reachable -or $HealthResult.StatusCode -ne 200) {
        return [pscustomobject]@{ IsZk = $false; Version = '' }
    }
    if ([string]::IsNullOrWhiteSpace($HealthResult.Body)) {
        return [pscustomobject]@{ IsZk = $false; Version = '' }
    }
    try {
        $obj = $HealthResult.Body | ConvertFrom-Json
        if ($null -ne $obj -and
            $obj.PSObject.Properties['ok'] -and ($obj.ok -eq $true) -and
            $obj.PSObject.Properties['version'] -and (-not [string]::IsNullOrWhiteSpace([string]$obj.version))) {
            return [pscustomobject]@{ IsZk = $true; Version = [string]$obj.version }
        }
    } catch {}
    return [pscustomobject]@{ IsZk = $false; Version = '' }
}

$health = Get-ZkHealth -Url $healthUrl -TimeoutMs 3000
$parsedHealth = Test-ZkHealthPayload -HealthResult $health

if ($parsedHealth.IsZk) {
    if (-not [string]::IsNullOrEmpty($version) -and $parsedHealth.Version -eq $version) {
        if ($NoBrowser) {
            Write-Host '中控已经在跑了。'
        } else {
            Write-Host '中控已经在跑了，直接打开网页。'
            try { Start-Process -FilePath $url } catch {}
        }
        exit 0
    }

    # 确认是旧版中控后，再按端口找监听进程并只停掉旧后台自身（不带 /T，避免停掉外派任务子进程）
    Write-Host ("发现更新前的旧版中控（" + $parsedHealth.Version + "）还在跑，先把它停掉，换成新版（" + $version + "）……")
    $pids = @(Get-ZkListeningPids -Port $port)
    foreach ($procId in $pids) {
        $oldPref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            & taskkill.exe /PID $procId /F 2>&1 | Out-Null
        } catch {}
        $ErrorActionPreference = $oldPref
        try {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        } catch {}
    }

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 300
        $probe = Get-ZkHealth -Url $healthUrl -TimeoutMs 1000
        $stillPids = @(Get-ZkListeningPids -Port $port)
        if (-not $probe.Reachable -and $stillPids.Count -eq 0) {
            break
        }
    }

    $afterProbe = Get-ZkHealth -Url $healthUrl -TimeoutMs 1000
    $afterPids = @(Get-ZkListeningPids -Port $port)
    if ($afterProbe.Reachable -or $afterPids.Count -gt 0) {
        Write-Host '旧版停不掉。找到写着「中控已启动」的那个终端窗口，关掉它，再双击一次这个文件。'
        Wait-ZkPause -NoPause:$NoPause
        exit 1
    }
} else {
    $otherPids = @(Get-ZkListeningPids -Port $port)
    if ($health.Reachable -or $otherPids.Count -gt 0) {
        Write-Host ("端口 " + $port + " 已被其他程序占用，且不是中控（不会停止它）。请先关掉占用该端口的程序，或在 config.json 中更换 port 后重试。")
        Wait-ZkPause -NoPause:$NoPause
        exit 1
    }
}

if ($NoBrowser) {
    Write-Host ("正在启动中控（新版 " + $version + "）……")
} else {
    Write-Host ("正在启动中控（新版 " + $version + "）……浏览器马上会打开。")
    $psExe = Get-ZkCurrentPowerShellExe
    $openCmd = "Start-Sleep -Milliseconds 1500; Start-Process '$url'"
    try {
        Start-Process -FilePath $psExe -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $openCmd)
    } catch {}
}

$rc = 0
Push-Location -LiteralPath $appDir
try {
    Invoke-ZkPassthrough -FilePath $nodeBin -ArgumentList @('server.mjs')
    $rc = $global:ZkLastExitCode
} finally {
    Pop-Location
}
exit $rc
