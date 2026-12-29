# Registers the daily 08:00 AWST single-writer sync for personal/billing renewals
# -> Todoist "Renewals & bills" + Google Calendar "Subscriptions" (Josh, 29 Dec 2026).
# Undo: Unregister-ScheduledTask -TaskName 'Personal_Renewals_Sync' -Confirm:$false
param(
  [string]$ScriptPath = '',
  [string]$ExtraDatesPath = ''
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($ScriptPath)) {
  $ScriptPath = Join-Path $PSScriptRoot 'sync-personal-renewals.mjs'
}
$ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).Path
$node = (Get-Command node.exe -ErrorAction Stop).Source
$arg = ('"{0}" --apply' -f $ScriptPath)
if (-not [string]::IsNullOrWhiteSpace($ExtraDatesPath)) {
  $arg += (' --extra-dates "{0}"' -f (Resolve-Path -LiteralPath $ExtraDatesPath).Path)
}
$action = New-ScheduledTaskAction -Execute $node -Argument $arg -WorkingDirectory (Split-Path -Parent $ScriptPath)
$trigger = New-ScheduledTaskTrigger -Daily -At 8:00am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'Personal_Renewals_Sync' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Get-ScheduledTask -TaskName 'Personal_Renewals_Sync' | Select-Object TaskName, State
