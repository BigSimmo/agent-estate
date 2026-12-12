$ErrorActionPreference = 'Stop'

. 'C:\Users\joshs\.paperclip\start-paperclip.ps1' -LoadOnly
. 'C:\Users\joshs\.paperclip\scripts\paperclip-watchdog.ps1' -LoadOnly

$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("pcp-lock-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

function Get-LivePaperclipPid {
  $rtPath = 'C:\Users\joshs\.paperclip\instances\default\runtime-info.json'
  if (Test-Path -LiteralPath $rtPath) {
    try {
      $rt = Get-Content -LiteralPath $rtPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($rt -and $rt.pid) { return [int]$rt.pid }
    } catch {}
  }
  $conn = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn -and $conn.OwningProcess) { return [int]$conn.OwningProcess }
  return 0
}

function Start-MutexHolderProcess([string]$MutexPath, [int]$HoldSeconds, [string]$ReadyMarkerPath) {
  $holderScript = Join-Path $tmpRoot ("hold-" + [guid]::NewGuid().ToString('N').Substring(0, 6) + ".ps1")
  $code = @"
`$ErrorActionPreference = 'Stop'
`$fs = [System.IO.File]::Open('$MutexPath', [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
try {
  Set-Content -LiteralPath '$ReadyMarkerPath' -Value `$PID -Encoding UTF8
  Start-Sleep -Seconds $HoldSeconds
} finally {
  `$fs.Dispose()
}
"@
  Set-Content -LiteralPath $holderScript -Value $code -Encoding UTF8
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $holderScript) -WindowStyle Hidden -PassThru
  $deadline = (Get-Date).AddSeconds(10)
  while (-not (Test-Path -LiteralPath $ReadyMarkerPath)) {
    if ((Get-Date) -ge $deadline -or $proc.HasExited) {
      throw "Mutex holder process failed to start cleanly (HasExited=$($proc.HasExited))."
    }
    Start-Sleep -Milliseconds 100
  }
  return $proc
}

$procsToCleanup = New-Object System.Collections.Generic.List[System.Diagnostics.Process]

try {
  $mutexPath = Join-Path $tmpRoot 'restart.mutex'
  $lockPath  = Join-Path $tmpRoot 'restart.lock'

  # 1. Mutex contention & wait
  $marker1 = Join-Path $tmpRoot 'ready1.txt'
  $holder1 = Start-MutexHolderProcess -MutexPath $mutexPath -HoldSeconds 3 -ReadyMarkerPath $marker1
  $procsToCleanup.Add($holder1)

  Write-PaperclipRestartLock -LockPath $lockPath -Nonce 'holder1-nonce' -Action 'start' -Caller 'test-holder' -TimeoutSeconds 60
  $threwOnTimeout = $false
  try {
    $null = Acquire-PaperclipRestartMutex -MutexPath $mutexPath -LockPath $lockPath -WaitSeconds 1
  } catch {
    $threwOnTimeout = ($_.Exception.Message -match 'Timed out' -and $_.Exception.Message -match 'caller=test-holder')
  }
  if (-not $threwOnTimeout) { throw 'Case 1a failed: expected timeout exception naming holder caller=test-holder.' }
  if (-not (Test-Path -LiteralPath $lockPath)) { throw 'Case 1b failed: timeout must not delete existing restart.lock.' }

  $acquiredAfterWait = Acquire-PaperclipRestartMutex -MutexPath $mutexPath -LockPath $lockPath -WaitSeconds 10
  try {
    if ($null -eq $acquiredAfterWait) { throw 'Case 1c failed: expected FileStream after holder exited.' }
  } finally {
    $acquiredAfterWait.Dispose()
  }
  $holder1.WaitForExit(5000) | Out-Null

  # 2. Owner-scoped lock cleanup
  Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  Write-PaperclipRestartLock -LockPath $lockPath -Nonce 'nonceA' -Action 'start' -Caller 'test-owner' -TimeoutSeconds 60
  Write-PaperclipRestartLock -LockPath $lockPath -Nonce 'nonceB' -Action 'start' -Caller 'test-owner' -TimeoutSeconds 60
  $removedWrong = Remove-PaperclipRestartLockIfOwned -LockPath $lockPath -Nonce 'nonceA'
  if ($removedWrong -or -not (Test-Path -LiteralPath $lockPath)) {
    throw 'Case 2a failed: Remove-PaperclipRestartLockIfOwned deleted lock owned by nonceB.'
  }
  $removedOwner = Remove-PaperclipRestartLockIfOwned -LockPath $lockPath -Nonce 'nonceB'
  if (-not $removedOwner -or (Test-Path -LiteralPath $lockPath)) {
    throw 'Case 2b failed: Remove-PaperclipRestartLockIfOwned failed to delete lock owned by nonceB.'
  }

  # 3. Crash auto-release
  $marker3 = Join-Path $tmpRoot 'ready3.txt'
  $holder3 = Start-MutexHolderProcess -MutexPath $mutexPath -HoldSeconds 60 -ReadyMarkerPath $marker3
  $procsToCleanup.Add($holder3)
  Stop-Process -Id $holder3.Id -Force
  $holder3.WaitForExit(5000) | Out-Null

  $acquiredAfterCrash = Acquire-PaperclipRestartMutex -MutexPath $mutexPath -LockPath $lockPath -WaitSeconds 2
  try {
    if ($null -eq $acquiredAfterCrash) { throw 'Case 3 failed: expected immediate mutex acquisition after owner crash.' }
  } finally {
    $acquiredAfterCrash.Dispose()
  }

  # 4. Watchdog mutex + missing-lock detection and stale-lock cleanup
  Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  $marker4 = Join-Path $tmpRoot 'ready4.txt'
  $holder4 = Start-MutexHolderProcess -MutexPath $mutexPath -HoldSeconds 3 -ReadyMarkerPath $marker4
  $procsToCleanup.Add($holder4)

  $activeNoLock = Test-PaperclipRestartActive -MutexPath $mutexPath -LockPath $lockPath
  if (-not $activeNoLock.active -or $activeNoLock.summary -notmatch 'mutex held') {
    throw "Case 4a failed: expected active=true when mutex held without restart.lock, got $($activeNoLock | ConvertTo-Json -Compress)"
  }
  $holder4.WaitForExit(6000) | Out-Null

  $staleObj = @{
    pid        = 999999
    nonce      = 'dead-nonce'
    action     = 'start'
    caller     = 'dead-proc'
    startedUtc = (Get-Date).ToUniversalTime().AddMinutes(-5).ToString('o')
    expiresUtc = (Get-Date).ToUniversalTime().AddMinutes(10).ToString('o')
  } | ConvertTo-Json -Compress
  Set-Content -LiteralPath $lockPath -Value $staleObj -Encoding UTF8

  $staleCheck = Test-PaperclipRestartActive -MutexPath $mutexPath -LockPath $lockPath
  if ($staleCheck.active -or (Test-Path -LiteralPath $lockPath)) {
    throw 'Case 4b failed: expected dead-PID restart.lock to be removed and active=false.'
  }

  # 5. Live non-destructive -IfUnhealthyOnly check
  $pidBefore = Get-LivePaperclipPid
  if ($pidBefore -le 0) { throw 'Case 5 precheck failed: live Paperclip PID not found on port 3100.' }

  $liveOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\Users\joshs\.paperclip\start-paperclip.ps1' -IfUnhealthyOnly -Caller 'self-test' 2>&1
  $liveExit = $LASTEXITCODE
  $liveText = ($liveOut | ForEach-Object { [string]$_ }) -join "`n"
  if ($liveExit -ne 0 -or $liveText -notmatch 'Paperclip already healthy') {
    throw "Case 5 failed (exit=$liveExit): $liveText"
  }
  $pidAfter = Get-LivePaperclipPid
  if ($pidAfter -ne $pidBefore) {
    throw "Case 5 failed: live Paperclip PID changed from $pidBefore to $pidAfter."
  }
  $liveLockPath = 'C:\Users\joshs\.paperclip\instances\default\restart.lock'
  if (Test-Path -LiteralPath $liveLockPath) {
    throw 'Case 5 failed: live restart.lock remained after -IfUnhealthyOnly exit.'
  }

  Write-Output "RESTART_LOCKING_TESTS=PASS (5/5 assertions, livePid=$pidAfter unchanged)"
} finally {
  foreach ($p in $procsToCleanup) {
    try {
      if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    } catch {}
  }
  Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}
