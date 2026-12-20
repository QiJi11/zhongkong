param(
  [string]$Prompt = '选一个已有的项目文件夹'
)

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

$owner = $null
$dialog = $null
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()

  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $owner.Location = New-Object System.Drawing.Point(-32000, -32000)
  $owner.Size = New-Object System.Drawing.Size(1, 1)
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0

  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = if ([string]::IsNullOrWhiteSpace($Prompt)) { '选一个已有的项目文件夹' } else { $Prompt }
  $dialog.ShowNewFolderButton = $true

  $owner.Show()
  $owner.Activate()
  $result = $dialog.ShowDialog($owner)

  if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
    $json = @{ status = 'ok'; path = [string]$dialog.SelectedPath } | ConvertTo-Json -Compress
    Write-Utf8Stdout $json
    exit 0
  }
  if ($result -eq [System.Windows.Forms.DialogResult]::Cancel) {
    Write-Utf8Stdout '{"status":"cancelled"}'
    exit 0
  }

  Write-Utf8Stderr ('意外的对话框返回状态：' + [string]$result)
  exit 1
} catch {
  Write-Utf8Stderr $_.Exception.Message
  exit 1
} finally {
  if ($null -ne $dialog) {
    $dialog.Dispose()
  }
  if ($null -ne $owner) {
    $owner.Close()
    $owner.Dispose()
  }
}
