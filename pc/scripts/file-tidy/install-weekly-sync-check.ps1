<#
.SYNOPSIS
  Registers (or removes) the weekly two-way sync check (F181) as a Windows scheduled task.
.DESCRIPTION
  Task 'File-tidy weekly sync check' runs sync-check.mjs every Sunday at 05:13 local time.
  It only reads and compares files; it never changes the compared files. Reports go to
  %LOCALAPPDATA%\file-tidy\reports. Create %LOCALAPPDATA%\file-tidy\sync-check.json first
  (see sync-check.example.json).
  -WhatIf  prints what would be registered and changes nothing.
  -Uninstall  removes the task (the undo). Config and reports are left alone.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$TaskName = 'File-tidy weekly sync check'

if ($Uninstall) {
  if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    Write-Output "Scheduled task '$TaskName' is not installed; nothing to remove."
    exit 0
  }
  if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled task '$TaskName'."
  }
  return
}

$script = Join-Path $PSScriptRoot 'sync-check.mjs'
if (-not (Test-Path -LiteralPath $script)) { throw 'sync-check.mjs not found beside this script.' }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node is not on PATH.' }
$config = Join-Path $env:LOCALAPPDATA 'file-tidy\sync-check.json'
if (-not (Test-Path -LiteralPath $config)) { Write-Warning "Config not found yet: $config (create it before the first run)." }

$action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}"' -f $script) -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '05:13'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)

if ($PSCmdlet.ShouldProcess($TaskName, "Register weekly Sunday 05:13: $node `"$script`"")) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Description 'Two-way PC vs cloud copy check (counts-only report). Undo: install-weekly-sync-check.ps1 -Uninstall' | Out-Null
  Write-Output "Registered '$TaskName' (Sundays 05:13). Undo: .\install-weekly-sync-check.ps1 -Uninstall"
} else {
  Write-Output "WhatIf: would register '$TaskName' weekly on Sunday at 05:13 running: $node `"$script`""
}
