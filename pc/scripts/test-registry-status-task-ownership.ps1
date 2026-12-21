$ErrorActionPreference = 'Stop'
$installer = $env:REGISTRY_INSTALLER_FIXTURE
$taskName = 'Fixture registry'
$options = @{ RepoPath = $env:REGISTRY_REPO_FIXTURE; NodePath = $env:REGISTRY_NODE_FIXTURE; TaskName = $taskName }
$global:RegistryFixtureItems = @()
$global:RegistryFixtureRegisters = 0
$global:RegistryFixtureRemovals = 0

# These functions shadow every Scheduler command used by the installer.
function Get-ScheduledTask {
  [CmdletBinding()] param()
  $global:RegistryFixtureItems
}
function New-ScheduledTaskAction($Execute, $Argument, $WorkingDirectory) {
  [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory }
}
function New-ScheduledTaskTrigger { 'mock trigger' }
function New-ScheduledTaskSettingsSet { 'mock settings' }
function New-ScheduledTaskPrincipal { 'mock principal' }
function Register-ScheduledTask($TaskName, $TaskPath, $Description, $Action, $Trigger, $Settings, $Principal, [switch]$Force) {
  if ($Force -or $TaskPath -ne '\') { throw 'Unsafe registration parameters' }
  $global:RegistryFixtureRegisters++
  $global:RegistryFixtureItems += [pscustomobject]@{ TaskPath = $TaskPath; TaskName = $TaskName; Description = $Description; Actions = @($Action) }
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
if ($global:RegistryFixtureRegisters) { throw 'Dry-run registered a task' }
$installOutput = & $installer @options -Apply
if ($global:RegistryFixtureRegisters -ne 1 -or $global:RegistryFixtureItems.Count -ne 2) { throw 'Expected a single root-folder registration' }
if ("$installOutput" -notlike "*-TaskName '$taskName'* -NodePath *") { throw 'Undo lost the registration arguments' }

$task = $global:RegistryFixtureItems[1]
$originalArgs = $task.Actions[0].Arguments
$task.Actions[0].Arguments = "$originalArgs --dry-run"
Assert-Refused { & $installer @options -Apply -Uninstall } 'does not match'
$task.Actions[0].Arguments = $originalArgs
& $installer @options -Uninstall | Out-Null
if ($global:RegistryFixtureRemovals) { throw 'Dry-run unregistered a task' }
& $installer @options -Apply -Uninstall | Out-Null
if ($global:RegistryFixtureRemovals -ne 1 -or $global:RegistryFixtureItems.Count -ne 1 -or $global:RegistryFixtureItems[0].TaskPath -ne '\Other\') {
  throw 'Uninstall did not preserve the unrelated task'
}

