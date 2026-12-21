<#
.SYNOPSIS
  F6: register (or remove) the daily PC task that posts registry status to the edge hub.
.DESCRIPTION
  Task Estate_Registry_Status_Daily runs registry-status-post.mjs --apply every day at 07:40 local time,
  as the current user, hidden, and ignores a second start while one is already running.
  The hub token is read at run time from the existing Credential Manager entry; it is never stored in the task.
  Safe by default: nothing changes unless you pass -Apply. -Uninstall removes the task.
.PARAMETER RepoPath
  agent-estate checkout. Default: two levels above this script.
.PARAMETER NodePath
  node.exe. Default: node on PATH.
.PARAMETER TaskName
  Default Estate_Registry_Status_Daily.
.PARAMETER Apply
  Register the task. Omit for a dry run.
.PARAMETER Uninstall
  Remove the task. Combine with -Apply to actually remove it.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoPath,
  [string]$NodePath,
  [string]$TaskName = 'Estate_Registry_Status_Daily',
  [switch]$Apply,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 can leave $PSScriptRoot empty while param defaults bind.
$here = $PSScriptRoot
if ([string]::IsNullOrEmpty($here)) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrEmpty($RepoPath)) { $RepoPath = [System.IO.Path]::GetFullPath((Join-Path $here '..\..')) }

$undo = "pwsh -File `"$here\install-registry-status-task.ps1`" -Uninstall -Apply -TaskName `"$TaskName`" -RepoPath `"$RepoPath`""
$reinstall = "pwsh -File `"$here\install-registry-status-task.ps1`" -Apply -TaskName `"$TaskName`" -RepoPath `"$RepoPath`""

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Output "Scheduled task '$TaskName' is not installed; nothing to remove."
    Write-Output "UNDO (already absent). Re-install: $reinstall"
    exit 0
  }
  if (-not $Apply) {
    Write-Output "Dry run: would remove scheduled task '$TaskName'. Nothing was changed. Add -Apply to uninstall."
    Write-Output "UNDO: $undo"
    exit 0
  }
  if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled task '$TaskName'."
  }
  Write-Output "UNDO of this uninstall (re-install): $reinstall"
  exit 0
}

if (-not $Apply) { $WhatIfPreference = $true }

$script = Join-Path $here 'registry-status-post.mjs'
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { throw "Poster script not found: $script" }
if (-not (Test-Path -LiteralPath (Join-Path $RepoPath 'registry\build.py') -PathType Leaf)) {
  throw "registry\build.py not found under $RepoPath"
}
if (-not $NodePath) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { throw 'node is not on PATH.' }
  $NodePath = $nodeCmd.Source
}
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "Node not found: $NodePath" }

$action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"{0}" --apply --repo "{1}"' -f $script, $RepoPath) -WorkingDirectory $RepoPath
$trigger = New-ScheduledTaskTrigger -Daily -At '07:40'
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

if ($PSCmdlet.ShouldProcess($TaskName, "Register daily 07:40 hidden user task: $NodePath `"$script`" --apply --repo `"$RepoPath`"")) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Write-Output "Registered '$TaskName' (daily 07:40, user-level, hidden, IgnoreNew)."
} else {
  Write-Output "WhatIf: would register '$TaskName' daily at 07:40 running: $NodePath `"$script`" --apply --repo `"$RepoPath`""
  Write-Output 'Dry run only. Nothing was changed. Add -Apply to install.'
}

Write-Output ''
Write-Output 'UNDO (one step, removes only this task):'
Write-Output "  $undo"
