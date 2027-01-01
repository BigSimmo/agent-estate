# Checks alert-triage.ps1 with made-up alerts in a temporary folder. Sends nothing. Run with Windows PowerShell 5.1.
param([string]$Script = (Join-Path $PSScriptRoot 'alert-triage.ps1'))
$ErrorActionPreference = 'Stop'; . $Script
$root = Join-Path $env:TEMP ('triage-test-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory $root | Out-Null
$watch = "[PC] Paperclip cloud watch - Cloud Paperclip needs attention`n"; $bad = 0
function Check([string]$name, $got, $want) { if ("$got" -ne "$want") { $script:bad++; Write-Output "FAIL $name : got $got, want $want" } }
$cases = @(
  @('ESTOP', 'ESTOP: made-up', 'phone'), @('RED', ($watch + "- emergency stop is active`n- 3 task(s) went blocked"), 'phone'),
  @('RED', 'RED: Nightly backup failed. Where: PC. Since: 03:00. What to do: look.', 'phone'),
  @('RED', 'RED: guard.mjs changed with no claim (guard part differs)', 'phone'),
  @('AMBER', 'Approval needed: TASK-1', 'phone'), @('RED', 'WA Health urgent: made-up roster gap', 'phone'),
  @('AMBER', 'Something nobody has seen before', 'phone'), @('RED', '{"alarm":"raised"}', 'phone'),
  @('RED', ($watch + '- cloud Paperclip unreachable over Tailscale'), 'hold'),
  @('RED', ($watch + "- reboot required for updates`n- 1 agent run(s) failed in the last hour"), 'list'),
  @('RED', ($watch + "- reboot required for updates`n- emergency stop is active"), 'phone'),
  @('RED', ($watch + '- reboot required for updates: backup failed'), 'phone'),
  @('RED', ($watch + '- 2 agent run(s) failed in the last hour. Latest: ESTOP text'), 'list'),
  @('RED', '{"alarm":"raised","items":["disk-space-low: C","pc-ram-amber: x"]}', 'list'),
  @('RED', '{"alarm":"raised","items":["disk-space-low: C","no R2 backup run since boot"]}', 'phone'),
  @('RED', '{"alarm":"raised","items":["cloud-jobs-failed: Cloud is up but reports job or health-check problems"]}', 'list'),
  @('RED', '{"alarm":"raised","items":["cloud-jobs-failed: nightly backup failed"]}', 'phone'),
  @('RED', '{"alarm":"raised","items":["cloud-jobs-failed: made-up new wording"]}', 'phone'),
  @('AMBER', 'AMBER: SQLite store >1 GB (x=2GB). Where: y. Since: z. What to do: w.', 'list'))
foreach ($c in $cases) { Check $c[1] (Get-AlertDecision $c[1] $c[0] $root).route $c[2] }
$b = 'RED: Nightly backup failed. Where: PC. Since: {0}. What to do: look.'; $now = [datetime]::UtcNow
Save-TriageSent (Get-AlertDecision ($b -f '03:00') 'RED' $root $now) $root $now
Check 'same backup alert again' (Get-AlertDecision ($b -f '05:00') 'RED' $root $now.AddHours(2)).route 'dup'
Check 'same backup alert next day' (Get-AlertDecision ($b -f '03:00') 'RED' $root $now.AddHours(25)).route 'phone'
foreach ($m in @('ESTOP: made-up', 'Approval needed: TASK-1')) { $s = ($m -split ':')[0] -replace 'Approval needed', 'AMBER'; Save-TriageSent (Get-AlertDecision $m $s $root) $root; Check "$m is never a repeat" (Get-AlertDecision $m $s $root).route 'phone' }
$new = Join-Path $root 'new'; New-Item -ItemType Directory $new | Out-Null
function Drop([string]$id, [string]$body) { [IO.File]::WriteAllText((Join-Path $new "20270102-010000-RED-$id.txt"), $body) }
foreach ($n in 'one', 'two', 'three') { Drop $n "RED: $n.mjs changed with no claim (guard part differs). Left in place." }
Drop 'bk' 'RED: Weekly backup failed. Where: PC. Since: 03:00. What to do: look.'
Invoke-TriageFolder $root (Join-Path $root 'q.jsonl') '' '' | Out-Null
$sent = @(Get-ChildItem $new -Filter '*.txt' | ForEach-Object { [IO.File]::ReadAllText($_.FullName) })
Check 'three safety files and a backup: messages' $sent.Count 2
Check 'the joined message names every file' (@($sent | Where-Object { $_ -match '3 safety files' -and $_ -match 'one\.mjs' -and $_ -match 'two\.mjs' -and $_ -match 'three\.mjs' }).Count) 1
Check 'the backup alert is untouched' (@($sent | Where-Object { $_ -match 'Weekly backup failed' }).Count) 1
Get-ChildItem $new | Remove-Item; Drop 'four' 'RED: four.mjs changed with no claim (guard part differs).'
Invoke-TriageFolder $root (Join-Path $root 'q.jsonl') '' '' | Out-Null
Check 'one safety file is sent as before' (@(Get-ChildItem $new -Filter '*.txt' | Where-Object { [IO.File]::ReadAllText($_.FullName) -match 'A safety file on your PC changed without being logged: four\.mjs' }).Count) 1
Write-Output $(if ($bad) { "$bad failed" } else { "all $($cases.Count + 8) passed" }); exit $bad
