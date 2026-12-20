$entry = Join-Path (Split-Path -Parent $PSScriptRoot) 'lib\zk.mjs'
$legacyArgs = ($PSVersionTable.PSVersion -lt [version]'7.3') -or ($PSNativeCommandArgumentPassing -eq 'Legacy')
$pass = @($entry, 'gemini')
foreach ($a in $args) {
  $s = if ($a -is [array]) { $a -join ',' } else { [string]$a }
  if ($legacyArgs) {
    if ($s -eq '') {
      $s = '""'
    } else {
      $s = [regex]::Replace($s, '(\\*)"', '$1$1\"')
      if ($s -match '[ \t]') {
        $s = [regex]::Replace($s, '(\\+)$', '$1$1')
      }
    }
  }
  $pass += $s
}
# 5.1 里 New-Object 得到的编码对象外面包了一层，$OutputEncoding 认不出来，管道里的中文会变成问号，所以用 ::new
$utf8 = [System.Text.UTF8Encoding]::new($false)
$prevOut = $OutputEncoding
$prevConOut = $null
$prevConIn = $null
$OutputEncoding = $utf8
try {
  $prevConOut = [Console]::OutputEncoding
  [Console]::OutputEncoding = $utf8
} catch {}
try {
  $prevConIn = [Console]::InputEncoding
  [Console]::InputEncoding = $utf8
} catch {}
$code = 1
try {
  if ($MyInvocation.ExpectingInput) {
    $input | & node @pass
  } else {
    & node @pass
  }
  if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE }
} finally {
  $OutputEncoding = $prevOut
  if ($null -ne $prevConOut) { try { [Console]::OutputEncoding = $prevConOut } catch {} }
  if ($null -ne $prevConIn) { try { [Console]::InputEncoding = $prevConIn } catch {} }
}
exit $code
