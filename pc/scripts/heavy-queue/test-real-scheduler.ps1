# Build machine only (called from heavy-queue.test.mjs). Uses the real Task Scheduler with one made-up, never-started task.
if (-not $env:GITHUB_ACTIONS) { 'Runs only on a throwaway build machine.'; exit 2 }
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$name = 'Made up heavy ' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$root = Join-Path $env:TEMP $name
New-Item -ItemType Directory -Path $root | Out-Null
$list = Join-Path $root 'list.json'
@{ tasks = @($name) } | ConvertTo-Json | Set-Content -LiteralPath $list -Encoding UTF8
$tool = Join-Path $here 'install-heavy-queue.ps1'
$dir = Join-Path $root 'install'
try {
  $who = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -Command "exit 0"' -WorkingDirectory $root
  $when = New-ScheduledTaskTrigger -Once -At (Get-Date).AddYears(1)
  $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -StartWhenAvailable
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $when -Settings $set -Principal $who | Out-Null
  $before = Export-ScheduledTask -TaskName $name
  & $tool -Apply -ListPath $list -InstallDir $dir
  if ($LASTEXITCODE) { throw 'apply failed' }
  $mid = Get-ScheduledTask -TaskName $name
  if ($mid.Actions[0].Execute -ne 'wscript.exe') { throw 'the task did not join the queue' }
  if ([Xml.XmlConvert]::ToTimeSpan($mid.Settings.ExecutionTimeLimit).TotalMinutes -ne 190) { throw "wrong time limit $($mid.Settings.ExecutionTimeLimit)" }
  if (-not $mid.Settings.StartWhenAvailable -or @($mid.Triggers).Count -ne 1) { throw 'the schedule or settings were lost' }
  & $tool -Undo -InstallDir $dir
  if ($LASTEXITCODE) { throw 'undo failed' }
  $after = Export-ScheduledTask -TaskName $name
  if ($after -ne $before) { throw "undo is not exact:`n$before`n---`n$after" }
  'real scheduler round trip passed'
} finally {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
