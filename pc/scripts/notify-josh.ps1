# notify-josh.ps1 - unified local alert bus (L-NOTIFY / P0-2). Usage: notify-josh.ps1 "<note text>"
# Route: writes severity-tagged alert text atomically (.tmp then rename to <stamp>-<SEV>-<hex>.txt) into
# C:\Users\joshs\hermes-cloud-inbox\alerts\new\ for Cloud relay, OR sends immediately via direct Telegram Bot API
# when severity is RED/ESTOP and cloud-snapshot.json is >15m stale (filing to failed-local-sent\).
# Calm Mode mutes AMBER/INFO (queuing AMBER to morning-queue.jsonl), while RED/ESTOP (and fail-safe severity-less
# watchdog alarm JSON + urgent WA Health alerts) ALWAYS bypass Calm Mode.
param(
  [Parameter(Position = 0, ValueFromRemainingArguments = $true)][string[]]$Note,
  [ValidatePattern('^telegram-delivery-(local|cloud|joshmail|spool|antigravity)-[0-9a-f]{32}$')][string]$AlertId,
  [string]$CalmStatePath = 'C:\Users\joshs\AppData\Local\hermes\run\calm-mute.json',
  [string]$ContextModePath,
  [string]$MorningQueuePath,
  [string]$CloudSnapshotPath = 'C:\Users\joshs\hermes-cloud-inbox\status\cloud-snapshot.json',
  [string]$QuietHoursPath,
  [string]$PerthTimeOverride,
  [int]$PerthHourOverride = -1,
  [switch]$DryRun,
  [switch]$Json
)
$ErrorActionPreference = 'SilentlyContinue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $dir 'notify-josh.log'
$alerts = if ($env:HERMES_ALERTS_DIR) { $env:HERMES_ALERTS_DIR } else { 'C:\Users\joshs\hermes-cloud-inbox\alerts' }
if (-not $MorningQueuePath) { $MorningQueuePath = Join-Path $alerts 'morning-queue.jsonl' }
if (-not $ContextModePath) { $ContextModePath = Join-Path $dir 'context-mode.json' }
if (-not $QuietHoursPath) { $QuietHoursPath = Join-Path $dir 'quiet-hours.json' }
$AlertsTelegramChat = if ($env:HERMES_ALERTS_TELEGRAM_CHAT_ID) { $env:HERMES_ALERTS_TELEGRAM_CHAT_ID.Trim() } else { '' }

function Log([string]$m) { try { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date).ToString('o'), $m) -Encoding UTF8 } catch { } }
function Protect-AlertText([string]$s) {
  if ([string]::IsNullOrEmpty($s)) { return $s }
  $r = $s
  $r = [regex]::Replace($r, 'pcp_[A-Za-z0-9_-]{10,}', 'pcp_[REDACTED]')
  $r = [regex]::Replace($r, 'sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}', 'sk-[REDACTED]')
  $r = [regex]::Replace($r, 'gh[pousr]_[A-Za-z0-9]{20,}', 'gh_[REDACTED]')
  $r = [regex]::Replace($r, 'github_pat_[A-Za-z0-9_]{20,}', 'github_pat_[REDACTED]')
  $r = [regex]::Replace($r, 'xox[baprs]-[A-Za-z0-9-]{10,}', 'xox_[REDACTED]')
  $r = [regex]::Replace($r, 'AIza[0-9A-Za-z_-]{30,}', 'AIza[REDACTED]')
  $r = [regex]::Replace($r, '(?i)(Bearer\s+)[A-Za-z0-9._-]{16,}', '$1[REDACTED]')
  $r = [regex]::Replace($r, '(?i)([?&](?:api_?key|token|secret|password|key)=)[^&\s]+', '$1[REDACTED]')
  return $r
}

function Get-HermesSecretValue {
  param([Parameter(Mandatory)][string]$Name, [string]$Target = "HermesSecrets/$Name", [string]$EnvFile = (Join-Path $env:LOCALAPPDATA 'hermes\.env'))
  try {
    if (-not ('J.NotifyCred' -as [type])) {
      Add-Type -Namespace J -Name NotifyCred -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
'@
    }
    $p = [IntPtr]::Zero
    if ([J.NotifyCred]::CredRead($Target, 1, 0, [ref]$p)) {
      try {
        $c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][J.NotifyCred+CREDENTIAL])
        if ($c.CredentialBlobSize -gt 0) {
          $b = New-Object byte[] $c.CredentialBlobSize; [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $b, 0, $b.Length)
          $isUtf16 = ($b.Length -ge 2 -and $b.Length % 2 -eq 0 -and (($b[1], $b[3] | Where-Object { $_ -eq 0 }).Count -ge 1) -and $b[1] -eq 0)
          $v = if ($isUtf16) { [Text.Encoding]::Unicode.GetString($b) } else { [Text.Encoding]::UTF8.GetString($b) }
          $v = $v.Trim(); if ($v) { return $v }
        }
      } finally { [J.NotifyCred]::CredFree($p) }
    }
  } catch { }
  try {
    $hermesRoot = Join-Path $env:LOCALAPPDATA 'hermes'
    $pyBin = Join-Path $hermesRoot 'hermes-agent\venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $pyBin -PathType Leaf)) { $pyBin = Join-Path $hermesRoot 'python-current\python.exe' }
    $helperPy = Join-Path $hermesRoot 'scripts\hermes_secret.py'
    if ((Test-Path -LiteralPath $pyBin -PathType Leaf) -and (Test-Path -LiteralPath $helperPy -PathType Leaf)) {
      $v = (& $pyBin -c "import importlib.util,sys; s=importlib.util.spec_from_file_location('hermes_secret',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); sys.stdout.write(m.get(sys.argv[2]) or '')" $helperPy $Name 2>$null)
      if ($v) { return ([string]$v).Trim() }
    }
  } catch { }
  return $null
}

function Send-PhotonCriticalAlert([string]$sev, [string]$msgText, [string]$alertKey) {
  if ($sev -ne 'ESTOP' -or $DryRun) { return }
  try {
    $hermesRoot = Join-Path $env:LOCALAPPDATA 'hermes'
    $scriptPath = Join-Path $hermesRoot 'bin\photon_notify.py'
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { return }
    $pyBin = Join-Path $hermesRoot 'hermes-agent\venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $pyBin -PathType Leaf)) {
      $pyBin = Join-Path $hermesRoot 'python-current\python.exe'
    }
    if (-not (Test-Path -LiteralPath $pyBin -PathType Leaf)) { return }

    $rawLines = @($msgText -split '\r?\n' | ForEach-Object { ($_ -replace '^\[PC\]\s*', '').Trim() } | Where-Object { $_ })
    $summary = ($rawLines | Select-Object -First 2) -join ' — '
    $summary = ($summary -replace '[{}"\\]+', ' ').Trim()
    $summary = [regex]::Replace($summary, '\s+', ' ')
    if (-not $summary) { $summary = 'Critical Windows alert (see Telegram).' }
    $shortText = ("🚨 {0} [PC]: {1}" -f $sev, $summary)
    if ($shortText.Length -gt 240) { $shortText = $shortText.Substring(0, 239).TrimEnd() + '…' }
    $dedup = if ($alertKey) { $alertKey } else { "{0}:{1}" -f $sev, $summary.Substring(0, [Math]::Min(120, $summary.Length)) }
    $null = & $pyBin $scriptPath --send --category critical_system --text $shortText --dedup-key $dedup 2>&1
  } catch { }
}

function Send-TelegramDirectLocal([string]$msgText) {
  $chatId = if ($AlertsTelegramChat) { $AlertsTelegramChat } else { Get-HermesSecretValue -Name 'ALERTS_TELEGRAM_CHAT_ID' }
  if (-not $chatId) { Log 'direct telegram skipped: ALERTS_TELEGRAM_CHAT_ID missing'; return $false }
  $hermesRoot = Join-Path $env:LOCALAPPDATA 'hermes'
  $tgPy = Join-Path $hermesRoot 'hermes-agent\venv\Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $tgPy -PathType Leaf)) { $tgPy = Join-Path $hermesRoot 'python-current\python.exe' }
  $tgSender = Join-Path $hermesRoot 'bin\telegram_http_send.py'
  if ((Test-Path -LiteralPath $tgPy -PathType Leaf) -and (Test-Path -LiteralPath $tgSender -PathType Leaf)) {
    $tmpMsg = Join-Path $env:TEMP ("nj-tg-{0}.txt" -f [guid]::NewGuid().ToString('N'))
    try {
      [IO.File]::WriteAllText($tmpMsg, $msgText, (New-Object Text.UTF8Encoding($false)))
      $p = Start-Process -FilePath $tgPy -ArgumentList @('-I', "`"$tgSender`"", '--profile', 'default', '--chat-id', "$chatId", '--text-file', "`"$tmpMsg`"") -NoNewWindow -PassThru -RedirectStandardOutput "$tmpMsg.out" -RedirectStandardError "$tmpMsg.err"
      $null = $p.Handle  # cache the handle, or ExitCode stays null and a sent alert is sent again (PowerShell #5421)
      if ($p.WaitForExit(20000) -and $p.ExitCode -eq 0) { return $true }
      if (-not $p.HasExited) { try { $p.Kill() } catch { } }
    } catch { }
    finally { Remove-Item $tmpMsg, "$tmpMsg.out", "$tmpMsg.err" -Force -ErrorAction SilentlyContinue }
  }
  $tok = Get-HermesSecretValue -Name 'TELEGRAM_BOT_TOKEN'
  if (-not $tok) { return $false }
  $jsonBody = (@{ chat_id = $chatId; text = $msgText } | ConvertTo-Json -Compress)
  foreach ($try in 1, 2) {
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $r = Invoke-RestMethod -Method Post -Uri ("https://api.telegram.org/bot{0}/sendMessage" -f $tok) -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($jsonBody)) -TimeoutSec 15
      if ($r.ok) { return $true }
    } catch { }
    if ($try -eq 1) { Start-Sleep -Seconds 3 }
  }
  return $false
}

function Resolve-AlertSeverity([string]$msg) {
  if ($msg -match '^(?i)(?:\s*\[[^\]]+\]\s*)*(ESTOP|RED|CRITICAL|AMBER|INFO|OK|Recovered)\b(?:\s*[:\-])?') {
    $s = $Matches[1].ToUpperInvariant()
    if ($s -eq 'CRITICAL') { return 'RED' }
    if ($s -in @('OK', 'RECOVERED')) { return 'INFO' }
    return $s
  }
  if ($msg.StartsWith('{')) {
    try {
      $ev = ConvertFrom-Json -InputObject $msg -ErrorAction Stop
      if ($ev.severity) {
        $s = ([string]$ev.severity).Trim().ToUpperInvariant()
        if ($s -eq 'CRITICAL') { return 'RED' }
        if ($s -eq 'OK') { return 'INFO' }
        if ($s -in @('ESTOP', 'RED', 'AMBER', 'INFO')) { return $s }
      }
      # Fail-safe: watchdog raised/changed alarm JSON lacking explicit severity ALWAYS bypasses Calm Mode as RED.
      if ($ev.alarm -in @('raised', 'changed')) { return 'RED' }
      if ($ev.alarm -eq 'cleared' -or $ev.report -eq 'fixed') { return 'INFO' }
    } catch {
      # Fallback if caller invoked powershell.exe -File and stripped inner JSON double quotes
      if ($msg -match '(?i)"?severity"?\s*:\s*"?(ESTOP|RED|CRITICAL|AMBER|INFO|OK)"?') {
        $s = $Matches[1].ToUpperInvariant()
        if ($s -eq 'CRITICAL') { return 'RED' }
        if ($s -eq 'OK') { return 'INFO' }
        return $s
      }
      if ($msg -match '(?i)"?alarm"?\s*:\s*"?(raised|changed)"?') { return 'RED' }
      if ($msg -match '(?i)"?(?:alarm|report)"?\s*:\s*"?(cleared|fixed)"?') { return 'INFO' }
    }
  }
  # WA Health urgent parity
  if ($msg -match '(?i)\bWA\s*Health\b' -and $msg -match '(?i)\b(urgent|red|critical|down|failed|estop)\b') {
    return 'RED'
  }
  return 'AMBER'
}

function Test-CloudSnapshotStale([string]$snapPath, [double]$staleMinutes = 15.0) {
  if (-not (Test-Path -LiteralPath $snapPath -PathType Leaf)) { return $true }
  try {
    $snap = Get-Content -LiteralPath $snapPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    $stamp = $null
    if ($snap.completed_utc) {
      $stamp = [DateTimeOffset]::Parse([string]$snap.completed_utc).UtcDateTime
    } else {
      $stamp = (Get-Item -LiteralPath $snapPath).LastWriteTimeUtc
    }
    return (([datetime]::UtcNow - $stamp).TotalMinutes -gt $staleMinutes)
  } catch {
    return $true
  }
}

function Get-EstateContextMode([string]$Path) {
  $valid = @('ward', 'clinic', 'build', 'off')
  if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return 'build' }
  try {
    $obj = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    if ($obj -and $obj.mode) {
      $m = ([string]$obj.mode).Trim().ToLowerInvariant()
      if ($m -in $valid) { return $m }
    }
  } catch { }
  return 'build'
}

function Resolve-UrgentBypass([string]$msg, [string]$sev) {
  if ($sev -in @('ESTOP', 'RED')) { return 'severity-red-estop' }
  if ($msg -match '(?i)\b(w\.?a\.?[\s._-]*health|health[\s._-]*wa|healthwa|clinical|roster|ward\s*(?:cover|shift|call|round)|on[\s-]call)\b' -and $msg -match '(?i)\b(urgent|emergency|critical|red|estop|down|failed|missed|action\s+required|needs?\s+you|short[\s-]staffed|cover\s+needed)\b') {
    return 'wa-clinical-urgent'
  }
  if ($msg -match '(?i)\b(payment\s+(?:was\s+)?declined|card\s+(?:was\s+)?declined|declined\s+payment|payment\s+failed|failed\s+payment|charge\s+failed|past[\s-]due|billing[\s-]urgent|urgent\s+billing|account\s+suspended|service\s+suspended|100%\s+of\s+(?:your\s+)?spend(?:ing)?\s*(?:cap|limit)|spend\s+cap\s+exceeded)\b') {
    return 'billing-urgent'
  }
  return $null
}

function Test-ClinicNoisyAlert([string]$msg) {
  if ($msg -match '(?i)\b(paperclip|watchdog|dev|build|lint|pytest|vitest|git|worktree|branch|pull\s+request|github|colab|sqlite|agent-browser|supermemory|daily-watch|weekly|caddy|tunnel|tailscale|ollama|dashboard|docker|wsl2|spend-efficiency|oauth\s+token|mail\s+index\s+gap|expiry\s+list)\b') {
    return $true
  }
  if ($msg.TrimStart().StartsWith('{') -and $msg -match '(?i)"?(?:alarm|report)"?') {
    return $true
  }
  if ($msg -match '(?i)\b(WA\s*Health|healthwa|clinical|roster|billing|payment|invoice|stripe|cloudflare|openai|anthropic|railway|google\s+cloud)\b') {
    return $false
  }
  return $true
}

$rawMessage = ($Note -join ' ').Trim()
$message = Protect-AlertText $rawMessage
$severity = Resolve-AlertSeverity $message
$estateMode = Get-EstateContextMode $ContextModePath
$bypassReason = Resolve-UrgentBypass -msg $message -sev $severity
$urgentBypass = [bool]$bypassReason

# [#350 / P0-2] Calm window + config-driven Perth quiet hours (quiet-hours.json, 21:00-07:00 AWST, fail-open) + Sprint 3 context modes:
# mute/defer non-RED/ESTOP/urgent alerts to morning-queue.jsonl, while RED/ESTOP, WA clinical/roster urgent,
# and payment-declined/billing-urgent ALWAYS bypass and page immediately.
$calmActive = $false
$calmUntil = $null
if (Test-Path -LiteralPath $CalmStatePath -PathType Leaf) {
  try {
    $cs = Get-Content -LiteralPath $CalmStatePath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    if ($cs -and $cs.until) {
      $uDt = [DateTimeOffset]::Parse([string]$cs.until)
      if ($uDt -gt [DateTimeOffset]::Now) {
        $calmActive = $true
        $calmUntil = $uDt.ToLocalTime().ToString('o')
      }
    }
  } catch { }
}
function Get-QuietHoursWindow([string]$cfgPath) {
  try {
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) { return $null }
    $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    if (-not $cfg -or [string]$cfg.tz -ne 'AWST') { return $null }
    if (([string]$cfg.start) -notmatch '^([01]\d|2[0-3]):([0-5]\d)$') { return $null }
    $sMin = [int]$Matches[1] * 60 + [int]$Matches[2]
    if (([string]$cfg.end) -notmatch '^([01]\d|2[0-3]):([0-5]\d)$') { return $null }
    $eMin = [int]$Matches[1] * 60 + [int]$Matches[2]
    if ($sMin -eq $eMin) { return $null }
    return @{ startMin = $sMin; endMin = $eMin; endHour = [int]$Matches[1]; endMinute = [int]$Matches[2] }
  } catch { return $null }
}
$perthNow = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(8))
if ($PerthTimeOverride -and $PerthTimeOverride -match '^([01]\d|2[0-3]):([0-5]\d)$') {
  $perthNow = [DateTimeOffset]::new($perthNow.Date.AddHours([int]$Matches[1]).AddMinutes([int]$Matches[2]), $perthNow.Offset)
} elseif ($PerthHourOverride -ge 0 -and $PerthHourOverride -le 23) {
  $perthNow = [DateTimeOffset]::new($perthNow.Date.AddHours($PerthHourOverride), $perthNow.Offset)
}
$perthMinutes = $perthNow.Hour * 60 + $perthNow.Minute
$quietCfg = Get-QuietHoursWindow $QuietHoursPath
$quietHoursActive = $false
$quietUntil = $null
if ($null -ne $quietCfg) {
  if ($quietCfg.startMin -gt $quietCfg.endMin) {
    $quietHoursActive = ($perthMinutes -ge $quietCfg.startMin -or $perthMinutes -lt $quietCfg.endMin)
  } else {
    $quietHoursActive = ($perthMinutes -ge $quietCfg.startMin -and $perthMinutes -lt $quietCfg.endMin)
  }
  if ($quietHoursActive) {
    $nextEndDay = if ($quietCfg.startMin -gt $quietCfg.endMin -and $perthMinutes -ge $quietCfg.startMin) { $perthNow.Date.AddDays(1) } else { $perthNow.Date }
    $quietUntil = [DateTimeOffset]::new($nextEndDay.AddHours($quietCfg.endHour).AddMinutes($quietCfg.endMinute), $perthNow.Offset).ToString('o')
  }
}
$modeDefer = $false
if (-not $urgentBypass) {
  if ($estateMode -in @('ward', 'off')) {
    $modeDefer = $true
  } elseif ($estateMode -eq 'clinic') {
    $modeDefer = Test-ClinicNoisyAlert $message
  }
}
if (($calmActive -or $quietHoursActive -or $modeDefer) -and (-not $urgentBypass)) {
  $queued = $false
  $queueWriteFailed = $false
  $deferUntil = if ($calmActive) { $calmUntil } elseif ($quietHoursActive) { $quietUntil } else { $null }
  $reasonParts = @()
  if ($modeDefer) { $reasonParts += "mode-$estateMode" }
  if ($calmActive) { $reasonParts += 'calm-mute' }
  if ($quietHoursActive) { $reasonParts += 'quiet-hours' }
  $deferReason = $reasonParts -join '+'
  if ($quietHoursActive -or $modeDefer -or $severity -ne 'INFO') {
    $shouldWriteQueue = (-not $DryRun) -or $PSBoundParameters.ContainsKey('MorningQueuePath')
    if ($shouldWriteQueue) {
      $qMutex = New-Object System.Threading.Mutex($false, 'Global\HermesMorningQueue')
      $qHeld = $false
      try {
        try { $qHeld = $qMutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $qHeld = $true }
        if (-not $qHeld) { throw 'Morning queue is busy' }
        $mqDir = Split-Path -Parent $MorningQueuePath
        if ($mqDir) { New-Item -ItemType Directory -Force -Path $mqDir -ErrorAction Stop | Out-Null }
        $qEntry = [ordered]@{
          time     = (Get-Date).ToString('s')
          severity = $severity
          mode     = $estateMode
          reason   = $deferReason
          until    = $deferUntil
          text     = $message
        } | ConvertTo-Json -Compress
        Add-Content -LiteralPath $MorningQueuePath -Value $qEntry -Encoding UTF8 -ErrorAction Stop
        $queued = $true
      } catch {
        $queueWriteFailed = $true
        Log ("morning queue write failed ({0})" -f $_.Exception.GetType().Name)
      }
      finally {
        if ($qHeld) { try { $qMutex.ReleaseMutex() | Out-Null } catch { } }
        if ($qMutex) { $qMutex.Dispose() }
      }
    } else {
      $queued = $true
    }
  }
  $deferLabel = if ($deferUntil) { $deferUntil } else { 'mode-change' }
  Log ("{0}: suppressed/deferred {1} alert until {2} (queued={3})" -f $deferReason, $severity, $deferLabel, $queued)
  if ($Json) {
    [ordered]@{
      ok            = -not $queueWriteFailed
      dry_run       = [bool]$DryRun
      muted         = $true
      mode          = $estateMode
      mode_deferred = [bool]$modeDefer
      urgent_bypass = $false
      quiet_hours   = [bool]$quietHoursActive
      calm_active   = [bool]$calmActive
      reason        = $deferReason
      queued        = $queued
      queue_write_failed = $queueWriteFailed
      morning_queue = $MorningQueuePath
      severity      = $severity
      until         = $deferUntil
      text          = $message
    } | ConvertTo-Json -Compress
  }
  if ($queueWriteFailed) { exit 1 }
  exit 0
}

$text = '[PC] ' + $message
$canonicalFormatter = Join-Path $dir 'alerts\format-alert.ps1'
if (Test-Path -LiteralPath $canonicalFormatter -PathType Leaf) { try { . $canonicalFormatter; $v2 = ConvertTo-AlertV2 $message; if ($v2) { $text = '[PC] ' + $v2 } } catch { } }
$text = Protect-AlertText $text
$dot = [char]0x00B7
$bullet = [char]0x2022
$preview = @()
$items = @()
$title = $null
if ($message.StartsWith('{')) {
  try { $event = ConvertFrom-Json -InputObject $message -ErrorAction Stop } catch { $event = $null }
  if ($event.alarm -eq 'cleared') {
    $title = "Hermes $dot Windows watchdog"
    $preview = @('Recovered. All previously reported checks cleared.')
  } elseif ($event.alarm -in 'raised','changed' -or $event.report -eq 'fixed') {
    $state = if ($event.report -eq 'fixed') { 'Recovered' } else { 'Attention needed' }
    $title = "Hermes $dot Windows watchdog $dot $state"
    $items = @($event.items | Where-Object { $_ -is [string] })
  }
} elseif ($message -match '^Weekly end-to-end test: ([^\r\n]+)') {
  $title = "Hermes $dot Windows weekly checks"
  $preview = @($Matches[1])
  $items = @($message -split '\r?\n' | Where-Object { $_ -match '^- .+: FAIL' } | ForEach-Object { $_ -replace '^- ', '' })
} elseif ($message -match '^Hermes task intake: (.+)$') {
  $title = "Hermes $dot Windows task intake"
  $preview = @($Matches[1])
}
if ($title) {
  $preview += @($items | Select-Object -First 4 | ForEach-Object { "$bullet $_" })
  if ($items.Count -gt 4) { $preview += "+$($items.Count - 4) more $dot Windows watchdog log" }
  $text = (@("[PC] $title") + $preview) -join [Environment]::NewLine
}
if ($text.Length -gt 3500) { $text = $text.Substring(0, 3500) }
function Test-AlertIdExists([string]$alertsDir, [string]$id) {
  if (-not $id) { return $false }
  foreach ($folder in 'new', 'taken', 'done', 'failed', 'local-claim', 'failed-local-sent', 'failed-local') {
    if (Test-Path -LiteralPath (Join-Path $alertsDir "$folder\$id.txt") -PathType Leaf) { return $true }
  }
  return $false
}

$duplicateAlert = Test-AlertIdExists $alerts $AlertId
if ($duplicateAlert) {
  Log ("dedup: skipped already-recorded AlertId {0}" -f $AlertId)
  if ($Json) {
    [ordered]@{
      ok                   = $true
      dry_run              = [bool]$DryRun
      muted                = $false
      duplicate_suppressed = $true
      severity             = $severity
      direct_bypass        = $false
      file                 = "$AlertId.txt"
    } | ConvertTo-Json -Compress
  }
  exit 0
}

if (-not $DryRun -and $severity -eq 'ESTOP') {
  Send-PhotonCriticalAlert -sev $severity -msgText $text -alertKey $AlertId
}

$cloudStale = ($severity -in @('ESTOP', 'RED')) -and (Test-CloudSnapshotStale -snapPath $CloudSnapshotPath -staleMinutes 15.0)
if ($DryRun) {
  if ($Json) {
    [ordered]@{
      ok            = $true
      dry_run       = $true
      muted         = $false
      mode          = $estateMode
      urgent_bypass = [bool]$urgentBypass
      bypass_reason = $bypassReason
      severity      = $severity
      direct_bypass = [bool]$cloudStale
      text          = $text
      chars         = $text.Length
    } | ConvertTo-Json -Compress
  } else {
    Write-Output $text
  }
  exit 0
}

$hex = -join ((1..6) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
$name = if ($AlertId) { $AlertId } else { '{0}-{1}-{2}' -f (Get-Date).ToString('yyyyMMdd-HHmmss'), $severity, $hex }

# P0-2: If RED/ESTOP and Cloud snapshot >15m stale, fire direct Telegram immediately and file to failed-local-sent\.
if ($cloudStale) {
  $directSent = $false
  try { $directSent = Send-TelegramDirectLocal $text } catch { }
  if ($directSent -is [bool] -and $directSent) {
    $receiptFile = $null
    try {
      $sentDir = Join-Path $alerts 'failed-local-sent'
      New-Item -ItemType Directory -Force $sentDir -ErrorAction Stop | Out-Null
      $tmpDirect = Join-Path $sentDir "$name-$hex.tmp"
      $finalDirect = Join-Path $sentDir "$name.txt"
      [IO.File]::WriteAllText($tmpDirect, $text, (New-Object Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $tmpDirect -Destination $finalDirect -Force -ErrorAction Stop
      $receiptFile = "$name.txt"
      Log ("direct-bypass: sent {0} ({1} chars) via local Telegram API (cloud snapshot stale >15m)" -f "$name.txt", $text.Length)
    } catch {
      Log ("direct-bypass: sender reported success; local receipt write failed ({0})" -f $_.Exception.GetType().Name)
    }
    if ($Json) {
      [ordered]@{ ok = $true; dry_run = $false; muted = $false; severity = $severity; direct_bypass = $true; file = $receiptFile; receipt_written = ($null -ne $receiptFile) } | ConvertTo-Json -Compress
    }
    exit 0
  }
}

# One retry after a failed queue write (2026-11-20 audit); each attempt is logged.
foreach ($attempt in 1, 2) {
  try {
    if (Test-AlertIdExists $alerts $AlertId) { exit 0 }
    foreach ($s in 'new', 'taken', 'done', 'failed') { New-Item -ItemType Directory -Force (Join-Path $alerts $s) -ErrorAction Stop | Out-Null }
    $tmp = Join-Path $alerts "new\$name-$hex.tmp"; $final = Join-Path $alerts "new\$name.txt"
    [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $final -ErrorAction Stop
    Log ("attempt {0}: queued {1} ({2} chars) for cloud relay" -f $attempt, "$name.txt", $text.Length)
    if ($Json) {
      [ordered]@{ ok = $true; dry_run = $false; muted = $false; severity = $severity; direct_bypass = $false; file = "$name.txt" } | ConvertTo-Json -Compress
    }
    exit 0
  } catch {
    Log ("attempt {0}: FAILED to queue alert {1}" -f $attempt, $_.Exception.GetType().Name)
    try { if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Force } } catch { }
    if ($attempt -eq 1) { Start-Sleep -Seconds 5 }
  }
}
exit 1
