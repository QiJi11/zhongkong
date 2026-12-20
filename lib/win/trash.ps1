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

function Get-RecycleBinPolicy {
  $policyKeys = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer'
  )
  foreach ($key in $policyKeys) {
    try {
      if (Test-Path -LiteralPath $key) {
        $prop = Get-ItemProperty -LiteralPath $key -Name 'NoRecycleFiles' -ErrorAction SilentlyContinue
        if ($null -ne $prop -and $null -ne $prop.NoRecycleFiles -and [int]$prop.NoRecycleFiles -eq 1) {
          return @{ safe = $false; reason = 'recycle-policy-disabled'; maxCapacityMB = 0; limitBytes = [int64]0 }
        }
      }
    } catch {
      return @{ safe = $false; reason = 'recycle-policy-read-failed'; maxCapacityMB = 0; limitBytes = [int64]0 }
    }
  }

  try {
    $bbKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket'
    if (Test-Path -LiteralPath $bbKey) {
      $bb = Get-ItemProperty -LiteralPath $bbKey -Name 'NukeOnDelete' -ErrorAction SilentlyContinue
      if ($null -ne $bb -and $null -ne $bb.NukeOnDelete -and [int]$bb.NukeOnDelete -eq 1) {
        return @{ safe = $false; reason = 'recycle-global-nuke-on-delete'; maxCapacityMB = 0; limitBytes = [int64]0 }
      }
    }
  } catch {
    return @{ safe = $false; reason = 'recycle-global-read-failed'; maxCapacityMB = 0; limitBytes = [int64]0 }
  }

  $minCapMB = $null
  $volumeRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume'
  try {
    if (Test-Path -LiteralPath $volumeRoot) {
      $subKeys = @(Get-ChildItem -LiteralPath $volumeRoot -ErrorAction Stop)
      foreach ($vol in $subKeys) {
        $vp = Get-ItemProperty -LiteralPath $vol.PSPath -ErrorAction Stop
        if ($null -ne $vp -and $null -ne $vp.PSObject.Properties['NukeOnDelete'] -and $null -ne $vp.NukeOnDelete) {
          if ([int]$vp.NukeOnDelete -eq 1) {
            return @{ safe = $false; reason = 'recycle-volume-nuke-on-delete'; maxCapacityMB = 0; limitBytes = [int64]0 }
          }
        }
        if ($null -ne $vp -and $null -ne $vp.PSObject.Properties['MaxCapacity'] -and $null -ne $vp.MaxCapacity) {
          $cap = if ($vp.MaxCapacity -is [int]) {
            [int64]([BitConverter]::ToUInt32([BitConverter]::GetBytes($vp.MaxCapacity), 0))
          } else {
            [int64]$vp.MaxCapacity
          }
          if ($null -eq $minCapMB -or $cap -lt $minCapMB) {
            $minCapMB = $cap
          }
        }
      }
    }
  } catch {
    return @{ safe = $false; reason = 'recycle-volume-read-failed'; maxCapacityMB = 0; limitBytes = [int64]0 }
  }

  if ($null -eq $minCapMB) {
    $minCapMB = [int64]1024
  }
  if ($minCapMB -le 0) {
    return @{ safe = $false; reason = 'recycle-capacity-zero'; maxCapacityMB = $minCapMB; limitBytes = [int64]0 }
  }
  $limitBytes = if ($minCapMB -gt 104857600) {
    [int64]::MaxValue
  } else {
    $minCapMB * [int64]524288
  }
  return @{ safe = $true; reason = ''; maxCapacityMB = $minCapMB; limitBytes = $limitBytes }
}

function Test-TrashTreeSafe([string]$rootPath, $rootItem, [int64]$limitBytes) {
  if ($rootPath.Length -gt 240) {
    return @{ safe = $false; reason = 'path-too-long' }
  }
  try {
    if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      return @{ safe = $false; reason = 'reparse-point' }
    }
    if (-not $rootItem.PSIsContainer) {
      $len = [int64]$rootItem.Length
      if ($len -lt 0 -or $len -gt $limitBytes) {
        return @{ safe = $false; reason = 'exceeds-recycle-capacity' }
      }
      return @{ safe = $true; reason = ''; bytes = $len }
    }

    $totalBytes = [int64]0
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($rootPath)

    while ($stack.Count -gt 0) {
      $current = $stack.Pop()
      if ($current.Length -gt 240) {
        return @{ safe = $false; reason = 'path-too-long' }
      }
      $dirInfo = New-Object System.IO.DirectoryInfo($current)
      if (($dirInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return @{ safe = $false; reason = 'contains-reparse-point' }
      }
      $entries = $dirInfo.GetFileSystemInfos()
      foreach ($entry in $entries) {
        $entryPath = $entry.FullName
        if ($entryPath.Length -gt 240) {
          return @{ safe = $false; reason = 'path-too-long' }
        }
        $attrs = $entry.Attributes
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
          return @{ safe = $false; reason = 'contains-reparse-point' }
        }
        if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
          $stack.Push($entryPath)
        } else {
          $len = [int64]$entry.Length
          if ($len -lt 0 -or $totalBytes -gt ($limitBytes - $len)) {
            return @{ safe = $false; reason = 'exceeds-recycle-capacity' }
          }
          $totalBytes += $len
        }
      }
    }

    return @{ safe = $true; reason = ''; bytes = $totalBytes }
  } catch [System.IO.PathTooLongException] {
    return @{ safe = $false; reason = 'path-too-long' }
  } catch {
    return @{ safe = $false; reason = 'tree-read-failed' }
  }
}

try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $raw = (Read-Utf8Stdin).TrimStart([char]0xFEFF)
  if ([string]::IsNullOrWhiteSpace($raw)) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'empty-input' }
    Write-Utf8Stderr '没有收到目标路径（需要通过标准输入传入 JSON）。'
    exit 1
  }

  $payload = $raw | ConvertFrom-Json
  $target = if ($null -ne $payload.PSObject.Properties['path']) { [string]$payload.path } else { '' }
  $target = $target.Trim()
  if (-not $target) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'empty-path' }
    Write-Utf8Stderr '目标路径为空。'
    exit 1
  }

  if ($target -match '^\\\\\?\\UNC\\' -or $target -match '^//\?/UNC/') {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'network-unc' }
    exit 3
  }
  if ($target -match '^(?:\\\\|//)' -and -not ($target -match '^\\\\\?\\[A-Za-z]:\\')) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'network-unc' }
    exit 3
  }
  if ($target -match '^\\\\\?\\[A-Za-z]:\\') {
    $target = $target.Substring(4)
  }
  if (-not ($target -match '^[A-Za-z]:[\\/]')) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'not-local-drive' }
    exit 3
  }

  $fullPath = [System.IO.Path]::GetFullPath($target)
  $driveRoot = [System.IO.Path]::GetPathRoot($fullPath)
  if (-not $driveRoot -or $fullPath.TrimEnd('\', '/') -eq $driveRoot.TrimEnd('\', '/')) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'drive-root' }
    exit 3
  }
  $fullPath = $fullPath.TrimEnd('\', '/')
  if ($fullPath.Length -gt 240) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'path-too-long' }
    exit 3
  }

  if (-not (Test-Path -LiteralPath $fullPath)) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'not-found' }
    exit 1
  }

  $item = Get-Item -LiteralPath $fullPath -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'reparse-point' }
    exit 3
  }

  $driveInfo = New-Object System.IO.DriveInfo($driveRoot)
  if (-not $driveInfo.IsReady -or $driveInfo.DriveType -ne [System.IO.DriveType]::Fixed) {
    Write-ResultJson @{ ok = $false; fallback = $true; driveType = [string]$driveInfo.DriveType; reason = 'drive-not-fixed' }
    exit 3
  }

  $policy = Get-RecycleBinPolicy
  if (-not $policy.safe) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = $policy.reason }
    exit 3
  }

  $tree = Test-TrashTreeSafe $fullPath $item $policy.limitBytes
  if (-not $tree.safe) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = $tree.reason }
    exit 3
  }

  Add-Type -AssemblyName Microsoft.VisualBasic
  if ($item.PSIsContainer) {
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(
      $fullPath,
      [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
      [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
      [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException
    )
  } else {
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
      $fullPath,
      [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
      [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
      [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException
    )
  }

  if (Test-Path -LiteralPath $fullPath) {
    Write-ResultJson @{ ok = $false; fallback = $true; reason = 'still-exists' }
    exit 1
  }

  Write-ResultJson @{ ok = $true; where = '回收站' }
  exit 0
} catch {
  $msg = $_.Exception.Message
  Write-ResultJson @{ ok = $false; fallback = $true; reason = $msg }
  Write-Utf8Stderr $msg
  exit 1
}
