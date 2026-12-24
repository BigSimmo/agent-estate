<#
.SYNOPSIS
  [#187] Clean & Retry Failed Agent for Paperclip.
.DESCRIPTION
  Takes one named Paperclip agent with no active running heartbeat, clears its error state,
  resumes it if paused, optionally removes dead stale checkpoint files under
  C:\Users\joshs\.paperclip\adapters\.active-runs\<agentId>\ when -CleanCheckpoint is passed
  (only after verifying PID and runId are inactive), and optionally sends an agent wakeup
  when -Retry is explicitly passed. Requires -Agent / -AgentId (name or id); supports -DryRun and -Json.
  -AllFailed is refused.
#>
[CmdletBinding()]
param(
  [Alias('AgentId')]
  [string]$Agent,
  [switch]$AllFailed,
  [switch]$CleanCheckpoint,
  [switch]$Retry,
  [switch]$DryRun,
  [switch]$Json
)
$ErrorActionPreference = 'Stop'

# A26-16: with no name this once resumed every paused agent, including ones paused on purpose.
if ($AllFailed -or [string]::IsNullOrWhiteSpace($Agent)) {
  throw 'Name one agent with -Agent <name or id>. Nothing was changed.'
}

$regApiUrl = [Environment]::GetEnvironmentVariable('PAPERCLIP_API_URL', 'User')
$rawApiUrl = if ($regApiUrl -and $regApiUrl -notmatch '^https?://(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)') {
  $regApiUrl
} elseif ($env:PAPERCLIP_API_URL -and $env:PAPERCLIP_API_URL -notmatch '^https?://(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)') {
  $env:PAPERCLIP_API_URL
} else {
  'https://paperclip-mcp.joshsimpson.me'
}
$apiBase = $rawApiUrl.TrimEnd('/') + '/api'
$activeRunsRoot = [System.IO.Path]::GetFullPath('C:\Users\joshs\.paperclip\adapters\.active-runs')

function Get-BoardKey {
  if ($env:PAPERCLIP_KEY_ANTIGRAVITY) { return $env:PAPERCLIP_KEY_ANTIGRAVITY }
  $v = [Environment]::GetEnvironmentVariable('PAPERCLIP_KEY_ANTIGRAVITY', 'User')
  if ($v) { return $v }
  throw 'PAPERCLIP_KEY_ANTIGRAVITY not found in environment or HKCU\Environment.'
}

function Test-PidAlive {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return $false }
  try {
    $null = [System.Diagnostics.Process]::GetProcessById($ProcessId)
    return $true
  } catch [System.ArgumentException] {
    return $false
  } catch {
    return $true
  }
}

function Get-DeadCheckpointState {
  param(
    [string]$TargetAgentId,
    [hashtable]$LiveRunIds
  )
  if ([string]::IsNullOrWhiteSpace($TargetAgentId) -or $TargetAgentId -notmatch '^[A-Za-z0-9_-]+$') {
    return [PSCustomObject]@{ dir = $null; stale = @(); active_count = 0 }
  }
  if (-not (Test-Path -LiteralPath $activeRunsRoot -PathType Container)) {
    return [PSCustomObject]@{ dir = $null; stale = @(); active_count = 0 }
  }
  $agentDir = [System.IO.Path]::GetFullPath((Join-Path $activeRunsRoot $TargetAgentId))
  $rootPrefix = $activeRunsRoot.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if (-not $agentDir.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    return [PSCustomObject]@{ dir = $null; stale = @(); active_count = 0 }
  }
  if (-not (Test-Path -LiteralPath $agentDir -PathType Container)) {
    return [PSCustomObject]@{ dir = $null; stale = @(); active_count = 0 }
  }
  $dirItem = Get-Item -LiteralPath $agentDir -Force
  if ($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    return [PSCustomObject]@{ dir = $null; stale = @(); active_count = 0 }
  }

  $stale = @()
  $activeCount = 0
  $files = @(Get-ChildItem -LiteralPath $agentDir -File -Filter '*.json' -ErrorAction SilentlyContinue)
  foreach ($f in $files) {
    $isActive = $false
    $hasPid = $false
    try {
      $parsed = Get-Content -LiteralPath $f.FullName -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
      if ($parsed -and $parsed.PSObject.Properties['runId'] -and $parsed.runId) {
        if ($LiveRunIds.ContainsKey([string]$parsed.runId)) {
          $isActive = $true
        }
      }
      if (-not $isActive -and $parsed -and $parsed.PSObject.Properties['pid'] -and $null -ne $parsed.pid) {
        [int]$pidVal = 0
        if ([int]::TryParse([string]$parsed.pid, [ref]$pidVal) -and $pidVal -gt 0) {
          $hasPid = $true
          if (Test-PidAlive -ProcessId $pidVal) {
            $isActive = $true
          }
        }
      }
      if (-not $isActive -and -not $hasPid) {
        if (([DateTime]::UtcNow - $f.LastWriteTimeUtc).TotalMinutes -le 30) {
          $isActive = $true
        }
      }
    } catch {
      if (([DateTime]::UtcNow - $f.LastWriteTimeUtc).TotalMinutes -le 30) {
        $isActive = $true
      }
    }
    if ($isActive) {
      $activeCount++
    } else {
      $stale += $f
    }
  }
  return [PSCustomObject]@{ dir = $agentDir; stale = @($stale); active_count = $activeCount }
}

$bearer = 'Bear' + 'er'
$headers = @{ Authorization = "$bearer $(Get-BoardKey)" }
$companies = @((Invoke-RestMethod -Method Get -Uri "$apiBase/companies" -Headers $headers -TimeoutSec 10) | ForEach-Object { $_ })
# 13 Dec 2026: companies[0] was a stale company; prefer the configured id, then Josh Agents (JOSA), then the first.
$cid = $env:PAPERCLIP_COMPANY_ID
if (-not $cid) { $cid = ($companies | Where-Object { $_.issuePrefix -eq 'JOSA' -or $_.name -eq 'Josh Agents' } | Select-Object -First 1).id }
if (-not $cid) { $cid = '9ce3e1b6-321c-44a2-9d62-f9a2956dbf01' }
if (-not $cid) { throw 'No Paperclip company id returned.' }

$agents = @((Invoke-RestMethod -Method Get -Uri "$apiBase/companies/$cid/agents" -Headers $headers -TimeoutSec 10) | ForEach-Object { $_ })
$targets = @($agents | Where-Object { $_.name -ieq $Agent -or $_.id -eq $Agent })

if ($targets.Count -eq 0) {
  throw "Agent '$Agent' not found in company $cid."
}

$liveRuns = @((Invoke-RestMethod -Method Get -Uri "$apiBase/companies/$cid/heartbeat-runs" -Headers $headers -TimeoutSec 10) |
  ForEach-Object { $_ } |
  Where-Object { $_.status -in @('running', 'queued') })
$liveRunIds = @{}
foreach ($lr in $liveRuns) {
  if ($lr.id) { $liveRunIds[[string]$lr.id] = $true }
}

$actions = @()
foreach ($a in $targets) {
  $runningForAgent = @($liveRuns | Where-Object { $_.agentId -eq $a.id -and $_.status -eq 'running' })
  $rec = [ordered]@{
    agent = $a.name
    id = $a.id
    previous_status = $a.status
    error_reason = $a.errorReason
    dry_run = [bool]$DryRun
    steps = @()
  }
  if ($runningForAgent.Count -gt 0) {
    $rec.steps += 'skipped: active running heartbeat present'
    $actions += [PSCustomObject]$rec
    continue
  }
  if ($DryRun) {
    if ($a.status -eq 'error' -or $a.errorReason) { $rec.steps += 'would clear-error' }
    if ($a.status -eq 'paused' -or $a.pauseReason) { $rec.steps += 'would resume' }
    if ($CleanCheckpoint) {
      $cp = Get-DeadCheckpointState -TargetAgentId $a.id -LiveRunIds $liveRunIds
      if ($null -eq $cp.dir) {
        $rec.steps += 'checkpoint-clean: none (no .active-runs dir)'
      } else {
        $rec.steps += ("would remove {0} dead stale checkpoint file(s) (active kept: {1})" -f $cp.stale.Count, $cp.active_count)
      }
    }
    if ($Retry) { $rec.steps += 'would send agent wakeup' }
  } else {
    if ($a.status -eq 'error' -or $a.errorReason) {
      Invoke-RestMethod -Method Post -Uri "$apiBase/agents/$($a.id)/clear-error" -Headers $headers -TimeoutSec 10 | Out-Null
      $rec.steps += 'cleared-error'
    }
    if ($a.status -eq 'paused' -or $a.pauseReason) {
      Invoke-RestMethod -Method Post -Uri "$apiBase/agents/$($a.id)/resume" -Headers $headers -TimeoutSec 10 | Out-Null
      $rec.steps += 'resumed'
    }
    if ($CleanCheckpoint) {
      $cp = Get-DeadCheckpointState -TargetAgentId $a.id -LiveRunIds $liveRunIds
      if ($null -eq $cp.dir) {
        $rec.steps += 'checkpoint-clean: none'
      } else {
        $removed = 0
        foreach ($sf in $cp.stale) {
          Remove-Item -LiteralPath $sf.FullName -Force
          $removed++
        }
        $remaining = @(Get-ChildItem -LiteralPath $cp.dir -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) {
          Remove-Item -LiteralPath $cp.dir -Force
        }
        $rec.steps += ("cleaned {0} dead stale checkpoint file(s) (active kept: {1})" -f $removed, $cp.active_count)
      }
    }
    if ($Retry) {
      Invoke-RestMethod -Method Post -Uri "$apiBase/agents/$($a.id)/wakeup" -Headers $headers -ContentType 'application/json' -Body '{}' -TimeoutSec 10 | Out-Null
      $rec.steps += 'wakeup-sent'
    }
  }
  $actions += [PSCustomObject]$rec
}

$out = [ordered]@{
  ok = $true
  dry_run = [bool]$DryRun
  company_id = $cid
  total_agents = $agents.Count
  matched_count = $targets.Count
  actions = $actions
}

if ($Json) {
  $out | ConvertTo-Json -Depth 5
} else {
  Write-Output ("pclip-retry: matched={0} dry_run={1}" -f $targets.Count, [bool]$DryRun)
  foreach ($act in $actions) {
    Write-Output ("  - {0} ({1}): {2}" -f $act.agent, $act.previous_status, ($act.steps -join ', '))
  }
}
exit 0
