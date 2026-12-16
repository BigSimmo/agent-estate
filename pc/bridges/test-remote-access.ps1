# Only inspect parameter binding and syntax. No commands from the script run.
$ErrorActionPreference = 'Stop'
$command = Get-Command (Join-Path $PSScriptRoot 'enable-remote-access.ps1')
$modes = $command.Parameters['Mode'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] }
if (($modes.ValidValues -join ',') -ne 'Status,DisableFunnel') { throw 'Unexpected remote access mode' }
if ($command.ScriptBlock.ToString() -match '(?i)funnel\s+--bg|tunnel\s+(create|route)|Register-ScheduledTask') {
  throw 'Public provisioning must be absent'
}
