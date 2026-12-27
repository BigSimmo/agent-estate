# Facts for the monthly PC care report, as JSON. Reads only; no administrator window. A value that can't be read is null.
param([string[]]$Tasks = @(), [string]$TasksBase64 = '')
$ErrorActionPreference = 'SilentlyContinue'
if ($TasksBase64) {
  try {
    $decoded = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TasksBase64))
    $parsed = $decoded | ConvertFrom-Json
    $Tasks = @($parsed | Where-Object { $_ -is [string] -and $_.Trim() })
  } catch {
    $Tasks = @()
  }
}
$drives = @()
try {
  $drives = @(foreach ($d in [IO.DriveInfo]::GetDrives()) {
    try {
      if ($d.DriveType -eq 'Fixed' -and $d.IsReady) {
        @{ name = $d.Name.Substring(0, 2); freeGB = [math]::Round($d.AvailableFreeSpace / 1GB, 1); totalGB = [math]::Round($d.TotalSize / 1GB, 1) }
      }
    } catch { }
  })
} catch { $drives = @() }
$os = Get-CimInstance Win32_OperatingSystem
$uptime = if ($os -and $os.LastBootUpTime -is [datetime]) { [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalDays, 1) } else { $null }
$reboot = (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or
  (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
$fix = Get-HotFix | Where-Object { $_.InstalledOn -is [datetime] } | Sort-Object InstalledOn | Select-Object -Last 1
$updateDays = if ($fix) { [int][math]::Floor(((Get-Date) - $fix.InstalledOn).TotalDays) } else { $null }
$mp = Get-MpComputerStatus
$lock = $null
try {
  $ns = (New-Object -ComObject Shell.Application).NameSpace('C:\')
  if ($ns -and $ns.Self) {
    $rawLock = $ns.Self.ExtendedProperty('System.Volume.BitLockerProtection')
    if ($null -ne $rawLock) { $lock = [int]$rawLock }
  }
} catch { }
$nodePath = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs\node.exe' } else { '' }
$nodeHash = $null
if ($nodePath -and (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
  $hashObj = Get-FileHash -LiteralPath $nodePath -Algorithm SHA256 -ErrorAction SilentlyContinue
  if ($hashObj -and $hashObj.Hash) { $nodeHash = $hashObj.Hash }
}
$goldenDays = $null
if ($env:LOCALAPPDATA) {
  $goldenRoot = Join-Path $env:LOCALAPPDATA 'golden-config'
  if (Test-Path -LiteralPath $goldenRoot -PathType Container) {
    $bestGolden = $null
    foreach ($dir in (Get-ChildItem -LiteralPath $goldenRoot -Directory -ErrorAction SilentlyContinue)) {
      if ($dir.Name -match '^(\d{8})') {
        $parsedDate = [datetime]::MinValue
        if ([datetime]::TryParseExact($Matches[1], 'yyyyMMdd', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$parsedDate)) {
          if ($null -eq $bestGolden -or $parsedDate -gt $bestGolden) { $bestGolden = $parsedDate }
        }
      }
    }
    if ($null -ne $bestGolden) { $goldenDays = [int][math]::Floor(((Get-Date) - $bestGolden).TotalDays) }
  }
}
# 0 = worked, 267009 = running now, 267011 = not run yet.
$unread = @()
$failing = @(foreach ($name in $Tasks) {
  try {
    $escaped = [WildcardPattern]::Escape($name)
    $task = @(Get-ScheduledTask -TaskName $escaped -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq $name })
    if ($task.Count -ne 1) { $unread += $name; continue }
    $info = $task[0] | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
    if (-not $info -or $null -eq $info.LastTaskResult) { $unread += $name; continue }
    if ($info.LastTaskResult -notin 0, 267009, 267011) { @{ name = $name; result = $info.LastTaskResult } }
  } catch {
    $unread += $name
  }
})
$defenderOn = if ($mp -and $null -ne $mp.RealTimeProtectionEnabled) { [bool]$mp.RealTimeProtectionEnabled } else { $null }
$defenderAge = if ($mp -and $null -ne $mp.AntivirusSignatureAge -and [int64]$mp.AntivirusSignatureAge -ge 0 -and [int64]$mp.AntivirusSignatureAge -lt 4294967295) { [int64]$mp.AntivirusSignatureAge } else { $null }
@{
  drives = $drives; uptimeDays = $uptime; rebootPending = [bool]$reboot; lastUpdateDays = $updateDays
  defenderOn = $defenderOn; defenderAgeDays = $defenderAge
  bitlockerC = $lock; nodeHash = $nodeHash; goldenConfigDays = $goldenDays; failingTasks = $failing; requestedTasks = $Tasks.Count; unreadTasks = $unread
} | ConvertTo-Json -Depth 5 -Compress
