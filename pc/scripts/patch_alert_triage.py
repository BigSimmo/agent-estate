"""Adds alert-triage.ps1 to copies of the three live alert scripts. Usage: patch_alert_triage.py <folder with copies> <output folder>.
Each edit must match exactly once, so a changed live file stops it instead of being half patched."""
import sys,os,io
src,out=sys.argv[1],sys.argv[2]
def rd(n): 
    b=open(os.path.join(src,n),'rb').read(); return b
def sub(s,a,b,n=1):
    assert s.count(a)==n,(s.count(a),a[:70]); return s.replace(a,b)
def run(n,edits):
    b=rd(n); bom=b.startswith(b'\xef\xbb\xbf'); t=b.decode('utf-8-sig'); crlf=t.count('\r\n')>t.count('\n')/2
    t=t.replace('\r\n','\n')
    for a,c in edits: t=sub(t,a,c)
    if crlf: t=t.replace('\n','\r\n')
    open(os.path.join(out,n),'wb').write((b'\xef\xbb\xbf' if bom else b'')+t.encode()); print(n,'bom',bom,'crlf',crlf)
run('notify-josh.ps1',[
("$urgentBypass = [bool]$bypassReason\n","""$urgentBypass = [bool]$bypassReason

# Does this need Josh? alert-triage.ps1 keeps his phone for what matters and puts the rest in the morning summary (josh, 1 Jan 2027).
# If it fails in any way, the alert is sent exactly as before.
$triage = $null
$triageFile = Join-Path $dir 'alert-triage.ps1'
if (-not $AlertId -and (Test-Path -LiteralPath $triageFile -PathType Leaf)) {
  try {
    $ErrorActionPreference = 'Stop'
    . $triageFile
    $triage = Get-AlertDecision $message $severity $alerts
    if (-not $DryRun) {
      if ($triage.route -eq 'hold') {
        $holdDir = Join-Path $alerts 'alert-hold'
        New-Item -ItemType Directory -Force -Path $holdDir | Out-Null
        [IO.File]::WriteAllText((Join-Path $holdDir ('{0}-{1}-{2}.txt' -f (Get-Date).ToString('yyyyMMdd-HHmmss'), $severity, [guid]::NewGuid().ToString('N').Substring(0, 6))), $message, (New-Object Text.UTF8Encoding($false)))
      } elseif ($triage.list.Count -and $triage.route -ne 'drop') {
        Add-TriageList $triage.list $message $severity $MorningQueuePath
      }
    }
    if ($triage.route -ne 'phone') {
      Log ("triage: {0} {1} alert not sent to the phone ({2})" -f $triage.route, $severity, (@($triage.list) -join '; '))
      if ($Json) {
        [ordered]@{ ok = $true; dry_run = [bool]$DryRun; muted = $true; reason = "triage-$($triage.route)"; queued = ($triage.route -in @('list', 'hold')); severity = $severity; list = @($triage.list); text = $message } | ConvertTo-Json -Compress
      } elseif ($DryRun) { Write-Output ("[{0}] {1}" -f $triage.route, (@($triage.list) -join '; ')) }
      exit 0
    }
  } catch { $triage = $null; Log ("triage failed, sending as before ({0})" -f $_.Exception.Message) }
  finally { $ErrorActionPreference = 'SilentlyContinue' }
}
function Save-Told { if ($triage -and -not $DryRun) { try { Save-TriageSent $triage $alerts } catch { Log ("triage memory not saved ({0})" -f $_.Exception.Message) } } }
"""),
("          text     = $message\n        } | ConvertTo-Json","          label    = $(if ($triage) { $triage.label } else { $null })\n          text     = $message\n        } | ConvertTo-Json"),
("  if (-not $queueWriteFailed) { exit 0 }","  if ($queued) { Save-Told }\n  if (-not $queueWriteFailed) { exit 0 }"),
("if ($text.Length -gt 3500) {","if ($triage -and $triage.text) { $text = Protect-AlertText $triage.text }\nif ($text.Length -gt 3500) {"),
("'{0}-{1}-{2}' -f (Get-Date).ToString('yyyyMMdd-HHmmss'), $severity, $hex }","'{0}-k-{1}-{2}' -f (Get-Date).ToString('yyyyMMdd-HHmmss'), $severity, $hex }  # -k- = already sorted"),
("  if ($directSent -is [bool] -and $directSent) {\n","  if ($directSent -is [bool] -and $directSent) {\n    Save-Told\n"),
("    Log (\"attempt {0}: queued {1} (","    Save-Told\n    Log (\"attempt {0}: queued {1} ("),
])
run('minute-ticker.ps1',[
("# Quiet hours, 9 pm to 7 am Perth: an alert that calls","""# Sort the alerts other jobs drop here: what matters stays, the rest goes in the morning summary. If this fails, everything is sent as before.
$triageFile = Join-Path $H 'pc-control\\alert-triage.ps1'
if (Test-Path -LiteralPath $triageFile -PathType Leaf) {
    try {
        . $triageFile
        $triageHour = if ($env:HERMES_TICKER_TEST_HOUR) { [int]$env:HERMES_TICKER_TEST_HOUR } else { [datetime]::UtcNow.AddHours(8).Hour }
        $triageDone = @(Invoke-TriageFolder -Root $alertsRoot -QueuePath (Join-Path $alertsRoot 'morning-queue.jsonl') -PaperclipState (Join-Path $H 'pc-control\\alerts\\paperclip-cloud-watch-state.json') -OpenClawState (Join-Path $H 'pc-control\\alerts\\openclaw-health-probe-state.json') -Quiet:($triageHour -ge 21 -or $triageHour -lt 7))
        if ($triageDone.Count) { Write-TickLog ("step=alert-triage {0}" -f ($triageDone -join '; ')) }
    } catch { Write-TickLog ("step=alert-triage ERROR {0}" -f $_.Exception.Message) }
}
# Quiet hours, 9 pm to 7 am Perth: an alert that calls""")])
run('send-morning-queue.ps1',[
("if ($hour -ge 21 -or $hour -lt 7) { exit 0 }  # a late or early start must not wake Josh\n","""if ($hour -ge 21 -or $hour -lt 7) { exit 0 }  # a late or early start must not wake Josh
# One summary a day. Anything that arrives after it waits for tomorrow's.
if (-not $DryRun -and (Get-ChildItem -LiteralPath $sentDir -Filter "$($perth.ToString('yyyyMMdd'))-*.jsonl" -File -ErrorAction SilentlyContinue | Select-Object -First 1)) { exit 0 }
"""),
("  if ($text.StartsWith('{')) { $text","  if ($row.label) { $text = [string]$row.label }\n  if ($text.StartsWith('{')) { $text"),
("text = $text; info = $true }","text = $text; info = $true; minor = $true }"),
("  if ($row.severity -ne 'INFO') { $groups[$key].info = $false }\n","  if ($row.severity -ne 'INFO') { $groups[$key].info = $false }\n  if ($row.reason -ne 'list') { $groups[$key].minor = $false }\n"),
("""$lines = @("Morning summary: $(& $plural $recent.Count) held overnight", '')
foreach ($g in ($sorted | Select-Object -First 8)) { $lines += "$([char]0x2022) $(if ($g.n -gt 1) { "$($g.n) x " })$($g.text)" }
if ($sorted.Count -gt 8) { $lines += "$([char]0x2022) $($sorted.Count - 8) other kinds" }
""","""$look = @($sorted | Where-Object { -not $_.minor -and -not $_.info }); $minor = @($sorted | Where-Object { $_.minor -or $_.info })
$green = [char]::ConvertFromUtf32(0x1F7E2); $amber = [char]::ConvertFromUtf32(0x1F7E1)
$lines = @($(if ($look.Count) { "$amber Alerts summary: $($look.Count) to look at" } else { "$green Alerts summary: nothing urgent" }))
foreach ($part in @(@{ t = 'Held overnight, worth a look:'; g = $look }, @{ t = 'Minor, for information only:'; g = $minor })) {
  if (-not $part.g.Count) { continue }
  $lines += '', $part.t
  foreach ($g in ($part.g | Select-Object -First 8)) { $lines += "$([char]0x2022) $($g.text)$(if ($g.n -gt 1) { " ($($g.n) times)" })" }
  if ($part.g.Count -gt 8) { $lines += "$([char]0x2022) $($part.g.Count - 8) other kinds" }
}
"""),
])
