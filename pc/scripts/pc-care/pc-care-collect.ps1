# Facts for the monthly PC care report, as JSON. Reads only; no administrator window. A value that can't be read is null.
param([string[]]$Tasks = @())
$ErrorActionPreference = 'SilentlyContinue'
$drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } |
  ForEach-Object { @{ name = $_.Name.Substring(0, 2); freeGB = [math]::Round($_.AvailableFreeSpace / 1GB, 1); totalGB = [math]::Round($_.TotalSize / 1GB, 1) } })
$os = Get-CimInstance Win32_OperatingSystem
$uptime = if ($os) { [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalDays, 1) } else { $null }
$reboot = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or
  (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
$fix = Get-HotFix | Where-Object InstalledOn | Sort-Object InstalledOn | Select-Object -Last 1
$updateDays = if ($fix) { [int]((Get-Date) - $fix.InstalledOn).TotalDays } else { $null }
$mp = Get-MpComputerStatus
$lock = $null
try { $lock = (New-Object -ComObject Shell.Application).NameSpace('C:\').Self.ExtendedProperty('System.Volume.BitLockerProtection') } catch { }
$nodePath = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$nodeHash = if (Test-Path -LiteralPath $nodePath) { (Get-FileHash -LiteralPath $nodePath -ErrorAction SilentlyContinue).Hash } else { $null }
$golden = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'golden-config') -Directory |
  Where-Object Name -Match '^\d{8}' | Sort-Object Name | Select-Object -Last 1
$goldenDays = if ($golden) { [int]((Get-Date) - [datetime]::ParseExact($golden.Name.Substring(0, 8), 'yyyyMMdd', [Globalization.CultureInfo]::InvariantCulture)).TotalDays } else { $null }
# 0 = worked, 267009 = running now, 267011 = not run yet.
$unread = @()
$failing = @(foreach ($name in $Tasks) {
  $task = @(Get-ScheduledTask -TaskName $name)
  if ($task.Count -ne 1) { $unread += $name; continue }
  $info = $task | Get-ScheduledTaskInfo
  if ($null -eq $info.LastTaskResult) { $unread += $name; continue }
  if ($info.LastTaskResult -notin 0, 267009, 267011) { @{ name = $name; result = $info.LastTaskResult } }
})
@{
  drives = $drives; uptimeDays = $uptime; rebootPending = [bool]$reboot; lastUpdateDays = $updateDays
  defenderOn = $(if ($mp) { [bool]$mp.RealTimeProtectionEnabled } else { $null })
  defenderAgeDays = $(if ($mp) { [int]$mp.AntivirusSignatureAge } else { $null })
  bitlockerC = $lock; nodeHash = $nodeHash; goldenConfigDays = $goldenDays; failingTasks = $failing; requestedTasks = $Tasks.Count; unreadTasks = $unread
} | ConvertTo-Json -Depth 5 -Compress
