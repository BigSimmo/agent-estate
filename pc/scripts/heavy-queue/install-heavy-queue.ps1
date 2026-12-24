# Puts chosen heavy scheduled tasks behind the one-at-a-time queue. See README.md.
#   (no switch)  preview: says what would change and why any task is left alone. Changes nothing.
#   -Apply       backs up each task, then changes only its action and its time limit.
#   -Undo        puts back every changed task's own command and time limit.
# Tasks that run as administrator, as another account, or while signed out are never touched: the queue's files can be
# edited without administrator rights, so an administrator task must not run them.
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Undo,
  [string]$ListPath,
  [string]$InstallDir,
  [string]$NodeExe,
  [int]$MaxWaitMinutes = 120
)
$ErrorActionPreference = 'Stop'
# The scheduler commands live in a module, which does not always follow the line above.
$PSDefaultParameterValues = @{ '*-ScheduledTask*:ErrorAction' = 'Stop' }
if ($Apply -and $Undo) { throw 'Use -Apply or -Undo, not both.' }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ListPath) { $ListPath = Join-Path $here 'heavy-tasks.json' }
if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA 'heavy-queue' }
$jobsPath = Join-Path $InstallDir 'heavy-jobs.json'
$backupDir = Join-Path $InstallDir 'task-backups'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$wscript = 'wscript.exe'

function Read-Jobs {
  if (-not (Test-Path -LiteralPath $jobsPath)) { return @() }
  return @((Get-Content -LiteralPath $jobsPath -Raw -Encoding UTF8 | ConvertFrom-Json).jobs)
}
function Save-Jobs($jobs) {
  $tmp = "$jobsPath.tmp"
  [IO.File]::WriteAllText($tmp, (@{ jobs = @($jobs) } | ConvertTo-Json -Depth 5), $utf8)
  Move-Item -LiteralPath $tmp -Destination $jobsPath -Force
}
function Get-JobId([string]$name) { return ($name -replace '[^A-Za-z0-9]+', '-').Trim('-').ToLowerInvariant() }
function Test-Queued($action) { return ([string]$action.Execute -match 'wscript' -and [string]$action.Arguments -match 'run-hidden\.vbs') }

# Returns the reason a task is left alone, or an empty string.
function Get-SkipReason($task) {
  if ([string]$task.State -eq 'Disabled') { return 'switched off, left off' }
  if ([string]$task.State -eq 'Running') { return 'running now, try again later' }
  if ([string]$task.Principal.RunLevel -ne 'Limited') { return 'runs as administrator' }
  if ([string]$task.Principal.LogonType -ne 'Interactive') { return 'runs while signed out or as another account' }
  $actions = @($task.Actions)
  if ($actions.Count -ne 1 -or -not $actions[0].Execute) { return 'does not run exactly one program' }
  if (Test-Queued $actions[0]) { return 'already in the queue' }
  return ''
}

if ($Undo) {
  $left = @()
  foreach ($job in (Read-Jobs)) {
    $task = Get-ScheduledTask -TaskPath $job.taskPath -TaskName $job.name -ErrorAction SilentlyContinue
    if (-not $task) { "GONE     $($job.name): the task no longer exists, nothing to undo"; continue }
    if (-not (Test-Queued @($task.Actions)[0])) { "SKIPPED  $($job.name): changed since, so left as it is"; continue }
    try {
      # Only the action and time limit go back, so later changes to the schedule or other settings are kept.
      $a = @{ Execute = $job.exe }
      if ($job.arguments) { $a.Argument = $job.arguments }
      if ($job.cwd) { $a.WorkingDirectory = $job.cwd }
      $task.Settings.ExecutionTimeLimit = $job.limit
      Set-ScheduledTask -TaskPath $job.taskPath -TaskName $job.name -Action (New-ScheduledTaskAction @a) -Settings $task.Settings | Out-Null
      if (Test-Queued @((Get-ScheduledTask -TaskPath $job.taskPath -TaskName $job.name).Actions)[0]) { throw 'the change did not take' }
      "RESTORED $($job.name)"
    } catch { $left += $job; "FAILED   $($job.name): $($_.Exception.Message)" }
  }
  if (Test-Path -LiteralPath $jobsPath) { Save-Jobs $left }
  if ($left.Count) { exit 1 }
  exit 0
}

if (-not $NodeExe) { $NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) { throw 'node.exe was not found. Pass -NodeExe.' }
$wanted = @((Get-Content -LiteralPath $ListPath -Raw -Encoding UTF8 | ConvertFrom-Json).tasks)
$plan = @()
foreach ($name in $wanted) {
  $found = @(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)
  if ($found.Count -ne 1) { "SKIPPED  ${name}: $(if ($found.Count) { 'more than one task has this name' } else { 'not on this PC' })"; continue }
  $why = Get-SkipReason $found[0]
  if ($why) { "SKIPPED  ${name}: $why"; continue }
  "QUEUE    $name"
  $plan += $found[0]
}
if (-not $Apply) { "Preview only: $($plan.Count) task(s) would join the queue. Nothing was changed."; exit 0 }

New-Item -ItemType Directory -Force -Path $InstallDir, $backupDir | Out-Null
foreach ($f in 'heavy-queue.mjs', 'run-hidden.vbs') { Copy-Item -LiteralPath (Join-Path $here $f) -Destination (Join-Path $InstallDir $f) -Force }
$failed = 0
foreach ($task in $plan) {
  $old = @($task.Actions)[0]
  $id = Get-JobId $task.TaskName
  $jobs = @(Read-Jobs | Where-Object { $_.id -ne $id })
  $backup = Join-Path $backupDir ("{0}-{1}.xml" -f $id, (Get-Date -Format 'yyyyMMdd-HHmmss'))
  try {
    $xml = [string](Export-ScheduledTask -TaskPath $task.TaskPath -TaskName $task.TaskName)
    if (-not $xml.Trim()) { throw 'the backup came back empty' }
    [IO.File]::WriteAllText($backup, $xml, $utf8)
    # The job keeps its own time limit, counted from when it starts. The task's limit also has to cover the wait.
    $limit = [string]$task.Settings.ExecutionTimeLimit
    $limitMin = if ($limit -and $limit -ne 'PT0S') { [int][Math]::Ceiling([Xml.XmlConvert]::ToTimeSpan($limit).TotalMinutes) } else { 0 }
    $entry = [ordered]@{
      id = $id; name = $task.TaskName; taskPath = $task.TaskPath; exe = [string]$old.Execute; arguments = [string]$old.Arguments
      cwd = [string]$old.WorkingDirectory; limitMin = $limitMin; limit = $limit; backup = $backup
    }
    Save-Jobs ($jobs + [pscustomobject]$entry)
    $new = New-ScheduledTaskAction -Execute $wscript -Argument ('//B //Nologo "{0}" "{1}" "{2}"' -f (Join-Path $InstallDir 'run-hidden.vbs'), $NodeExe, $id)
    if ($limitMin -gt 0) { $task.Settings.ExecutionTimeLimit = [Xml.XmlConvert]::ToString([TimeSpan]::FromMinutes($limitMin + $MaxWaitMinutes + 10)) }
    Set-ScheduledTask -TaskPath $task.TaskPath -TaskName $task.TaskName -Action $new -Settings $task.Settings | Out-Null
    if (-not (Test-Queued @((Get-ScheduledTask -TaskPath $task.TaskPath -TaskName $task.TaskName).Actions)[0])) { throw 'the change did not take' }
    "DONE     $($task.TaskName)"
  } catch {
    $failed++
    "FAILED   $($task.TaskName): $($_.Exception.Message)"
  }
}
if ($failed) { exit 1 }
exit 0
