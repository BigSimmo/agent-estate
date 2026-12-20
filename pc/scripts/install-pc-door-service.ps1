<#
.SYNOPSIS
  F68: run the Dot PC door (ai-rules dot-pc-door/server.py) as an always-on Windows startup task.
.DESCRIPTION
  Uses a Task Scheduler task (the wrapper this repo already uses for PC jobs, for example
  Estate_Cloudflare_Export_Weekly), not a new service manager. Safe by default: nothing changes
  unless you pass -Apply. Without -Apply the script only prints what it WOULD do (-WhatIf is the default).
  Any existing task of the same name is exported to a backup XML first, and the undo command is printed.
  Never edits ai-rules; the door file is only referenced by path.
.PARAMETER DoorPath
  Full path to dot-pc-door\server.py (required, must exist).
.PARAMETER PythonPath
  Python to run it with. Default: python.exe found on PATH.
.PARAMETER TaskName
  Default Estate_PC_Door.
.PARAMETER BackupDir
  Where the old task XML is saved. Default %USERPROFILE%\Backups\pc-door-service.
.PARAMETER Apply
  Actually register the task. Omit for a dry run (-WhatIf).
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$DoorPath,
  [string]$PythonPath,
  [string]$TaskName = 'Estate_PC_Door',
  [string]$BackupDir = (Join-Path $env:USERPROFILE 'Backups\pc-door-service'),
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
# -WhatIf is the default: only -Apply turns it off.
if (-not $Apply) { $WhatIfPreference = $true }

if (-not (Test-Path -LiteralPath $DoorPath -PathType Leaf)) { throw "Door file not found: $DoorPath" }
if (-not $PythonPath) { $PythonPath = (Get-Command python.exe -ErrorAction Stop).Source }
if (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) { throw "Python not found: $PythonPath" }

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupFile = Join-Path $BackupDir "$TaskName-$stamp.xml"

if ($existing) {
  if ($PSCmdlet.ShouldProcess($backupFile, "Back up existing task $TaskName")) {
    New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    Export-ScheduledTask -TaskName $TaskName | Set-Content -LiteralPath $backupFile -Encoding Unicode
    Write-Output "Backed up existing task to $backupFile"
  }
}

$action   = New-ScheduledTaskAction -Execute $PythonPath -Argument ('"{0}"' -f $DoorPath) -WorkingDirectory (Split-Path -Parent $DoorPath)
$trigger  = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited

if ($PSCmdlet.ShouldProcess($TaskName, "Register startup task running $PythonPath $DoorPath")) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Write-Output "Registered $TaskName. Start now with: Start-ScheduledTask -TaskName $TaskName"
}

Write-Output ''
Write-Output 'UNDO (removes the task; the door file is untouched):'
Write-Output "  pwsh -File `"$PSScriptRoot\uninstall-pc-door-service.ps1`" -TaskName $TaskName -Apply"
if ($existing) { Write-Output "RESTORE the previous task: Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath `"$backupFile`") -Force" }
if (-not $Apply) { Write-Output ''; Write-Output 'Dry run only (-WhatIf default). Nothing was changed. Add -Apply to install.' }
