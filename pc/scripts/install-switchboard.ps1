<#
.SYNOPSIS
Previews registration of the Switchboard PC logon task. Use -Apply to register
and -Apply -Start to also start it. Run from the checkout that will host it.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$Url,
  [string]$TokenReference,
  [switch]$Apply,
  [switch]$Start,
  [ValidatePattern('^[a-f0-9]{32}$')][string]$Run
)
$ErrorActionPreference = 'Stop'

$taskName = 'Estate_Switchboard_PC'
$taskPath = '\'
$description = 'Agent Estate Switchboard PC logon task v1'
$stateRoot = Join-Path $env:LOCALAPPDATA 'Estate-Switchboard-PC'
$installer = $PSCommandPath
$hostEntry = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\vm\switchboard\pc-line.mjs'))
$workingDirectory = Split-Path -Parent $hostEntry
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$referencePattern = 'op://(?:[A-Za-z0-9_.% -]+/){2,3}[A-Za-z0-9_.% -]+'

function Get-SwitchboardSid {
  [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

function Test-SwitchboardUrl([string]$Value) {
  $uri = $null
  $Value -cmatch '\Ahttps://[^\s"\x00-\x1f]+\z' -and
    [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -and
    $uri.Host -and !$uri.UserInfo -and $Value -ceq $uri.GetLeftPart([UriPartial]::Authority)
}

function Get-SwitchboardFile([string]$Name) {
  if (Test-Path -LiteralPath $stateRoot) {
    $item = Get-Item -LiteralPath $stateRoot -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'The Switchboard state path is not an ordinary directory.'
    }
  }
  $file = Join-Path $stateRoot $Name
  if (Test-Path -LiteralPath $file) {
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'The Switchboard state file is not an ordinary file.'
    }
  }
  $file
}

function Read-SwitchboardEnv([string]$Id) {
  $file = Get-SwitchboardFile "$Id.env"
  $content = [IO.File]::ReadAllText($file)
  if ($content -cnotmatch ('\ASWITCHBOARD_HOST_TOKEN="' + $referencePattern + '"\r?\n?\z')) {
    throw 'The Switchboard reference file is invalid.'
  }
  $file
}

function Get-SwitchboardAction([string]$Id, [string]$Endpoint) {
  '-NoLogo -NoProfile -NonInteractive -File "{0}" -Run {1} -Url "{2}"' -f $installer, $Id, $Endpoint
}

function Assert-SwitchboardTask([xml]$Xml) {
  $task = $Xml.Task
  $principal = $task.Principals.Principal
  $action = $task.Actions.Exec
  $trigger = $task.Triggers.LogonTrigger
  $template = [regex]::Escape((Get-SwitchboardAction '<id>' '<endpoint>'))
  $pattern = '\A' + $template.Replace('<id>', '([a-f0-9]{32})').Replace('<endpoint>', '([^"]+)') + '\z'
  $sid = Get-SwitchboardSid
  if ($task.RegistrationInfo.Description -cne $description -or
      $task.Actions.ChildNodes.Count -ne 1 -or $action.Command -ine $powershell -or
      $action.WorkingDirectory -ine $workingDirectory -or
      $task.Principals.ChildNodes.Count -ne 1 -or $principal.UserId -ne $sid -or
      $principal.LogonType -ne 'InteractiveToken' -or $principal.RunLevel -ne 'LeastPrivilege' -or
      $task.Triggers.ChildNodes.Count -ne 1 -or $trigger.UserId -ne $sid -or
      $action.Arguments -cnotmatch $pattern) {
    throw 'The scheduled task does not match this Switchboard installation.'
  }
  $id, $endpoint = $Matches[1], $Matches[2]
  if (!(Test-SwitchboardUrl $endpoint)) { throw 'The scheduled task endpoint is invalid.' }
  $null = Read-SwitchboardEnv $id
}

function Get-SwitchboardTask {
  $existing = Get-ScheduledTask -TaskPath $taskPath | Where-Object TaskName -EQ $taskName
  if ($existing) {
    $xml = Export-ScheduledTask -TaskName $taskName -TaskPath $taskPath
    Assert-SwitchboardTask $xml
    $xml
  }
}

function Save-SwitchboardTask([string]$Xml) {
  $id = [Guid]::NewGuid().ToString('N')
  $backup = Get-SwitchboardFile "$id.xml"
  [IO.File]::WriteAllText($backup, $Xml, [Text.Encoding]::Unicode)
  $id
}

function Write-SwitchboardUndo([string]$Id) {
  $restore = if ($Id) { " -Restore $Id" } else { '' }
  Write-Output ('Undo with & "{0}" -Apply{1}' -f (Join-Path $PSScriptRoot 'uninstall-switchboard.ps1'), $restore)
}

# The companion uninstaller shares the ownership and backup checks.
if ($MyInvocation.InvocationName -eq '.') { return }

if (!(Test-SwitchboardUrl $Url)) { throw 'Supply the approved canonical HTTPS origin, without a path, query, fragment or credentials.' }
if ($Run) {
  if ($Apply -or $Start -or $TokenReference) { throw 'Invalid launch parameters.' }
  $referenceFile = Read-SwitchboardEnv $Run
  $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  $op = (Get-Command op.exe -CommandType Application | Select-Object -First 1).Source
  if (!(Test-Path -LiteralPath $hostEntry -PathType Leaf)) { throw 'The Switchboard PC entry point is unavailable.' }
  # op run also resolves references in inherited environment variables.
  foreach ($variable in Get-ChildItem Env:) {
    if ($variable.Value -like 'op://*') { [Environment]::SetEnvironmentVariable($variable.Name, $null) }
  }
  [Environment]::SetEnvironmentVariable('SWITCHBOARD_HOST_TOKEN', $null)
  [Environment]::SetEnvironmentVariable('NODE_OPTIONS', $null)
  $env:SWITCHBOARD_URL = $Url
  & $op run --env-file $referenceFile -- $node $hostEntry
  exit $LASTEXITCODE
}
if ($TokenReference -cnotmatch ('\A' + $referencePattern + '\z')) {
  throw 'Supply one op:// vault/item/field or vault/item/section/field reference.'
}
if (!$Apply) { $WhatIfPreference = $true }
if (!$PSCmdlet.ShouldProcess("\$taskName", 'Register the limited user logon task')) { return }

$null = Get-Command node.exe, op.exe -CommandType Application
if (!(Test-Path -LiteralPath $hostEntry -PathType Leaf)) { throw 'The Switchboard PC entry point is unavailable.' }
$existing = Get-SwitchboardTask
$backup = if ($existing) { Save-SwitchboardTask $existing }
Write-SwitchboardUndo $backup

$id = [Guid]::NewGuid().ToString('N')
$file = Get-SwitchboardFile "$id.env"
$null = [IO.Directory]::CreateDirectory($stateRoot)
[IO.File]::WriteAllText($file, ('SWITCHBOARD_HOST_TOKEN="{0}"' -f $TokenReference) + "`r`n")

$sid = Get-SwitchboardSid
$action = New-ScheduledTaskAction -Execute $powershell -Argument (Get-SwitchboardAction $id $Url) -WorkingDirectory $workingDirectory
$trigger = New-ScheduledTaskTrigger -AtLogon -User $sid
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 1)
$task = New-ScheduledTask -Description $description -Action $action -Trigger $trigger -Principal $principal -Settings $settings
if ($existing) {
  Stop-ScheduledTask -TaskName $taskName -TaskPath $taskPath
}
Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -InputObject $task -Force:([bool]$existing) | Out-Null
$null = Get-SwitchboardTask
if ($Start) { Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath }
Write-Output "Registered \$taskName"
