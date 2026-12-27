# Proves D: (a virtual disk file) comes back by itself after a real Windows restart.
# Run with -Stage Before, choose Start > Power > Restart (not Shut down), sign in, touch nothing, run -Stage After.
# Reads only, except for one small state file. No administrator window. Never attaches, formats or restarts anything.
param(
  [Parameter(Mandatory = $true)][ValidateSet('Before', 'After')][string]$Stage,
  [ValidateSet('yes', 'no')][string]$RecoveryKeyListed = 'no',
  [string]$StateFile = (Join-Path $(if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }) 'pc-care\devdrive-before.json'),
  [string]$VhdPath = 'C:\DevDrive\DevDrive.vhdx',
  [string]$TaskName = 'Attach DevDrive at startup',
  [string[]]$MustExist = @('D:\Worktrees\hermes-new'),
  [string]$FactsFile = ''   # tests only: read the machine's facts from JSON instead of from Windows
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-Facts {
  if ($FactsFile) { return (Get-Content -Raw -LiteralPath $FactsFile | ConvertFrom-Json) }
  $drive = [IO.DriveInfo]'D:\'
  # A task that runs as SYSTEM is hidden from a normal window: "Access is denied" means it is there.
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $query = (& "$env:SystemRoot\System32\schtasks.exe" /query /tn $TaskName 2>&1 | Out-String); $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $task = if ($code -eq 0 -or $query -match 'Access is denied') { 'present' } elseif ($query -match 'cannot find') { 'missing' } else { 'unknown' }
  $lock = -1
  try { $lock = [int](New-Object -ComObject Shell.Application).NameSpace('C:\').Self.ExtendedProperty('System.Volume.BitLockerProtection') } catch { }
  [pscustomobject]@{
    now        = (Get-Date).ToString('o')
    bootTime   = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')
    dReady     = [bool]$drive.IsReady
    dLabel     = $(if ($drive.IsReady) { [string]$drive.VolumeLabel } else { '' })
    dSizeBytes = $(if ($drive.IsReady) { [long]$drive.TotalSize } else { 0 })
    vhdExists  = [bool](Test-Path -LiteralPath $VhdPath)
    task       = $task
    missing    = @($MustExist | Where-Object { -not (Test-Path -LiteralPath $_) })
    bitlockerC = $lock
  }
}

# Invalidate old evidence before collecting facts, even when collection fails.
if ($Stage -eq 'Before' -and [IO.File]::Exists($StateFile)) { [IO.File]::Delete($StateFile) }
$facts = Get-Facts
$problems = @()
if (-not $facts.dReady) { $problems += 'D: is not there' }
if (-not $facts.vhdExists) { $problems += "the drive file $VhdPath is missing" }
if ($facts.task -eq 'missing') { $problems += "the startup task '$TaskName' is missing" }
if ($facts.task -eq 'unknown') { $problems += "could not tell whether the startup task '$TaskName' exists" }
if (@($facts.missing).Count) { $problems += "folders missing: $(@($facts.missing) -join ', ')" }

if ($Stage -eq 'Before') {
  # Anything but a plain "off" (2) is treated as locked, so an unreadable state still asks for the key.
  if ($facts.bitlockerC -ne 2 -and $RecoveryKeyListed -ne 'yes') {
    $problems += 'check on your phone that the disk recovery key is listed (job 27), then add -RecoveryKeyListed yes. Never type the key itself'
  }
  $now = [datetime]$facts.now
  $minutes = $now.Hour * 60 + $now.Minute
  if (($minutes -ge 105 -and $minutes -lt 330) -or ($now.DayOfWeek -eq 'Sunday' -and $minutes -lt 450)) {
    $problems += 'backups run now; restart after 5:30 am (7:30 am on Sundays)'
  }
  if (-not $problems.Count) {
    $dir = Split-Path -Parent $StateFile
    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $facts | ConvertTo-Json | Set-Content -LiteralPath $StateFile -Encoding UTF8
  }
} else {
  if (-not (Test-Path -LiteralPath $StateFile)) { $problems += 'no Before record found; run -Stage Before first, then restart' }
  else {
    $before = Get-Content -Raw -LiteralPath $StateFile | ConvertFrom-Json
    if (-not (([datetime]$facts.bootTime) -gt ([datetime]$before.now))) { $problems += 'Windows has not restarted since the Before check (use Restart, not Shut down)' }
    if ($facts.dReady -and ($facts.dLabel -ne $before.dLabel -or [long]$facts.dSizeBytes -ne [long]$before.dSizeBytes)) {
      $problems += 'D: is a different disk from before (label or size changed)'
    }
  }
}

if ($problems.Count) {
  Write-Output "FAIL ($Stage)"
  $problems | ForEach-Object { Write-Output " - $_" }
  exit 1
}
if ($Stage -eq 'Before') { Write-Output 'PASS (Before): safe to restart. Restart now, sign in, then run -Stage After without opening anything on D:.' }
else { [IO.File]::Delete($StateFile); Write-Output 'PASS (After): Windows restarted and D: came back by itself.' }
exit 0
