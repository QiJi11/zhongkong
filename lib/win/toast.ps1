$ErrorActionPreference = 'Stop'

function Write-Utf8Stream($stream, [string]$text) {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $bytes = $utf8NoBom.GetBytes($text)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Write-Utf8Stdout([string]$text) {
  Write-Utf8Stream ([Console]::OpenStandardOutput()) $text
}

function Write-Utf8Stderr([string]$text) {
  Write-Utf8Stream ([Console]::OpenStandardError()) ($text + "`n")
}

function Write-ResultJson($obj) {
  $json = $obj | ConvertTo-Json -Compress
  Write-Utf8Stdout $json
}

function Read-Utf8Stdin {
  if (-not [Console]::IsInputRedirected) {
    return ''
  }
  $inStream = [Console]::OpenStandardInput()
  $reader = New-Object System.IO.StreamReader($inStream, [System.Text.Encoding]::UTF8, $false)
  try {
    return $reader.ReadToEnd()
  } finally {
    $reader.Dispose()
  }
}

function Get-JsonProp($obj, [string]$name, $default) {
  if ($null -eq $obj) { return $default }
  $prop = $obj.PSObject.Properties[$name]
  if ($null -eq $prop -or $null -eq $prop.Value) { return $default }
  return $prop.Value
}

function Escape-XmlText([string]$value) {
  if ([string]::IsNullOrEmpty($value)) { return '' }
  $cleaned = [regex]::Replace($value, '[\x00-\x08\x0B\x0C\x0E-\x1F]', '')
  return [System.Security.SecurityElement]::Escape($cleaned)
}

function ConvertTo-SafeFragment([string]$raw) {
  if ([string]::IsNullOrEmpty($raw)) { return '' }
  $s = $raw.TrimStart('#')
  $s = [regex]::Replace($s, '[\r\n\x00-\x1f]', '')
  return [regex]::Replace($s, '%[0-9A-Fa-f]{2}|[\uD800-\uDBFF][\uDC00-\uDFFF]|[^A-Za-z0-9\-_.~&=+!*,;:@/?()]', {
    param($m)
    if ($m.Value.Length -eq 3 -and $m.Value[0] -eq '%') { return $m.Value }
    return [System.Uri]::EscapeDataString($m.Value).Replace("'", '%27')
  })
}

function Test-AllowedNotifyUrl([string]$url) {
  if ([string]::IsNullOrEmpty($url)) { return $false }
  if ($url -cmatch '^zhongkong://open(?:#[^\s<>"''\x00-\x1f]*)?$') { return $true }
  if ($url -cmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})/(?:#[^\s<>"''\x00-\x1f]*)?$') {
    $portNum = [int]$Matches[1]
    return ($portNum -ge 1 -and $portNum -le 65535)
  }
  return $false
}

function Resolve-NotifyUrl([string]$link, [int]$port, [string]$explicitUrl) {
  if (-not [string]::IsNullOrEmpty($explicitUrl) -and (Test-AllowedNotifyUrl $explicitUrl)) {
    return $explicitUrl
  }
  $validPort = if ($port -ge 1 -and $port -le 65535) { $port } else { 7788 }
  $fragment = ConvertTo-SafeFragment $link
  $hash = if ($fragment) { '#' + $fragment } else { '' }
  $appInstalled = Test-Path -LiteralPath 'HKCU:\Software\Classes\zhongkong'
  $candidate = if ($appInstalled) {
    'zhongkong://open' + $hash
  } else {
    'http://127.0.0.1:' + $validPort + '/' + $hash
  }
  if (Test-AllowedNotifyUrl $candidate) { return $candidate }
  return ('http://127.0.0.1:' + $validPort + '/')
}

function Register-ZhongKongAumid([string]$aumid, [string]$displayName, [string]$iconPath) {
  $regPath = 'HKCU:\Software\Classes\AppUserModelId\' + $aumid
  $fullIcon = ''
  if (-not [string]::IsNullOrWhiteSpace($iconPath) -and (Test-Path -LiteralPath $iconPath -PathType Leaf)) {
    $fullIcon = [System.IO.Path]::GetFullPath($iconPath)
  }
  $needWrite = $true
  if (Test-Path -LiteralPath $regPath) {
    $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
    $curName = if ($null -ne $props -and $null -ne $props.DisplayName) { [string]$props.DisplayName } else { '' }
    $curIcon = if ($null -ne $props -and $null -ne $props.IconUri) { [string]$props.IconUri } else { '' }
    if ($curName -eq $displayName -and ((-not $fullIcon) -or $curIcon -eq $fullIcon)) {
      $needWrite = $false
    }
  }
  if ($needWrite) {
    if (-not (Test-Path -LiteralPath $regPath)) {
      New-Item -Path $regPath -Force | Out-Null
    }
    New-ItemProperty -Path $regPath -Name 'DisplayName' -Value $displayName -PropertyType String -Force | Out-Null
    if ($fullIcon) {
      New-ItemProperty -Path $regPath -Name 'IconUri' -Value $fullIcon -PropertyType String -Force | Out-Null
    }
  }
  return $fullIcon
}

function Get-DisabledReason($setting) {
  # 第一次发通知时系统还没有「中控」的记录，读出来是空的：不算关掉，照常发，发不出去 Show() 会报错
  if ([string]::IsNullOrEmpty([string]$setting)) { return '' }
  switch ([string]$setting) {
    'Enabled' { return '' }
    'DisabledForApplication' {
      return '中控的通知在 Windows 设置里被关掉了。请打开「设置 → 系统 → 通知」，找到「中控」并开启通知。'
    }
    'DisabledForUser' {
      return 'Windows 全局通知已关闭。请打开「设置 → 系统 → 通知」，打开「通知」总开关。'
    }
    'DisabledByGroupPolicy' {
      return 'Windows 通知已被组策略禁用，请联系管理员或检查组策略设置。'
    }
    'DisabledByManifest' {
      return '系统不允许中控发送通知（应用清单限制）。'
    }
    default {
      return ('Windows 通知当前不可用（' + [string]$setting + '）。请检查「设置 → 系统 → 通知」。')
    }
  }
}

try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $raw = (Read-Utf8Stdin).TrimStart([char]0xFEFF)
  if ([string]::IsNullOrWhiteSpace($raw)) {
    $msg = '没有收到通知内容（需要通过标准输入传入 JSON）。'
    Write-ResultJson @{ ok = $false; status = 'failed'; reason = $msg }
    Write-Utf8Stderr $msg
    exit 1
  }

  $payload = $raw | ConvertFrom-Json
  $title = [string](Get-JsonProp $payload 'title' '')
  $body = [string](Get-JsonProp $payload 'body' '')
  $subtitle = [string](Get-JsonProp $payload 'subtitle' '')
  $link = [string](Get-JsonProp $payload 'link' '')
  $explicitUrl = [string](Get-JsonProp $payload 'url' '')
  $iconInput = [string](Get-JsonProp $payload 'icon' '')
  $portRaw = Get-JsonProp $payload 'port' 7788
  $port = 7788
  [void][int]::TryParse([string]$portRaw, [ref]$port)

  $aumid = 'ZhongKong'
  $fullIcon = Register-ZhongKongAumid $aumid '中控' $iconInput
  $targetUrl = Resolve-NotifyUrl $link $port $explicitUrl

  $pushReg = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name 'ToastEnabled' -ErrorAction SilentlyContinue
  if ($null -ne $pushReg -and $null -ne $pushReg.ToastEnabled -and [int]$pushReg.ToastEnabled -eq 0) {
    $msg = 'Windows 全局通知已关闭。请打开「设置 → 系统 → 通知」，打开「通知」总开关。'
    Write-ResultJson @{ ok = $false; status = 'disabled'; reason = $msg }
    Write-Utf8Stderr $msg
    exit 2
  }

  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid)
  $disabledReason = Get-DisabledReason $notifier.Setting
  if ($disabledReason) {
    Write-ResultJson @{ ok = $false; status = 'disabled'; reason = $disabledReason }
    Write-Utf8Stderr $disabledReason
    exit 2
  }

  $escTitle = Escape-XmlText $title
  $escSubtitle = Escape-XmlText $subtitle
  $escBody = Escape-XmlText $body
  $textNodes = '<text>' + $escTitle + '</text>'
  if ($escSubtitle) { $textNodes += '<text>' + $escSubtitle + '</text>' }
  if ($escBody) { $textNodes += '<text>' + $escBody + '</text>' }

  $imageNode = ''
  if ($fullIcon) {
    $iconUri = ([System.Uri]::new($fullIcon)).AbsoluteUri
    $imageNode = '<image placement="appLogoOverride" src="' + (Escape-XmlText $iconUri) + '" />'
  }

  $toastAttrs = ''
  if ($targetUrl -and (Test-AllowedNotifyUrl $targetUrl)) {
    $toastAttrs = ' activationType="protocol" launch="' + (Escape-XmlText $targetUrl) + '"'
  }

  $xmlText = '<toast' + $toastAttrs + '><visual><binding template="ToastGeneric">' + $textNodes + $imageNode + '</binding></visual></toast>'
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($xmlText)

  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  $notifier.Show($toast)

  Write-ResultJson @{ ok = $true; status = 'toast'; url = $targetUrl }
  exit 0
} catch {
  $msg = '发送 Windows 系统通知失败：' + $_.Exception.Message
  Write-ResultJson @{ ok = $false; status = 'failed'; reason = $msg }
  Write-Utf8Stderr $msg
  exit 1
}
