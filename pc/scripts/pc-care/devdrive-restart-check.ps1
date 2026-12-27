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
$StateFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StateFile)

function Get-Facts {
  if ($FactsFile) { return (Get-Content -Raw -LiteralPath $FactsFile | ConvertFrom-Json) }
  $dReady = $false; $dLabel = ''; $dSizeBytes = [long]0
  try {
    $drive = [IO.DriveInfo]'D:\'
    if ($drive.IsReady) {
      $dReady = $true
      $dLabel = [string]$drive.VolumeLabel
      $dSizeBytes = [long]$drive.TotalSize
    }
  } catch { $dReady = $false; $dLabel = ''; $dSizeBytes = [long]0 }
  # A task that runs as SYSTEM is hidden from a normal window: "Access is denied" means it is there.
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $query = ''; $code = -1
  try {
    $query = (& "$env:SystemRoot\System32\schtasks.exe" /query /tn $TaskName 2>&1 | Out-String)
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  $task = if ($code -eq 0 -or $query -match 'Access is denied') { 'present' } elseif ($query -match 'cannot find') { 'missing' } else { 'unknown' }
  $lock = -1
  try {
    $ns = (New-Object -ComObject Shell.Application).NameSpace('C:\')
    if ($ns -and $ns.Self) {
      $rawLock = $ns.Self.ExtendedProperty('System.Volume.BitLockerProtection')
      if ($null -ne $rawLock) { $lock = [int]$rawLock }
    }
  } catch { }
  $os = Get-CimInstance Win32_OperatingSystem
  if (-not $os -or -not ($os.LastBootUpTime -is [datetime])) { throw 'Could not read Windows LastBootUpTime' }
  [pscustomobject]@{
    now        = (Get-Date).ToString('o')
    bootTime   = $os.LastBootUpTime.ToString('o')
    dReady     = $dReady
    dLabel     = $dLabel
    dSizeBytes = $dSizeBytes
    vhdExists  = [bool](Test-Path -LiteralPath $VhdPath -PathType Leaf)
    task       = $task
    missing    = @($MustExist | Where-Object { -not (Test-Path -LiteralPath $_) })
    bitlockerC = $lock
  }
}

function Parse-Stamp($value) {
  if ($value -is [datetimeoffset]) { return $value }
  if ($value -is [datetime]) { return [datetimeoffset]$value }
  if ($value -is [string] -and $value.Trim()) { return [datetimeoffset]::Parse($value, [Globalization.CultureInfo]::InvariantCulture) }
  throw 'Missing or invalid timestamp'
}

# Invalidate old evidence before collecting facts, even when collection fails.
if ($Stage -eq 'Before' -and (Test-Path -LiteralPath $StateFile -PathType Leaf)) { Remove-Item -LiteralPath $StateFile -Force }
$facts = Get-Facts
$problems = @()
if (-not $facts.dReady) { $problems += 'D: is not there' }
elseif ([long]$facts.dSizeBytes -le 0) { $problems += 'could not read D: disk size' }
if (-not $facts.vhdExists) { $problems += "the drive file $VhdPath is missing" }
if ($facts.task -eq 'missing') { $problems += "the startup task '$TaskName' is missing" }
if ($facts.task -eq 'unknown') { $problems += "could not tell whether the startup task '$TaskName' exists" }
if (@($facts.missing).Count) { $problems += "folders missing: $(@($facts.missing) -join ', ')" }

if ($Stage -eq 'Before') {
  # Anything but a plain "off" (2) is treated as locked, so an unreadable state still asks for the key.
  if ($facts.bitlockerC -ne 2 -and $RecoveryKeyListed -ne 'yes') {
    $problems += 'check on your phone that the disk recovery key is listed (job 27), then add -RecoveryKeyListed yes. Never type the key itself'
  }
  try {
    $now = Parse-Stamp $facts.now
    $null = Parse-Stamp $facts.bootTime
    $minutes = $now.Hour * 60 + $now.Minute
    if (($minutes -ge 105 -and $minutes -lt 330) -or ($now.DayOfWeek -eq 'Sunday' -and $minutes -lt 450)) {
      $problems += 'backups run now; restart after 5:30 am (7:30 am on Sundays)'
    }
  } catch {
    $problems += 'could not read valid system timestamps'
  }
  if (-not $problems.Count) {
    $dir = Split-Path -Parent $StateFile
    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $tmp = "$StateFile.tmp.$PID"
    try {
      $facts | ConvertTo-Json | Set-Content -LiteralPath $tmp -Encoding UTF8
      Move-Item -LiteralPath $tmp -Destination $StateFile -Force
    } finally {
      if (Test-Path -LiteralPath $tmp -PathType Leaf) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
  }
} else {
  if (-not (Test-Path -LiteralPath $StateFile -PathType Leaf)) { $problems += 'no Before record found; run -Stage Before first, then restart' }
  else {
    $before = $null
    $beforeNow = $null
    $beforeBoot = $null
    $beforeValid = $false
    try {
      $before = Get-Content -Raw -LiteralPath $StateFile | ConvertFrom-Json
      if ($before -and $before.PSObject.Properties['now'] -and $before.PSObject.Properties['bootTime'] -and
          $before.PSObject.Properties['dLabel'] -and $before.PSObject.Properties['dSizeBytes'] -and
          ($before.dLabel -is [string]) -and ([long]$before.dSizeBytes -gt 0)) {
        $beforeNow = Parse-Stamp $before.now
        $beforeBoot = Parse-Stamp $before.bootTime
        $beforeValid = $true
      }
    } catch { $beforeValid = $false }
    if (-not $beforeValid) {
      $problems += 'Before record is unreadable or invalid; run -Stage Before again, then restart'
    } else {
      try {
        $afterBoot = Parse-Stamp $facts.bootTime
        if (-not (($afterBoot -gt $beforeNow) -and ($afterBoot -gt $beforeBoot))) {
          $problems += 'Windows has not restarted since the Before check (use Restart, not Shut down)'
        }
      } catch {
        $problems += 'could not read Windows boot time'
      }
      if ($facts.dReady -and ($facts.dLabel -cne $before.dLabel -or [long]$facts.dSizeBytes -ne [long]$before.dSizeBytes)) {
        $problems += 'D: is a different disk from before (label or size changed)'
      }
    }
  }
}

if ($problems.Count) {
  Write-Output "FAIL ($Stage)"
  $problems | ForEach-Object { Write-Output " - $_" }
  exit 1
}
if ($Stage -eq 'Before') { Write-Output 'PASS (Before): safe to restart. Restart now, sign in, then run -Stage After without opening anything on D:.' }
else { Remove-Item -LiteralPath $StateFile -Force; Write-Output 'PASS (After): Windows restarted and D: came back by itself.' }
exit 0
