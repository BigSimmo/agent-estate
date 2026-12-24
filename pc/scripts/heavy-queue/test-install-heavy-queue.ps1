# Tests install-heavy-queue.ps1 against a made-up Task Scheduler. Touches no real task.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('heavy queue ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$global:Sched = @{}
$bad = 0
function Check($what, $ok) { if ($ok) { "ok   $what" } else { $script:bad++; "FAIL $what" } }
function Add-Fake($name, $exe = 'powershell.exe', $arg = '-File "C:\made up\a.ps1" -Key x', $state = 'Ready', $level = 'Limited', $logon = 'Interactive', $limit = 'PT1H', $count = 1) {
  $actions = @(1..$count | ForEach-Object { [pscustomobject]@{ Execute = $exe; Arguments = $arg; WorkingDirectory = 'C:\made up' } })
  $global:Sched[$name] = [pscustomobject]@{ TaskName = $name; TaskPath = '\'; State = $state; Actions = $actions
    Principal = [pscustomobject]@{ RunLevel = $level; LogonType = $logon }; Settings = [pscustomobject]@{ ExecutionTimeLimit = $limit } }
}
function global:Copy-Fake($t) { $t | ConvertTo-Json -Depth 6 | ConvertFrom-Json }
function global:Get-ScheduledTask { [CmdletBinding()] param($TaskName, $TaskPath) if ($global:Sched.ContainsKey($TaskName)) { Copy-Fake $global:Sched[$TaskName] } }
function global:Export-ScheduledTask { [CmdletBinding()] param($TaskName, $TaskPath) if ($TaskName -ne 'Empty backup') { $global:Sched[$TaskName] | ConvertTo-Json -Depth 6 } }
function global:New-ScheduledTaskAction { [CmdletBinding()] param($Execute, $Argument, $WorkingDirectory) [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory } }
function global:Set-ScheduledTask { [CmdletBinding()] param($TaskName, $TaskPath, $Action, $Settings)
  if ($TaskName -eq 'Refuses' -or $global:RefuseAll) { throw 'made-up refusal' }
  $global:Sched[$TaskName].Actions = @($Action); $global:Sched[$TaskName].Settings = $Settings }

Add-Fake 'Good one'
Add-Fake 'No limit' -limit 'PT0S'
Add-Fake 'Admin' -level 'Highest'
Add-Fake 'Signed out' -logon 'S4U'
Add-Fake 'Off' -state 'Disabled'
Add-Fake 'Busy' -state 'Running'
Add-Fake 'Two actions' -count 2
Add-Fake 'Refuses'
Add-Fake 'Empty backup'
$before = $global:Sched | ConvertTo-Json -Depth 8
$list = Join-Path $root 'list.json'
@{ tasks = @('Good one', 'No limit', 'Admin', 'Signed out', 'Off', 'Busy', 'Two actions', 'Refuses', 'Empty backup', 'Missing') } | ConvertTo-Json | Set-Content -LiteralPath $list -Encoding UTF8
$dir = Join-Path $root 'install'
$node = Join-Path $root 'node.exe'; Set-Content -LiteralPath $node -Value 'made up'
$run = @{ ListPath = $list; InstallDir = $dir; NodeExe = $node }
$tool = Join-Path $here 'install-heavy-queue.ps1'
try {
  $out = (& $tool @run) -join "`n"
  Check 'preview changes nothing' (($global:Sched | ConvertTo-Json -Depth 8) -eq $before -and -not (Test-Path -LiteralPath $dir))
  Check 'preview lists only the safe tasks' ($out -match '4 task\(s\)' -and $out -match 'Admin: runs as administrator' -and $out -match 'Off: switched off' -and $out -match 'Missing: not on this PC')

  $out = (& $tool @run -Apply) -join "`n"
  Check 'a refusal is reported as a failure' ($LASTEXITCODE -eq 1 -and $out -match 'FAILED   Refuses' -and $out -match 'FAILED   Empty backup')
  $good = $global:Sched['Good one']
  Check 'the task now runs the queue' ($good.Actions[0].Execute -eq 'wscript.exe' -and $good.Actions[0].Arguments -match 'run-hidden\.vbs" ".*node\.exe" "good-one"$')
  Check 'its time limit covers the wait (60 + 120 + 10 minutes)' ([Xml.XmlConvert]::ToTimeSpan($good.Settings.ExecutionTimeLimit).TotalMinutes -eq 190)
  Check 'no limit stays no limit' ($global:Sched['No limit'].Settings.ExecutionTimeLimit -eq 'PT0S')
  foreach ($n in 'Admin', 'Signed out', 'Off', 'Busy', 'Two actions', 'Refuses', 'Empty backup') { Check "$n is untouched" ($global:Sched[$n].Actions[0].Execute -eq 'powershell.exe') }
  $jobs = @((Get-Content -LiteralPath (Join-Path $dir 'heavy-jobs.json') -Raw | ConvertFrom-Json).jobs)
  $j = $jobs | Where-Object { $_.id -eq 'good-one' }
  Check 'the original command is kept exactly' ($j.exe -eq 'powershell.exe' -and $j.arguments -eq '-File "C:\made up\a.ps1" -Key x' -and $j.cwd -eq 'C:\made up' -and $j.limitMin -eq 60)

  $out = (& $tool @run -Apply) -join "`n"
  $j2 = @((Get-Content -LiteralPath (Join-Path $dir 'heavy-jobs.json') -Raw | ConvertFrom-Json).jobs) | Where-Object { $_.id -eq 'good-one' }
  Check 'a second run does not queue the queue' ($out -match 'Good one: already in the queue' -and $j2.exe -eq 'powershell.exe')

  $global:Sched['No limit'].Actions = @([pscustomobject]@{ Execute = 'new.exe'; Arguments = ''; WorkingDirectory = '' })
  $global:Sched['Good one'].State = 'Disabled'
  $global:Sched['Good one'].Settings | Add-Member -NotePropertyName Later -NotePropertyValue 'kept'
  $global:RefuseAll = $true
  $out = (& $tool -Undo -InstallDir $dir) -join "`n"
  $still = @((Get-Content -LiteralPath (Join-Path $dir 'heavy-jobs.json') -Raw | ConvertFrom-Json).jobs)
  Check 'a failed undo says so and keeps the record' ($LASTEXITCODE -eq 1 -and $out -match 'FAILED   Good one' -and $still.id -contains 'good-one')
  $global:RefuseAll = $false
  $out = (& $tool -Undo -InstallDir $dir) -join "`n"
  Check 'undo puts the task back' ($LASTEXITCODE -eq 0 -and $global:Sched['Good one'].Actions[0].Arguments -eq '-File "C:\made up\a.ps1" -Key x' -and $global:Sched['Good one'].Settings.ExecutionTimeLimit -eq 'PT1H')
  Check 'undo keeps later changes to other settings' ($global:Sched['Good one'].Settings.Later -eq 'kept')
  Check 'undo keeps a task that was switched off, off' ($global:Sched['Good one'].State -eq 'Disabled')
  Check 'undo leaves a task someone changed since' ($global:Sched['No limit'].Actions[0].Execute -eq 'new.exe')
} finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
if ($bad) { "$bad failed"; exit 1 }
'all passed'
exit 0
