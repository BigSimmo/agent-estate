<#
.SYNOPSIS
  F68 undo: stop and remove the PC door startup task. -WhatIf is the default; add -Apply to act.
  Exports the task to a backup XML first. Never touches the door file or ai-rules.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$TaskName = 'Estate_PC_Door',
  [string]$BackupDir = (Join-Path $env:USERPROFILE 'Backups\pc-door-service'),
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
if (-not $Apply) { $WhatIfPreference = $true }

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $existing) { Write-Output "No task named $TaskName. Nothing to do."; return }

$backupFile = Join-Path $BackupDir ("$TaskName-uninstall-{0}.xml" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
if ($PSCmdlet.ShouldProcess($backupFile, "Back up task $TaskName")) {
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  Export-ScheduledTask -TaskName $TaskName | Set-Content -LiteralPath $backupFile -Encoding Unicode
}
if ($PSCmdlet.ShouldProcess($TaskName, 'Stop and unregister task')) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output "Removed $TaskName."
}
Write-Output "RE-INSTALL from backup: Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath `"$backupFile`") -Force"
if (-not $Apply) { Write-Output 'Dry run only (-WhatIf default). Nothing was changed. Add -Apply to remove.' }
