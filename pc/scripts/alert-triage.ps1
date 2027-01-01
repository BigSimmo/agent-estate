# alert-triage.ps1 - decides whether an alert needs Josh's phone or only the daily list. PowerShell 5.1, ASCII only.
# Loaded by notify-josh.ps1 (alerts that come through it) and minute-ticker.ps1 (alert files other jobs drop in alerts\new).
#   phone : sent now, in plain words, once. The same alert is not sent again inside its window.
#   hold  : an outage that often fixes itself; sent only if it is still there at the next check.
#   list  : goes in the morning summary.    dup : already told.    drop : a report that duplicates the morning brief.
# Anything it does not recognise goes to the phone, and callers send the alert unchanged if this file fails.
# The emergency stop is never listed, held, reworded or counted as a repeat.

function Test-TriageSafety([string]$m, [string]$sev) {
  $private = '(?:patient|privacy|phi|umrn|secrets?|passwords?|passwd|credentials?|tokens?|(?:api|private|access|signing)[\s_-]*keys?|keys?)'
  $leaked = '(?:leak\w*|expos\w*|breach\w*|compromis\w*|stolen|made public|publicly|posted|sent (?:to|out)|unmasked|unfiltered)'
  if ($m -match "(?is)\b$private\b.{0,80}\b$leaked" -or $m -match "(?is)\b$leaked.{0,80}\b$private\b") { return $true }
  if ($m -match '(?i)\b(?:unauthori[sz]ed|intrusion|break-?in|suspicious (?:sign|log)[\s-]?in|security (?:alert|incident|breach|warning|problem|issue)|malware)\b') { return $true }
  if ($sev -eq 'INFO') { return $false }
  $broken = '(?:fail\w*|miss(?:ed|ing)|stopped|errors?|incomplete|overdue|corrupt\w*|did ?n.t|not (?:run|running|finish\w*|complet\w*|working)|down|off|disabled|bypass\w*|tripped|trip|stale|late|smaller)'
  $guarded = '(?:back-?ups?|restores?|exports?|snapshots?|guards?|hard-?stops?|patient.filter\S*|(?:privacy|phi|secret|safety) (?:filter|check|lock|gate))'
  return ($m -match "(?is)\b$guarded.{0,80}\b$broken\b" -or $m -match "(?is)\b$broken\b.{0,80}\b$guarded")
}

function Test-TriageStop([string]$m, [string]$sev) { return ($sev -eq 'ESTOP' -or $m -match '(?i)\b(?:emergency[\s-]+stop|e-?stop)\b') }

# The same alert about the same thing gives the same key. Times and counts are dropped unless they are the news.
function Get-TriageKey([string]$m, [switch]$KeepNumbers) {
  $k = $m -replace '(?i)\b(?:Since|Was bad since):\s*[^.|\r\n]*', ''
  if (-not $KeepNumbers) { $k = $k -replace '\b\d+(?:[.,:]\d+)*\s*(?:GB|MB|h|d|min|%)?(?=\W|$)', '#' }
  $k = ($k -replace '\s+', ' ').Trim().ToLowerInvariant()
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($k))) -replace '-', '').Substring(0, 24) } finally { $sha.Dispose() }
}

function New-TriageText([string]$Sev, [string]$Head, [string]$Means, [string]$Do) {
  $light = if ($Sev -eq 'RED') { [char]::ConvertFromUtf32(0x1F534) } elseif ($Sev -eq 'INFO') { [char]::ConvertFromUtf32(0x1F7E2) } else { [char]::ConvertFromUtf32(0x1F7E1) }
  $out = @("$light $Head")
  if ($Means) { $out += '', ("{0} What it means: {1}" -f [char]::ConvertFromUtf32(0x1F4A1), $Means) }
  if ($Do) { $out += '', ("{0} You need to: {1}" -f [char]::ConvertFromUtf32(0x1F449), $Do) }
  return ($out -join "`n")
}

function New-TriageRule([string]$Route, [string]$Label, [string]$Key, [double]$Hours = 24, [string]$Text, [string]$Open, [string]$Hold) {
  return [pscustomobject]@{ route = $Route; label = $Label; key = $Key; hours = $Hours; text = $Text; open = $Open; hold = $Hold }
}

# One line of a combined report (the PC watchdog, or the Paperclip watch).
function Get-TriageLineRule([string]$line, [string]$source) {
  $l = $line.Trim()
  if ($source -eq 'paperclip' -and $l -match '^(\d+) agent run') {
    if ([int]$Matches[1] -lt 10) { return New-TriageRule 'list' 'Some Paperclip agent jobs failed' }
    return New-TriageRule 'phone' 'Many Paperclip jobs are failing. Agents may not be getting work done.' 'paperclip-many-failed' 24 '' 'paperclip'
  }
  if (Test-TriageStop $l '') { return New-TriageRule 'phone' $l '' 0 }
  if ($source -eq 'paperclip') {
    if ($l -match '^\d+ (?:assigned |unassigned (?:todo )?|backlog )?task') { return New-TriageRule 'list' 'Paperclip has blocked, waiting or overdue tasks' }
    if ($l -match '^reboot required for updates\W*$') { return New-TriageRule 'list' 'The Paperclip server needs a restart to finish its updates' }
    if ($l -match '^functional board check') { return New-TriageRule 'list' "The Paperclip watch couldn't read the task board" }
    if ($l -match '(?i)unreachable|not active|health HTTP|status is stale') { return New-TriageRule 'phone' "Paperclip isn't answering. Agents can't pick up work until it's back." 'paperclip-down' 6 '' 'paperclip' 'paperclip' }
  }
  if ($source -eq 'pc' -and $l -match '^cloud-jobs-failed: Cloud is up but (?:reports job or health-check problems|its status snapshot is not reaching the PC)\W*$') { return New-TriageRule 'list' 'Hermes Cloud had a background job problem' }
  $plain = if ($l -cmatch '^([a-z0-9]+(?:-[a-z0-9]+)+):\s*(.+)$') { $w = $Matches[1] -replace '-', ' '; "$($w.Substring(0, 1).ToUpperInvariant() + $w.Substring(1)): $($Matches[2])" } else { $l.Substring(0, 1).ToUpperInvariant() + $l.Substring(1) }
  if (Test-TriageSafety $l 'RED') { return New-TriageRule 'phone' $plain (Get-TriageKey $l) 24 }
  if ($source -eq 'pc') {
    if ($l -match '^cloud-not-reaching-pc') { return New-TriageRule 'phone' "Hermes Cloud can't be reached from your PC." 'hermes-cloud-down' 6 }
    if ($l -match '^cloud-health-degraded') { return New-TriageRule 'phone' "Part of Hermes Cloud isn't answering." 'hermes-cloud-part' 24 }
    if ($l -match '^cloud-memory-advisory') { return New-TriageRule 'list' 'Hermes Cloud was short of memory' }
    if ($l -match '^ollama-loopback-down') { return New-TriageRule 'list' "The PC's local AI model stopped" }
    if ($l -match '^connector-signin-needed:?\s*(.*)$') { return New-TriageRule 'list' ('A connector needs signing in again' + $(if ($Matches[1] -match 're-sign-in:\s*([\w, -]+?)\s*(?:\(|$)') { ': ' + $Matches[1] })) }
    if ($l -match '^disk-space-low') { return New-TriageRule 'list' 'PC disk space is getting low' }
    if ($l -match '^(?:pc-ram|antigravity-bloat)') { return New-TriageRule 'list' 'The PC was short of memory for a while' }
    if ($l -match '^task-.*heartbeat') { return New-TriageRule 'list' 'A PC background check missed its turn' }
  }
  return New-TriageRule 'phone' $plain (Get-TriageKey $l) 24
}

function Get-TriageRule([string]$m, [string]$sev) {
  $first = ($m -split '\r?\n')[0].Trim()
  $head = ($first -replace '^(?i)(?:\s*\[[^\]]+\]\s*)*(?:(?:ESTOP|RED|CRITICAL|AMBER|INFO|OK|Recovered)\b\s*[:\-]?\s*)?', '')
  $head = (($head -split '(?i)\s*\bWhere:')[0]).Trim().TrimEnd('.')
  if ($head -match '^Good morning Josh\b') { return New-TriageRule 'drop' 'PC morning brief' }
  if ($head -match '^Task (?:assigned|stale)\b') { return New-TriageRule 'list' $Matches[0] }
  if ($m -match '(?i)(\S+) changed with no claim') {
    $f = $Matches[1] -replace '^.*\]', ''
    return New-TriageRule 'phone' "Safety file changed: $f" (Get-TriageKey $m -KeepNumbers) 24 (New-TriageText $sev "A safety file on your PC changed without being logged: $f" "this is often an agent's approved update, but nobody has confirmed it. The change was left in place." "if you don't recognise it, tell Claude: ""check the change to $f"".")
  }
  if ($m -match '(?i)\bbilling alert \(([^)]*)\)') {
    # Companies send the same warning in several emails. Each kind is told once, then again only if it is still coming later.
    $again = if ($Matches[1] -match 'declin|fail|suspend') { 72 } else { 336 }
    return New-TriageRule 'phone' $head (Get-TriageKey $head -KeepNumbers) $again (New-TriageText $sev $head 'this came from an email in your personal mailbox.' 'check the payment or budget with that company.')
  }
  if ($m -match '(?i)New open port (\d+)') {
    return New-TriageRule 'phone' $head (Get-TriageKey $head -KeepNumbers) 168 (New-TriageText $sev "Something new on your PC is listening for connections (port $($Matches[1]))" 'usually a program you or an agent just installed, but it is worth confirming.' "tell Claude: ""check port $($Matches[1])"".")
  }
  if ($m -match '(?i)Hermes(?:.s email, patient filter| has gone back to its old version)') {
    return New-TriageRule 'phone' 'Hermes safety fixes are not all in place' 'hermes-fixes-missing' 24 (New-TriageText 'RED' "Hermes on your PC is running without some of its safety fixes" 'its patient filter, email and stop fixes are not all in place, probably after an update.' 'tell Claude: "put the Hermes fixes back".')
  }
  if ($m -match '(?i)backup is much smaller') {
    return New-TriageRule 'phone' 'A backup looks too small or out of date' 'backup-small' 24 (New-TriageText $sev 'A backup looks too small or out of date' 'the newest copy may be incomplete. Older copies are kept.' 'tell Claude: "check the small backup".')
  }
  if ($m -match '(?i)^\W*(?:PC\W+)?OpenClaw health\b.*\b(?:failed|down)\b') {
    return New-TriageRule 'phone' "OpenClaw isn't answering" 'openclaw-down' 6 (New-TriageText $sev "OpenClaw isn't answering" 'it has failed two checks in a row, so jobs given to it may not finish.' 'do nothing yet. You will be told when it is back.') 'openclaw' 'openclaw'
  }
  if ($m -match '(?i)\b(?:Cloud scheduler error|Local cron silent failure) \(\d+\):\s*([^\r\n]+?)\s*(?:\bWhere:|\r?\n|$)' -and (Test-TriageSafety $m $sev)) {
    $jobs = $Matches[1].TrimEnd('.')
    return New-TriageRule 'phone' "A backup or safety job failed: $jobs" (Get-TriageKey $jobs) 24 (New-TriageText $sev "A backup or safety job failed: $jobs" 'its last run did not finish properly. Earlier copies are not affected.' 'tell Claude: "check the failed backup or safety job".')
  }
  # Two requests can read almost the same, so these are never treated as repeats.
  if ($m -match '(?i)\bapprov\w*|\b(?:w\.?a\.?[\s._-]*health|healthwa|clinical|roster|on[\s-]call)\b' -and $sev -ne 'INFO') { return New-TriageRule 'phone' $head '' 0 }
  if (Test-TriageSafety $m $sev) { return New-TriageRule 'phone' $head (Get-TriageKey $m -KeepNumbers) 24 }
  if ($m -match '(?i)Document alignment is red') { return New-TriageRule 'list' 'Agent documents or skills are out of step' }
  if ($m -match '(?i)SQLite store >') { return New-TriageRule 'list' 'A PC history file has grown large' }
  if ($m -match '(?i)Cloud canary got no answer') { return New-TriageRule 'list' 'Hermes Cloud was slow to answer a test' }
  if ($m -match '(?i)AI rules check found') { return New-TriageRule 'list' "The agents' rules check found a mismatch" }
  if ($m -match '(?i)MCP auth attention needed') { return New-TriageRule 'list' 'A connector may need signing in again' }
  if ($m -match "(?i)Dot's latest offer .*expired") { return New-TriageRule 'list' "Dot didn't pick up a job in time" }
  if ($sev -eq 'AMBER' -and $m -match '(?i)\b(?:Cloud scheduler error|Local cron silent failure|Single-use OAuth|expires in \d+ days?|CLI auth check|Supermemory liveness|WSL2 hung|Colab VM active)\b') { return New-TriageRule 'list' $head }
  if ($sev -eq 'INFO') {
    if ($m -match '(?i)OpenClaw health\b.*recovered') { return New-TriageRule 'back' 'OpenClaw is answering again' '' 0 '' 'openclaw' }
    if ($m -match '(?i)Cloud Paperclip recovered') { return New-TriageRule 'back' 'Paperclip is working again' '' 0 '' 'paperclip' }
    if ($m -match '(?i)Agent health update') { return New-TriageRule 'list' 'PC health checks ran a repair' }
    return New-TriageRule 'list' $head
  }
  return New-TriageRule 'phone' $head (Get-TriageKey $m -KeepNumbers) 24
}

function Read-TriageState([string]$Path) {
  $s = @{ seen = @{}; open = @{} }
  if (Test-Path -LiteralPath $Path -PathType Leaf) {
    try {
      $j = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
      foreach ($part in 'seen', 'open') { if ($j.$part) { foreach ($p in $j.$part.PSObject.Properties) { $s[$part][$p.Name] = [long]$p.Value } } }
    } catch { }   # an unreadable memory only means an alert may be sent again
  }
  return $s
}

function Use-TriageLock([scriptblock]$Do) {
  $mx = New-Object System.Threading.Mutex($false, 'Global\HermesAlertTriage'); $got = $false
  try {
    try { $got = $mx.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $got = $true }
    if (-not $got) { throw 'alert memory is busy' }
    & $Do
  } finally { if ($got) { $mx.ReleaseMutex() }; $mx.Dispose() }
}

# Call only after the alert has been handed over for sending, so a failed send is never counted as told.
function Save-TriageSent($Decision, [string]$Root, [datetime]$NowUtc = [datetime]::UtcNow) {
  Use-TriageLock {
    $path = Join-Path $Root 'triage-state.json'; $s = Read-TriageState $path; $t = $NowUtc.Ticks
    foreach ($k in @($Decision.keys)) { if ($k) { $s.seen[$k] = $t } }
    foreach ($o in @($Decision.opens)) { if ($o) { $s.open[$o] = $t } }
    foreach ($c in @($Decision.closes)) { if ($c) { $s.open.Remove($c); foreach ($k in @($s.seen.Keys)) { if ($k -like "$c-*") { $s.seen.Remove($k) } } } }
    $old = $NowUtc.AddDays(-30).Ticks
    foreach ($k in @($s.seen.Keys)) { if ($s.seen[$k] -lt $old) { $s.seen.Remove($k) } }
    $tmp = "$path.$PID.tmp"
    [IO.File]::WriteAllText($tmp, ($s | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop
  }
}

# Adds to the same file the overnight alerts use; send-morning-queue.ps1 turns it into one message.
function Add-TriageList([string[]]$Labels, [string]$Message, [string]$Sev, [string]$QueuePath) {
  $mx = New-Object System.Threading.Mutex($false, 'Global\HermesMorningQueue'); $got = $false
  try {
    try { $got = $mx.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $got = $true }
    if (-not $got) { throw 'Morning queue is busy' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $QueuePath) -ErrorAction Stop | Out-Null
    foreach ($label in @($Labels | Where-Object { $_ } | Select-Object -Unique)) {
      $row = [ordered]@{ time = (Get-Date).ToString('s'); severity = $Sev; mode = 'any'; reason = 'list'; until = $null; label = $label; text = $Message } | ConvertTo-Json -Compress
      Add-Content -LiteralPath $QueuePath -Value $row -Encoding UTF8 -ErrorAction Stop
    }
  } finally { if ($got) { $mx.ReleaseMutex() }; $mx.Dispose() }
}

# Returns route, text (null = send as it is), labels for the list, and the keys to save once sent. Changes nothing.
function Get-AlertDecision([string]$Message, [string]$Sev, [string]$Root, [datetime]$NowUtc = [datetime]::UtcNow, [switch]$AfterHold) {
  $m = ($Message -replace '^(?:\s*\[PC\]\s*)+', '').Trim()
  $d = [pscustomobject]@{ route = 'phone'; text = $null; list = @(); keys = @(); opens = @(); closes = @(); hold = $null; label = $null }
  if ($Sev -eq 'ESTOP') { return $d }
  $state = Read-TriageState (Join-Path $Root 'triage-state.json')
  $told = { param($r) $r.key -and $state.seen.ContainsKey($r.key) -and ($NowUtc.Ticks - $state.seen[$r.key]) -lt [TimeSpan]::FromHours($r.hours).Ticks }

  $source = $null; $lines = @()
  if ($m.StartsWith('{')) {
    $ev = $null; try { $ev = ConvertFrom-Json -InputObject $m -ErrorAction Stop } catch { }
    if ($ev.alarm -eq 'cleared' -or $ev.report -eq 'fixed') { $d.route = 'list'; $d.list = @('PC checks that had a problem are fine again'); return $d }
    $lines = @($ev.items | Where-Object { $_ -is [string] -and $_.Trim() }); $source = 'pc'
    if (-not $lines.Count) { return $d }
  } elseif ($m -match '^Hermes \S Windows watchdog \S Attention needed') {
    $source = 'pc'; $lines = @($m -split '\r?\n' | Select-Object -Skip 1 | Where-Object { $_ -match '^\W\s' } | ForEach-Object { $_ -replace '^\W\s*', '' })
    if (-not $lines.Count) { return $d }
  } elseif ($m -match '^Paperclip cloud watch - ' -and $m -notmatch '(?i)Cloud Paperclip recovered') {
    $source = 'paperclip'; $lines = @($m -split '\r?\n' | Select-Object -Skip 1 | Where-Object { $_ -match '^- ' } | ForEach-Object { $_.Substring(2) })
    if (-not $lines.Count) { return $d }
  }

  if ($source) {
    $rules = @($lines | ForEach-Object { Get-TriageLineRule $_ $source })
    if (@($lines | Where-Object { $_ -notmatch '^\d+ agent run' -and (Test-TriageStop $_ '') }).Count) { return $d }   # the stop: whole alert, unchanged, every time
    $phone = @($rules | Where-Object { $_.route -eq 'phone' })
    $d.list = @($rules | Where-Object { $_.route -eq 'list' } | ForEach-Object { $_.label } | Select-Object -Unique)
    if (-not $phone.Count) { $d.route = 'list'; return $d }
    $due = @($phone | Where-Object { -not (& $told $_) })
    if (-not $due.Count) { $d.route = $(if ($d.list.Count) { 'list' } else { 'dup' }); return $d }
    $heads = @($due | ForEach-Object { $_.label } | Select-Object -Unique)
    $d.keys = @($due | ForEach-Object { $_.key }); $d.opens = @($due | ForEach-Object { $_.open } | Where-Object { $_ } | Select-Object -Unique)
    $d.label = $heads[0]
    if (-not $AfterHold -and @($due | Where-Object { -not $_.hold }).Count -eq 0) { $d.route = 'hold'; $d.hold = $due[0].hold }
    $rest = if ($heads.Count -gt 1) { (@($heads | Select-Object -Skip 1 -First 4) -join ' ') } else { $null }
    $d.text = New-TriageText 'RED' $heads[0] $rest 'do nothing if it clears by itself. If it is still a problem later, ask Claude to look.'
    return $d
  }

  if (Test-TriageStop $m $Sev) { return $d }
  $r = Get-TriageRule $m $Sev
  $d.label = $r.label
  if ($r.route -in @('list', 'drop')) { $d.route = $r.route; $d.list = @($r.label); return $d }
  if ($r.route -eq 'back') {   # say it is back only if he was told it was down
    if (-not $state.open.ContainsKey($r.open)) { $d.route = 'list'; $d.list = @($r.label); return $d }
    $d.closes = @($r.open); $d.text = New-TriageText 'INFO' $r.label $null 'do nothing.'; return $d
  }
  if (& $told $r) { $d.route = 'dup'; return $d }
  $d.keys = @($r.key); if ($r.open) { $d.opens = @($r.open) }
  if ($r.hold -and -not $AfterHold) { $d.route = 'hold'; $d.hold = $r.hold }
  if ($r.text) { $d.text = $r.text }
  elseif ($m -match '(?is)^(?:\s*\[[^\]]+\]\s*)*(?:RED|CRITICAL|AMBER)\b\s*[:\-]?\s*(.+?)[.\s|]*\b(?:Where:.*?)?(?:What to do|Next):\s*(.+?)\.?\s*$') {
    $what = $Matches[1].Trim().TrimEnd('.'); $do = $Matches[2].Trim()
    $d.text = New-TriageText $Sev $what $null ($do + '.')
  }
  return $d
}

# For minute-ticker.ps1: sorts the files other jobs put in alerts\new, and looks again at held outages.
function Invoke-TriageFolder([string]$Root, [string]$QueuePath, [string]$PaperclipState, [string]$OpenClawState, [datetime]$NowUtc = [datetime]::UtcNow, [switch]$Quiet) {
  $done = @(); $new = Join-Path $Root 'new'; $hold = Join-Path $Root 'alert-hold'; $kept = Join-Path $Root 'triaged'
  New-Item -ItemType Directory -Force $new, $hold, $kept | Out-Null
  $todo = @(Get-ChildItem -LiteralPath $new -Filter '*.txt' -File | Where-Object { $_.Name -notmatch '-k-' -and $_.Name -notlike 'telegram-delivery-*' })
  $todo += @(Get-ChildItem -LiteralPath $hold -Filter '*.txt' -File)
  foreach ($f in $todo) {
    try {
      $held = $f.DirectoryName -eq (Get-Item -LiteralPath $hold).FullName
      $body = [IO.File]::ReadAllText($f.FullName)
      $sev = if ($f.Name -match '-(ESTOP|RED|AMBER|INFO)-') { $Matches[1] } elseif ($body -match '^(?i)(?:\s*\[[^\]]+\]\s*)*(ESTOP|RED|CRITICAL|AMBER|INFO|OK|Recovered)\b') { $w = $Matches[1].ToUpperInvariant(); if ($w -eq 'CRITICAL') { 'RED' } elseif ($w -in @('OK', 'RECOVERED')) { 'INFO' } else { $w } } else { 'RED' }
      if ($held) {
        $still = Test-TriageStillDown $f $body $PaperclipState $OpenClawState $NowUtc
        if ($still -eq 'wait') { continue }
        if ($still -eq 'fixed') {
          $b = Get-AlertDecision $body $sev $Root $NowUtc -AfterHold
          Add-TriageList @(@($b.list) + "$($b.label) (brief, fixed itself)") $body 'INFO' $QueuePath
          Move-Item -LiteralPath $f.FullName -Destination (Join-Path $kept $f.Name) -Force -ErrorAction Stop
          $done += "$($f.Name): fixed itself"; continue
        }
      }
      $d = Get-AlertDecision $body $sev $Root $NowUtc -AfterHold:$held
      if ($Quiet -and -not $held -and $d.route -eq 'phone' -and $sev -in @('AMBER', 'INFO')) { continue }   # the ticker's quiet hours decide; it is sorted again at 7 am
      if ($d.route -eq 'hold') { Move-Item -LiteralPath $f.FullName -Destination (Join-Path $hold $f.Name) -Force -ErrorAction Stop; $done += "$($f.Name): held"; continue }
      if ($d.list.Count -and $d.route -ne 'drop') { Add-TriageList $d.list $body $sev $QueuePath }
      if ($d.route -eq 'phone') {
        $name = if ($f.Name -match '^(\d{8}-\d{6})-(.+)$') { "$($Matches[1])-k-$($Matches[2])" } else { "$($NowUtc.AddHours(8).ToString('yyyyMMdd-HHmmss'))-k-$($f.Name)" }
        $tmp = Join-Path $new "$name.tmp"
        [IO.File]::WriteAllText($tmp, $(if ($d.text) { $d.text } else { $body }), (New-Object Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination (Join-Path $new $name) -Force -ErrorAction Stop
        try { Save-TriageSent $d $Root $NowUtc } catch { }
      }
      Move-Item -LiteralPath $f.FullName -Destination (Join-Path $kept $f.Name) -Force -ErrorAction Stop
      $done += "$($f.Name): $($d.route)"
    } catch { $done += "$($f.Name): left as it was ($($_.Exception.GetType().Name))" }
  }
  try { $joined = Join-SafetyFileAlerts $new; if ($joined) { $done += $joined } } catch { $done += "safety files: sent one by one ($($_.Exception.GetType().Name))" }
  Get-ChildItem -LiteralPath $kept -Filter '*.txt' -File | Where-Object { $_.LastWriteTimeUtc -lt $NowUtc.AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
  return $done
}

# One install can change several safety files. Waiting alerts about them become one message that names every file.
# The joined message is written before the single ones are removed, so a failure can repeat an alert but never lose one.
function Join-SafetyFileAlerts([string]$New) {
  $mark = 'A safety file on your PC changed without being logged: '
  $found = @(foreach ($f in @(Get-ChildItem -LiteralPath $New -Filter '*-k-*.txt' -File | Sort-Object Name)) {
    $line = ([IO.File]::ReadAllText($f.FullName) -split '\r?\n')[0]; $at = $line.IndexOf($mark)
    if ($at -ge 0) { [pscustomobject]@{ file = $f; name = $line.Substring($at + $mark.Length).Trim() } }
  })
  if ($found.Count -lt 2) { return $null }
  $names = @($found | ForEach-Object { $_.name } | Select-Object -Unique)
  $sev = if (@($found | Where-Object { $_.file.Name -match '-RED-' }).Count) { 'RED' } else { 'AMBER' }
  $head = if ($names.Count -eq 1) { "$mark$($names[0])" } else { "$($names.Count) safety files on your PC changed without being logged: $($names -join ', ')" }
  $text = New-TriageText $sev $head "this is often an agent's approved update, but nobody has confirmed it. The changes were left in place." "if you don't recognise them, tell Claude: ""check the safety file changes""."
  $stem = $found[0].file.BaseName -replace '-k-.*$', ''
  $name = "$stem-k-$sev-files$([guid]::NewGuid().ToString('N').Substring(0, 6)).txt"
  $tmp = Join-Path $New "$name.tmp"
  [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination (Join-Path $New $name) -ErrorAction Stop
  foreach ($x in $found) { Remove-Item -LiteralPath $x.file.FullName -Force -ErrorAction Stop }
  return "$($found.Count) safety file alerts sent as one"
}

# 'wait' until the next check has run, then 'fixed' or 'down'. If no later check arrives in time, it counts as down.
function Test-TriageStillDown($File, [string]$Body, [string]$PaperclipState, [string]$OpenClawState, [datetime]$NowUtc) {
  $since = $File.LastWriteTimeUtc; $age = ($NowUtc - $since).TotalMinutes
  $isClaw = $Body -match '(?i)OpenClaw health'
  $limit = if ($isClaw) { 75 } else { 14 }
  try {
    $j = [IO.File]::ReadAllText($(if ($isClaw) { $OpenClawState } else { $PaperclipState })) | ConvertFrom-Json
    $at = ([DateTimeOffset]::Parse([string]$j.checkedAt, [Globalization.CultureInfo]::InvariantCulture)).UtcDateTime
    if ($at -gt $since.AddSeconds(60)) {
      if ($isClaw) { if ($j.ok -eq $true) { return 'fixed' } else { return 'down' } }
      if (@($j.kinds | Where-Object { $_ -match '(?i)unreachable|not active|health HTTP|status is stale' }).Count) { return 'down' }
      return 'fixed'
    }
  } catch { }
  if ($age -ge $limit) { return 'down' }
  return 'wait'
}
