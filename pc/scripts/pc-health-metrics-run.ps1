# Runs pc-health-metrics.mjs (and pc-estate-checkins.mjs when installed) with the hub key
# from Windows Credential Manager (HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN).
# Zero Add-Type C# compilation (prevents csc.exe hangs under high CPU and Task Scheduler PT5M kills).
# The key is only placed in this process's environment; it is never printed or written to disk.
param([switch]$Send, [switch]$SkipEstate)
$ErrorActionPreference = 'Stop'

function Get-CredManSecretFast {
  param([Parameter(Mandatory = $true)][string]$TargetName)
  $py = $null
  foreach ($cand in @(
    'C:\Users\joshs\AppData\Local\Programs\Python\Python312\python.exe',
    (Get-Command python -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
  )) {
    if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $py = $cand; break }
  }
  if (-not $py) { throw 'python executable not found for CredMan read' }
  $code = @'
import ctypes, sys
from ctypes import wintypes as w
target = sys.argv[1]
adv = ctypes.WinDLL('advapi32', use_last_error=True)
class CRED(ctypes.Structure):
    _fields_ = [
        ('Flags', w.DWORD), ('Type', w.DWORD), ('TargetName', w.LPWSTR), ('Comment', w.LPWSTR),
        ('LastWritten', w.FILETIME), ('CredentialBlobSize', w.DWORD),
        ('CredentialBlob', ctypes.POINTER(ctypes.c_byte)), ('Persist', w.DWORD),
        ('AttributeCount', w.DWORD), ('Attributes', ctypes.c_void_p),
        ('TargetAlias', w.LPWSTR), ('UserName', w.LPWSTR),
    ]
adv.CredReadW.argtypes = [w.LPWSTR, w.DWORD, w.DWORD, ctypes.POINTER(ctypes.POINTER(CRED))]
adv.CredReadW.restype = w.BOOL
adv.CredFree.argtypes = [ctypes.c_void_p]
ptr = ctypes.POINTER(CRED)()
if not adv.CredReadW(target, 1, 0, ctypes.byref(ptr)):
    sys.exit(2)
try:
    size = ptr.contents.CredentialBlobSize
    if size <= 0 or not ptr.contents.CredentialBlob:
        sys.exit(3)
    raw = ctypes.string_at(ptr.contents.CredentialBlob, size)
    is_utf16 = (len(raw) >= 2 and len(raw) % 2 == 0 and raw[1] == 0)
    val = raw.decode('utf-16-le' if is_utf16 else 'utf-8').strip()
    if not val:
        sys.exit(4)
    sys.stdout.write(val)
finally:
    adv.CredFree(ptr)
'@
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $py
  $psi.Arguments = "-B -c `"$($code.Replace('"', '\"'))`" `"$TargetName`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  if (-not $p.WaitForExit(15000)) {
    try { $p.Kill() } catch {}
    throw 'CredMan read timed out after 15s'
  }
  $val = $p.StandardOutput.ReadToEnd().Trim()
  if ($p.ExitCode -ne 0 -or -not $val) { return $null }
  return $val
}

$nodeExe = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
  $nodeExe = (Get-Command node -ErrorAction Stop).Source
}
$metricsScript = Join-Path $PSScriptRoot 'pc-health-metrics.mjs'
$estateScript = Join-Path $PSScriptRoot 'pc-estate-checkins.mjs'
$log = Join-Path $PSScriptRoot 'last-run.txt'
$estateLog = Join-Path $PSScriptRoot 'last-estate-run.txt'

function Invoke-NodeBounded {
  param([string]$ScriptPath, [string[]]$ExtraArgs, [int]$TimeoutMs)
  $argStr = '"' + $ScriptPath + '"'
  if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
    $argStr += ' ' + ($ExtraArgs -join ' ')
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeExe
  $psi.Arguments = $argStr
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($TimeoutMs)) {
    try { $p.Kill() } catch {}
    return @{ Code = 124; Text = "node timed out after ${TimeoutMs}ms" }
  }
  $combined = ($outTask.GetAwaiter().GetResult() + "`n" + $errTask.GetAwaiter().GetResult()).Trim()
  return @{ Code = $p.ExitCode; Text = $combined }
}

$code = 0
$summary = ''
try {
  if ($Send) {
    $env:EDGE_HUB_TOKEN = Get-CredManSecretFast -TargetName 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN'
    if (-not $env:EDGE_HUB_TOKEN) { throw 'hub key missing in Windows Credential Manager' }
    $m = Invoke-NodeBounded -ScriptPath $metricsScript -ExtraArgs @('--send') -TimeoutMs 60000
  } else {
    $m = Invoke-NodeBounded -ScriptPath $metricsScript -ExtraArgs @() -TimeoutMs 45000
  }
  $code = $m.Code
  $summary = $m.Text
  "$(Get-Date -Format s) exit $code $($summary.Trim())" | Set-Content -Encoding UTF8 $log

  if (-not $SkipEstate -and (Test-Path -LiteralPath $estateScript -PathType Leaf)) {
    if ($Send) {
      # Collection (~15s max) + sendCheckins overallBudgetMs (75s) + margin, staying under PT5M combined with metrics.
      $e = Invoke-NodeBounded -ScriptPath $estateScript -ExtraArgs @('--send') -TimeoutMs 150000
    } else {
      $e = Invoke-NodeBounded -ScriptPath $estateScript -ExtraArgs @() -TimeoutMs 60000
    }
    "$(Get-Date -Format s) exit $($e.Code) $($e.Text.Trim())" | Set-Content -Encoding UTF8 $estateLog
    if ($code -eq 0 -and $e.Code -ne 0) { $code = $e.Code }
    $summary = ($summary + "`n" + $e.Text).Trim()
  }
} catch {
  $summary = $_.Exception.Message
  $code = 4
  "$(Get-Date -Format s) exit $code $summary" | Set-Content -Encoding UTF8 $log
} finally {
  Remove-Item Env:EDGE_HUB_TOKEN -ErrorAction SilentlyContinue
}
Write-Output $summary
exit $code
