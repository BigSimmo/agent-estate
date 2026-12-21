$ErrorActionPreference = 'Stop'
$installer = $env:REGISTRY_INSTALLER_FIXTURE
$taskName = 'Fixture registry'
$options = @{ RepoPath = $env:REGISTRY_REPO_FIXTURE; NodePath = $env:REGISTRY_NODE_FIXTURE; TaskName = $taskName }
$global:RegistryFixtureItems = @()
$global:RegistryFixtureRegisters = 0
$global:RegistryFixtureRemovals = 0
$global:RegistryFixtureEnables = 0
$global:RegistryFixtureExportFailure = $false
$receiptDirectory = Join-Path $env:LOCALAPPDATA 'AgentEstate\RegistryStatusUndo'

# These functions shadow every Scheduler command used by the installer.
function Get-ScheduledTask {
  [CmdletBinding()] param()
  $global:RegistryFixtureItems
}
function New-ScheduledTaskAction($Execute, $Argument, $WorkingDirectory) {
  [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory }
}
function New-ScheduledTaskTrigger { 'mock trigger' }
function New-ScheduledTaskSettingsSet([switch]$Disable) {
  [pscustomobject]@{ Enabled = -not $Disable; Mode = 'mock settings' }
}
function New-ScheduledTaskPrincipal { 'mock principal' }
function Register-ScheduledTask($TaskName, $TaskPath, $Description, $Action, $Trigger, $Settings, $Principal, [switch]$Force) {
  if ($Force -or $TaskPath -ne '\' -or $Settings.Enabled) { throw 'Registration was not safe and disabled' }
  $global:RegistryFixtureRegisters++
  $global:RegistryFixtureItems += [pscustomobject]@{
    TaskPath = $TaskPath; TaskName = $TaskName; Description = $Description; Actions = @($Action)
    Trigger = $Trigger; Settings = $Settings.Mode; Principal = $Principal; Enabled = $Settings.Enabled
  }
}
function Export-ScheduledTask {
  [CmdletBinding()] param($TaskName, $TaskPath)
  if ($global:RegistryFixtureExportFailure) { throw 'Synthetic Scheduler export failure' }
  $item = $global:RegistryFixtureItems | Where-Object { $_.TaskName -eq $TaskName -and $_.TaskPath -eq $TaskPath }
  if ($TaskPath -ne '\' -or -not $item) { throw 'Unexpected export target' }
  $activation = if (-not $item.Enabled) { '<Enabled>false</Enabled>' } else { '' }
  '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">' +
    "<Triggers><Mode>$($item.Trigger)</Mode><Enabled>true</Enabled></Triggers>" +
    "<Settings>$activation<Mode>$($item.Settings)</Mode></Settings>" +
    "<Principal>$($item.Principal)</Principal></Task>"
}
function Enable-ScheduledTask {
  [CmdletBinding()] param($TaskName, $TaskPath)
  $item = $global:RegistryFixtureItems | Where-Object { $_.TaskName -eq $TaskName -and $_.TaskPath -eq $TaskPath }
  if ($TaskPath -ne '\' -or -not $item -or $item.Enabled) { throw 'Unexpected activation target' }
  $receipts = @(Get-ChildItem -LiteralPath $receiptDirectory)
  if ($receipts.Count -ne 1 -or
      ([regex]::Matches([System.IO.File]::ReadAllText($receipts[0].FullName), '-ExpectedDefinitionSha256 [0-9A-F]{64}').Count -ne 2)) {
    throw 'Activation attempted before both undo commands were saved'
  }
  $global:RegistryFixtureEnables++
  $item.Enabled = $true
}
function Unregister-ScheduledTask($TaskName, $TaskPath, [bool]$Confirm) {
  if ($TaskName -ne 'Fixture registry' -or $TaskPath -ne '\') { throw 'Unexpected uninstall target' }
  $global:RegistryFixtureRemovals++
  $global:RegistryFixtureItems = @($global:RegistryFixtureItems | Where-Object { $_.TaskPath -ne $TaskPath -or $_.TaskName -ne $TaskName })
}
function Assert-Refused([scriptblock]$Action, [string]$Reason) {
  try { & $Action } catch { if ($_.Exception.Message -like "*$Reason*") { return }; throw }
  throw "Installer did not refuse: $Reason"
}

$otherFolder = [pscustomobject]@{ TaskPath = '\Other\'; TaskName = $taskName; Description = 'unrelated' }
$unrelated = [pscustomobject]@{ TaskPath = '\'; TaskName = $taskName; Description = 'unrelated'; Actions = @() }
$global:RegistryFixtureItems = @($otherFolder, $unrelated)
Assert-Refused { & $installer @options -Apply } 'already exists'
Assert-Refused { & $installer @options -Apply -Uninstall } 'does not match'
if ($global:RegistryFixtureRegisters -or $global:RegistryFixtureRemovals) { throw 'Collision modified the scheduler' }

$global:RegistryFixtureItems = @($otherFolder)
& $installer @options | Out-Null
if ($global:RegistryFixtureRegisters -or $global:RegistryFixtureEnables) { throw 'Dry-run registered or enabled a task' }

$global:RegistryFixtureExportFailure = $true
Assert-Refused { & $installer @options -Apply } 'did not enable or remove'
$staged = $global:RegistryFixtureItems[1]
if ($global:RegistryFixtureRegisters -ne 1 -or $global:RegistryFixtureEnables -or $global:RegistryFixtureRemovals -or
    $staged.Enabled -ne $false -or (Test-Path -LiteralPath $receiptDirectory)) {
  throw 'Initial export failure did not leave only a disabled task without a receipt'
}
$global:RegistryFixtureExportFailure = $false
$global:RegistryFixtureItems = @($otherFolder)
$global:RegistryFixtureRegisters = 0

$installOutput = & $installer @options -Apply
if ($global:RegistryFixtureRegisters -ne 1 -or $global:RegistryFixtureEnables -ne 1 -or $global:RegistryFixtureItems.Count -ne 2) {
  throw 'Expected a single root-folder registration and activation'
}
if ("$installOutput" -notlike "*-TaskName '$taskName'* -NodePath *") { throw 'Undo lost the registration arguments' }
if ("$installOutput" -notmatch '-ExpectedDefinitionSha256 ([0-9A-F]{64})') { throw 'Undo lost the definition fingerprint' }
$receipt = $Matches[1]
$task = $global:RegistryFixtureItems[1]
$receiptFile = Get-ChildItem -LiteralPath $receiptDirectory
$commands = [regex]::Matches([System.IO.File]::ReadAllText($receiptFile.FullName), '-ExpectedDefinitionSha256 ([0-9A-F]{64})')
$stagedReceipt = $commands[0].Groups[1].Value
if ($receipt -ne $commands[1].Groups[1].Value -or $receipt -eq $stagedReceipt) { throw 'Undo receipts did not distinguish activation states' }
$task.Enabled = $false
Assert-Refused { & $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $receipt } 'definition changed'
& $installer @options -Uninstall -ExpectedDefinitionSha256 $stagedReceipt | Out-Null
$task.Enabled = $true

$originalArgs = $task.Actions[0].Arguments
$task.Actions[0].Arguments = "$originalArgs --dry-run"
Assert-Refused { & $installer @options -Apply -Uninstall } 'does not match'
$task.Actions[0].Arguments = $originalArgs
Assert-Refused { & $installer @options -Apply -Uninstall } 'Use the original undo command'
foreach ($field in 'Trigger', 'Principal', 'Settings') {
  $original = $task.$field
  $task.$field = "edited $field"
  Assert-Refused { & $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $receipt } 'definition changed'
  if ($global:RegistryFixtureRemovals) { throw "Undo removed a task with a changed $field" }
  $task.$field = $original
}
$global:RegistryFixtureExportFailure = $true
Assert-Refused { & $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $receipt } 'Synthetic Scheduler export failure'
$global:RegistryFixtureExportFailure = $false
& $installer @options -Uninstall -ExpectedDefinitionSha256 $receipt | Out-Null
if ($global:RegistryFixtureRemovals) { throw 'Dry-run unregistered a task' }
& $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $receipt | Out-Null
if ($global:RegistryFixtureRemovals -ne 1 -or $global:RegistryFixtureItems.Count -ne 1 -or $global:RegistryFixtureItems[0].TaskPath -ne '\Other\') {
  throw 'Uninstall did not preserve the unrelated task'
}
