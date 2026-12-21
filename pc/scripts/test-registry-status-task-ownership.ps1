$ErrorActionPreference = 'Stop'
$installer = $env:REGISTRY_INSTALLER_FIXTURE
$taskName = 'Fixture registry'
$options = @{ RepoPath = $env:REGISTRY_REPO_FIXTURE; NodePath = $env:REGISTRY_NODE_FIXTURE; TaskName = $taskName }
$global:RegistryFixtureItems = @()
$global:RegistryFixtureRegisters = 0
$global:RegistryFixtureExportFailure = $false
$global:RegistryFixtureReceiptMismatch = $false
$receiptDirectory = Join-Path $env:LOCALAPPDATA 'AgentEstate\RegistryStatusUndo'

function Get-Content {
  [CmdletBinding()] param($LiteralPath, [switch]$Raw, $Encoding)
  $savedContent = Microsoft.PowerShell.Management\Get-Content @PSBoundParameters
  if ($global:RegistryFixtureReceiptMismatch) { return "$savedContent (corrupt readback)" }
  $savedContent
}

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
  throw 'The installer must never enable a task'
}
function Unregister-ScheduledTask {
  throw 'The installer must never remove a task'
}
function Assert-Refused([scriptblock]$Action, [string]$Reason) {
  try { & $Action } catch { if ($_.Exception.Message -like "*$Reason*") { return }; throw }
  throw "Installer did not refuse: $Reason"
}

$otherFolder = [pscustomobject]@{ TaskPath = '\Other\'; TaskName = $taskName; Description = 'unrelated' }
$unrelated = [pscustomobject]@{ TaskPath = '\'; TaskName = $taskName; Description = 'unrelated'; Actions = @() }
$global:RegistryFixtureItems = @($otherFolder, $unrelated)
Assert-Refused { & $installer @options -Apply } 'already exists'
Assert-Refused { & $installer @options -Uninstall } 'does not match'
if ($global:RegistryFixtureRegisters) { throw 'Collision registered a task' }

$global:RegistryFixtureItems = @($otherFolder)
& $installer @options | Out-Null
if ($global:RegistryFixtureRegisters) { throw 'Dry-run registered a task' }

$global:RegistryFixtureExportFailure = $true
Assert-Refused { & $installer @options -Apply } 'did not enable or remove'
$staged = $global:RegistryFixtureItems[1]
if ($global:RegistryFixtureRegisters -ne 1 -or
    $staged.Enabled -ne $false -or (Test-Path -LiteralPath $receiptDirectory)) {
  throw 'Initial export failure did not leave only a disabled task without a receipt'
}
$global:RegistryFixtureExportFailure = $false
$global:RegistryFixtureItems = @($otherFolder)
$global:RegistryFixtureRegisters = 0

$blockedParent = Join-Path $env:LOCALAPPDATA 'AgentEstate'
New-Item -ItemType File -Path $blockedParent | Out-Null
try {
  Assert-Refused { & $installer @options -Apply } 'did not enable or remove'
  if ($global:RegistryFixtureRegisters -ne 1 -or
      $global:RegistryFixtureItems[1].Enabled -ne $false -or (Test-Path -LiteralPath $receiptDirectory)) {
    throw 'Receipt write failure did not leave a disabled task without a receipt'
  }
} finally {
  Remove-Item -LiteralPath $blockedParent
}
$global:RegistryFixtureItems = @($otherFolder)
$global:RegistryFixtureRegisters = 0

$global:RegistryFixtureReceiptMismatch = $true
Assert-Refused { & $installer @options -Apply } 'did not enable or remove'
$global:RegistryFixtureReceiptMismatch = $false
$unverifiedReceipts = @(Get-ChildItem -LiteralPath $receiptDirectory)
if ($global:RegistryFixtureRegisters -ne 1 -or
    $global:RegistryFixtureItems[1].Enabled -ne $false -or $unverifiedReceipts.Count -ne 1) {
  throw 'Receipt readback mismatch did not leave a disabled task and a saved receipt'
}
Remove-Item -LiteralPath $unverifiedReceipts[0].FullName
$global:RegistryFixtureItems = @($otherFolder)
$global:RegistryFixtureRegisters = 0

$installOutput = & $installer @options -Apply
$task = $global:RegistryFixtureItems[1]
if ($global:RegistryFixtureRegisters -ne 1 -or $global:RegistryFixtureItems.Count -ne 2 -or $task.Enabled -ne $false) {
  throw 'Expected a single disabled root-folder registration'
}
$receiptFile = Get-ChildItem -LiteralPath $receiptDirectory
if ("$installOutput" -notlike '*Verified undo receipt:*') { throw 'Installer did not confirm the verified receipt' }
$receiptText = [System.IO.File]::ReadAllText($receiptFile.FullName)
$commands = [regex]::Matches($receiptText, '-ExpectedDefinitionSha256 ([0-9A-F]{64})')
if ($commands.Count -ne 2 -or $receiptText -match '(?m) -Apply\b' -or
    $receiptText -notlike "*-TaskName '$taskName'* -RepoPath * -NodePath *") {
  throw 'Receipt lost the verification commands or included an automatic removal command'
}
$stagedReceipt = $commands[0].Groups[1].Value
$receipt = $commands[1].Groups[1].Value
if ($receipt -eq $stagedReceipt) { throw 'Undo receipts did not distinguish activation states' }
Assert-Refused { & $installer @options -Uninstall -ExpectedDefinitionSha256 $receipt } 'definition changed'
Assert-Refused { & $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $stagedReceipt } 'Removal is manual'
& $installer @options -Uninstall -ExpectedDefinitionSha256 $stagedReceipt | Out-Null
# Mimic the operator enabling the task in Task Scheduler.
$task.Enabled = $true

$originalArgs = $task.Actions[0].Arguments
$task.Actions[0].Arguments = "$originalArgs --dry-run"
Assert-Refused { & $installer @options -Uninstall } 'does not match'
$task.Actions[0].Arguments = $originalArgs
Assert-Refused { & $installer @options -Uninstall } 'Use the verification command'
foreach ($field in 'Trigger', 'Principal', 'Settings') {
  $original = $task.$field
  $task.$field = "edited $field"
  Assert-Refused { & $installer @options -Uninstall -ExpectedDefinitionSha256 $receipt } 'definition changed'
  $task.$field = $original
}
$global:RegistryFixtureExportFailure = $true
Assert-Refused { & $installer @options -Uninstall -ExpectedDefinitionSha256 $receipt } 'Synthetic Scheduler export failure'
$global:RegistryFixtureExportFailure = $false
$verification = & $installer @options -Uninstall -ExpectedDefinitionSha256 $receipt
Assert-Refused { & $installer @options -Apply -Uninstall -ExpectedDefinitionSha256 $receipt } 'Removal is manual'
if ($verification -notlike '*matches the registration fingerprint*' -or
    $global:RegistryFixtureItems.Count -ne 2 -or $global:RegistryFixtureItems[0] -ne $otherFolder -or
    $global:RegistryFixtureItems[1] -ne $task -or $task.Enabled -ne $true) {
  throw 'Verification did not preserve both tasks and the enabled state'
}
