<#
.SYNOPSIS
Previews removal of the owned Switchboard PC logon task. Use -Apply to stop
and remove it, or -Apply -Restore <backup-id> to restore an earlier definition.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [switch]$Apply,
  [ValidatePattern('^[a-f0-9]{32}$')][string]$Restore
)
$ErrorActionPreference = 'Stop'
$applyRequested = $Apply
. (Join-Path $PSScriptRoot 'install-switchboard.ps1')

if (!$applyRequested) { $WhatIfPreference = $true }
$operation = if ($Restore) { 'Restore the owned task from backup' } else { 'Stop and remove the owned task' }
if (!$PSCmdlet.ShouldProcess("\$taskName", $operation)) { return }

$restoreXml = if ($Restore) {
  $xml = [IO.File]::ReadAllText((Get-SwitchboardFile "$Restore.xml"))
  Assert-SwitchboardTask $xml
  $xml
}
$existing = Get-SwitchboardTask
if (!$existing -and !$restoreXml) { return }
$backup = if ($existing) { Save-SwitchboardTask $existing }
Write-SwitchboardUndo $backup

if ($existing) { Stop-ScheduledTask -TaskName $taskName -TaskPath $taskPath }
if ($restoreXml) {
  Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Xml $restoreXml -Force:([bool]$existing) | Out-Null
  $null = Get-SwitchboardTask
  Write-Output "Restored \$taskName"
} else {
  Unregister-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Confirm:$false
  if (Get-SwitchboardTask) { throw 'The Switchboard task is still registered.' }
  Write-Output "Removed \$taskName"
}
