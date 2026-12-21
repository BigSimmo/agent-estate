<#
.SYNOPSIS
  F6: register the daily PC task or verify its definition before manual removal.
.DESCRIPTION
  Task Estate_Registry_Status_Daily runs registry-status-post.mjs --apply every day at 07:40 local time,
  as the current user, hidden, and ignores a second start while one is already running.
  The hub token is read at run time from the existing Credential Manager entry; it is never stored in the task.
  Safe by default: nothing changes unless you pass -Apply. Existing tasks are never replaced.
  Registration leaves the task disabled. Enable it manually after verifying its undo receipt.
  -Uninstall checks the saved fingerprint before manual removal in Task Scheduler.
.PARAMETER RepoPath
  agent-estate checkout. Default: two levels above this script.
.PARAMETER NodePath
  node.exe. Default: node on PATH.
.PARAMETER TaskName
  Default Estate_Registry_Status_Daily.
.PARAMETER Apply
  Register the task. Omit for a dry run.
.PARAMETER Uninstall
  Check the definition before manual removal. Use the original ExpectedDefinitionSha256 without -Apply.
.PARAMETER ExpectedDefinitionSha256
  SHA-256 fingerprint from the saved undo receipt. Use the fingerprint for the current enabled state.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoPath,
  [string]$NodePath,
  [ValidatePattern('\A[^\\/\[\]*?"<>|:\x00-\x1F]+\z')]
  [string]$TaskName = 'Estate_Registry_Status_Daily',
  [ValidatePattern('\A[0-9A-Fa-f]{64}\z')]
  [string]$ExpectedDefinitionSha256,
  [switch]$Apply,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
if ($Uninstall -and $Apply) {
  throw 'Removal is manual in Task Scheduler. Run the verification command from the undo receipt without -Apply.'
}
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

function Get-RegistryStatusTaskDefinition {
  # Export includes triggers, principals and settings, and excludes changing runtime state.
  $export = Export-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -ErrorAction Stop
  if ($export -isnot [string] -or [string]::IsNullOrWhiteSpace($export)) {
    throw 'Could not verify the scheduled task definition.'
  }
  $xml = [System.Xml.XmlDocument]::new()
  $xml.XmlResolver = $null
  $xml.LoadXml($export)
  $namespaces = [System.Xml.XmlNamespaceManager]::new($xml.NameTable)
  $namespaces.AddNamespace('ts', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
  $settings = $xml.SelectSingleNode('/ts:Task/ts:Settings', $namespaces)
  if (-not $settings) { throw 'The exported task definition has no Settings element.' }
  $enabledNodes = $settings.SelectNodes('ts:Enabled', $namespaces)
  if ($enabledNodes.Count -gt 1) { throw 'The exported task definition has ambiguous activation settings.' }
  $enabled = $true
  if ($enabledNodes.Count -eq 1) {
    $enabled = [System.Xml.XmlConvert]::ToBoolean($enabledNodes[0].InnerText.Trim())
    [void]$settings.RemoveChild($enabledNodes[0])
  }
  # Represent just the task-level Enabled setting separately to predict activation.
  # All other XML, including each trigger's own Enabled setting, stays in the fingerprint.
  [pscustomobject]@{ Xml = $xml.DocumentElement.OuterXml; Enabled = $enabled }
}

function Get-RegistryStatusTaskDefinitionSha256([string]$Xml, [bool]$Enabled) {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $digest = $sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes(($Xml + [char]10 + "Enabled=$Enabled")))
    return [System.BitConverter]::ToString($digest).Replace('-', '')
  } finally {
    $sha256.Dispose()
  }
}

function Save-RegistryStatusTaskUndo([string]$Directory, [string]$Receipt) {
  [void][System.IO.Directory]::CreateDirectory($Directory)
  $path = Join-Path $Directory ("registry-status-undo-{0}.txt" -f [guid]::NewGuid())
  $data = [System.Text.Encoding]::UTF8.GetBytes($Receipt)
  $file = [System.IO.File]::Open($path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
  try {
    $file.Write($data, 0, $data.Length)
    $file.Flush($true)
  } finally {
    $file.Dispose()
  }
  $savedReceipt = Get-Content -LiteralPath $path -Raw -Encoding utf8 -ErrorAction Stop
  if ($savedReceipt -cne $Receipt) { throw 'Undo receipt could not be verified.' }
  return $path
}

function Assert-RegistryStatusTaskOwnership($Task) {
  $actions = @($Task.Actions)
  if ($Task.Description -cne $taskDescription -or $actions.Count -ne 1 -or
      $actions[0].Execute -ne $NodePath -or $actions[0].Arguments -cne $actionArgs -or
      $actions[0].WorkingDirectory -ne $RepoPath) {
    throw "Scheduled task '$TaskName' does not match this installer's recorded action. Its definition was left intact."
  }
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
if ($Uninstall) {
  Assert-RegistryStatusTaskOwnership $existing
  if (-not $ExpectedDefinitionSha256) {
    throw 'Use the verification command with ExpectedDefinitionSha256 from the undo receipt.'
  }
  $definition = Get-RegistryStatusTaskDefinition
  if ((Get-RegistryStatusTaskDefinitionSha256 $definition.Xml $definition.Enabled) -ne $ExpectedDefinitionSha256) {
    throw "Scheduled task '$TaskName' definition changed after registration. Its definition was left intact."
  }
  # The scheduler cannot make a name-based mutation conditional on this fingerprint.
  Write-Output "'$taskPath$TaskName' matches the registration fingerprint as checked."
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
$settings = New-ScheduledTaskSettingsSet -Disable -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

if ($PSCmdlet.ShouldProcess("$taskPath$TaskName", "Register daily 07:40 hidden user task: $NodePath `"$script`" --apply --repo `"$RepoPath`"")) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { throw 'LOCALAPPDATA is required to save a verified undo receipt.' }
  $receiptDirectory = Join-Path $env:LOCALAPPDATA 'AgentEstate\RegistryStatusUndo'
  Register-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -Description $taskDescription -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
  try {
    Assert-RegistryStatusTaskOwnership (Find-RegistryStatusTask)
    $definition = Get-RegistryStatusTaskDefinition
    if ($definition.Enabled) { throw 'The registered task is not disabled.' }
    $stagedSha = Get-RegistryStatusTaskDefinitionSha256 $definition.Xml $false
    $enabledSha = Get-RegistryStatusTaskDefinitionSha256 $definition.Xml $true
    $verify = "pwsh -File $entryPoint -Uninstall -TaskName $taskNameArg -RepoPath $repoArg -NodePath $nodeArg -ExpectedDefinitionSha256"
    $receipt = @(
      'Run the matching verification command before opening the task in Task Scheduler.'
      'While the task is still disabled (before activation or removal):'
      "$verify $stagedSha"
      'While the task is enabled (before removal):'
      "$verify $enabledSha"
      "After a match, inspect '$taskPath$TaskName' in Task Scheduler Library and enable or remove it manually."
      'If verification fails or the task has changed since verification, stop and investigate.'
    ) -join [System.Environment]::NewLine
    $receiptPath = Save-RegistryStatusTaskUndo $receiptDirectory $receipt
    $current = Get-RegistryStatusTaskDefinition
    if ((Get-RegistryStatusTaskDefinitionSha256 $current.Xml $current.Enabled) -ne $stagedSha) {
      throw 'The staged task definition changed.'
    }
  } catch {
    throw "Could not verify the undo receipt for '$TaskName'. The installer did not enable or remove the registered task."
  }
  Write-Output "Verified undo receipt: $receiptPath"
  Write-Output "Registered '$taskPath$TaskName' disabled (daily 07:40, user-level, hidden, IgnoreNew)."
  Write-Output 'Use the disabled verification command in the receipt, then enable the task manually in Task Scheduler.'
} else {
  Write-Output "WhatIf: would register '$TaskName' daily at 07:40 running: $NodePath `"$script`" --apply --repo `"$RepoPath`""
  Write-Output 'Dry run only. Nothing was changed. Add -Apply to install.'
}
