<#
.SYNOPSIS
  F6: register (or remove) the daily PC task that posts registry status to the edge hub.
.DESCRIPTION
  Task Estate_Registry_Status_Daily runs registry-status-post.mjs --apply every day at 07:40 local time,
  as the current user, hidden, and ignores a second start while one is already running.
  The hub token is read at run time from the existing Credential Manager entry; it is never stored in the task.
  Safe by default: nothing changes unless you pass -Apply. Existing tasks are never replaced.
  -Uninstall removes only a matching task registered by this version of the installer.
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
  [ValidatePattern('\A[^\\/\[\]*?"<>|:\x00-\x1F]+\z')]
  [string]$TaskName = 'Estate_Registry_Status_Daily',
  [switch]$Apply,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 can leave $PSScriptRoot empty while param defaults bind.
$here = $PSScriptRoot
if ([string]::IsNullOrEmpty($here)) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrEmpty($RepoPath)) { $RepoPath = [System.IO.Path]::GetFullPath((Join-Path $here '..\..')) }

$RepoPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RepoPath)
$taskPath = '\'
$taskDescription = 'Agent Estate F6 registry status poster (managed installer)'
$script = Join-Path $here 'registry-status-post.mjs'
$actionArgs = '"{0}" --apply --repo "{1}"' -f $script, $RepoPath

function Find-RegistryStatusTask {
  # Enumerate before filtering so absence is distinct from a failed scheduler query.
  Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -eq $taskPath -and $_.TaskName -eq $TaskName }
}

$existing = Find-RegistryStatusTask
if ($Uninstall) {
  if (-not $existing) {
    Write-Output "Scheduled task '$TaskName' is absent from the root task folder."
    return
  }
} elseif ($existing) {
  throw "Scheduled task '$TaskName' already exists in the root task folder. Its definition was left intact."
}

if (-not $NodePath) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { throw 'node is not on PATH. Supply the NodePath used to register the task.' }
  $NodePath = $nodeCmd.Source
}
$NodePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($NodePath)

function Quote-Literal([string]$Value) {
  return "'" + $Value.Replace("'", "''") + "'"
}

$entryPoint = Quote-Literal (Join-Path $here 'install-registry-status-task.ps1')
$taskNameArg = Quote-Literal $TaskName
$repoArg = Quote-Literal $RepoPath
$nodeArg = Quote-Literal $NodePath
$undo = "pwsh -File $entryPoint -Uninstall -Apply -TaskName $taskNameArg -RepoPath $repoArg -NodePath $nodeArg"
$reinstall = "pwsh -File $entryPoint -Apply -TaskName $taskNameArg -RepoPath $repoArg -NodePath $nodeArg"

if ($Uninstall) {
  $actions = @($existing.Actions)
  if ($existing.Description -cne $taskDescription -or $actions.Count -ne 1 -or
      $actions[0].Execute -ne $NodePath -or $actions[0].Arguments -cne $actionArgs -or
      $actions[0].WorkingDirectory -ne $RepoPath) {
    throw "Scheduled task '$TaskName' does not match this installer's recorded action. Its definition was left intact."
  }
  if (-not $Apply) {
    Write-Output "Dry run: would remove scheduled task '$TaskName' from the root task folder."
    Write-Output "UNDO: $undo"
    return
  }
  if ($PSCmdlet.ShouldProcess("$taskPath$TaskName", 'Unregister scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -Confirm:$false
    Write-Output "Removed '$taskPath$TaskName'. Re-install: $reinstall"
  }
  return
}

if (-not $Apply) { $WhatIfPreference = $true }
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { throw "Poster script not found: $script" }
if (-not (Test-Path -LiteralPath (Join-Path $RepoPath 'registry\build.py') -PathType Leaf)) {
  throw "registry\build.py not found under $RepoPath"
}
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "Node not found: $NodePath" }

$action = New-ScheduledTaskAction -Execute $NodePath -Argument $actionArgs -WorkingDirectory $RepoPath
$trigger = New-ScheduledTaskTrigger -Daily -At '07:40'
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

if ($PSCmdlet.ShouldProcess("$taskPath$TaskName", "Register daily 07:40 hidden user task: $NodePath `"$script`" --apply --repo `"$RepoPath`"")) {
  Register-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -Description $taskDescription -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
  Write-Output "Registered '$TaskName' (daily 07:40, user-level, hidden, IgnoreNew)."
} else {
  Write-Output "WhatIf: would register '$TaskName' daily at 07:40 running: $NodePath `"$script`" --apply --repo `"$RepoPath`""
  Write-Output 'Dry run only. Nothing was changed. Add -Apply to install.'
}

Write-Output ''
Write-Output 'UNDO (one step, removes only this task):'
Write-Output "  $undo"
