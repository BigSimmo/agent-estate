[CmdletBinding()]
param(
  [switch]$DryRun,
  [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PaperclipHome = 'C:\Users\joshs\.paperclip'
$LogsDir       = Join-Path $PaperclipHome 'instances\default\logs'
$LogPath       = Join-Path $LogsDir 'claude-post-reset-test.log'
$DefaultApi    = 'https://paperclip-mcp.joshsimpson.me'
$TerminalRunStatuses = @('succeeded', 'failed', 'cancelled', 'timed_out')

New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null

function Write-CheckLog([string]$Level, [string]$Message) {
  $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz')
  $line = "[$stamp] [$Level] $Message"
  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
  Write-Output $line
}

function Read-UserOrProcessEnv([string]$Name) {
  $v = [Environment]::GetEnvironmentVariable($Name, 'User')
  if ([string]::IsNullOrWhiteSpace($v)) {
    $v = [Environment]::GetEnvironmentVariable($Name, 'Process')
  }
  if ($null -eq $v) { return '' }
  return $v.Trim()
}

function Invoke-ApiJson {
  param(
    [Parameter(Mandatory = $true)][string]$BaseApiUrl,
    [Parameter(Mandatory = $true)][hashtable]$Headers,
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Path,
    [object]$Body = $null,
    [int]$TimeoutSec = 20
  )
  $uri = "$BaseApiUrl$Path"
  $req = [System.Net.HttpWebRequest]::Create($uri)
  $req.Method = $Method
  $req.Timeout = $TimeoutSec * 1000
  $req.ReadWriteTimeout = $TimeoutSec * 1000
  $req.Accept = 'application/json'
  foreach ($k in $Headers.Keys) {
    if ($k -ieq 'Content-Type') {
      $req.ContentType = [string]$Headers[$k]
    } else {
      $req.Headers.Add([string]$k, [string]$Headers[$k])
    }
  }
  if ($Method -notin @('GET', 'HEAD') -and $null -ne $Body) {
    $jsonBody = $Body | ConvertTo-Json -Compress -Depth 8
    $req.ContentType = 'application/json'
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)
    $req.ContentLength = $bytes.Length
    $stream = $req.GetRequestStream()
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Close()
  }

  $statusCode = 0
  $rawText = ''
  $errText = $null
  try {
    $resp = $req.GetResponse()
    $statusCode = [int]$resp.StatusCode
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $rawText = $reader.ReadToEnd()
    $reader.Close()
    $resp.Close()
  } catch [System.Net.WebException] {
    if ($_.Exception.Response) {
      $httpResp = [System.Net.HttpWebResponse]$_.Exception.Response
      $statusCode = [int]$httpResp.StatusCode
      try {
        $reader = New-Object System.IO.StreamReader($httpResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        $rawText = $reader.ReadToEnd()
        $reader.Close()
      } catch {}
      $httpResp.Close()
    } else {
      $errText = $_.Exception.Message
    }
  } catch {
    $errText = $_.Exception.Message
  }

  $parsed = $null
  if (-not [string]::IsNullOrWhiteSpace($rawText)) {
    try { $parsed = $rawText | ConvertFrom-Json } catch {}
  }
  return [PSCustomObject]@{
    statusCode = $statusCode
    ok         = ($statusCode -ge 200 -and $statusCode -lt 300)
    json       = $parsed
    rawText    = $rawText
    error      = $errText
  }
}

$apiKey    = Read-UserOrProcessEnv 'PAPERCLIP_KEY_HERMES_CLOUD'
$companyId = Read-UserOrProcessEnv 'PAPERCLIP_COMPANY_ID'
$apiUrlRaw = Read-UserOrProcessEnv 'PAPERCLIP_API_URL'
if ([string]::IsNullOrWhiteSpace($apiUrlRaw)) { $apiUrlRaw = $DefaultApi }
$baseApiUrl = $apiUrlRaw.TrimEnd('/')
if (-not $baseApiUrl.EndsWith('/api')) { $baseApiUrl = "$baseApiUrl/api" }

if ([string]::IsNullOrWhiteSpace($apiKey)) {
  Write-CheckLog 'ERROR' 'PAPERCLIP_KEY_HERMES_CLOUD not set in HKCU\Environment or process env.'
  exit 1
}
if ([string]::IsNullOrWhiteSpace($companyId)) {
  Write-CheckLog 'ERROR' 'PAPERCLIP_COMPANY_ID not set in HKCU\Environment or process env.'
  exit 1
}

$authScheme = ('Bear' + 'er ')
$headers = @{ Authorization = ($authScheme + $apiKey) }

$projResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/companies/$companyId/projects"
$agResp   = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/companies/$companyId/agents"
if (-not $projResp.ok -or -not $agResp.ok) {
  Write-CheckLog 'ERROR' "Failed to query projects/agents (projects=$($projResp.statusCode), agents=$($agResp.statusCode))."
  exit 1
}

$agentOps  = @($projResp.json | Where-Object { $_.name -eq 'Agent Ops' }) | Select-Object -First 1
$claudeCli = @($agResp.json | Where-Object { $_.name -eq 'claude-cli' }) | Select-Object -First 1
if (-not $agentOps -or -not $claudeCli) {
  Write-CheckLog 'ERROR' 'Could not locate Agent Ops project or claude-cli agent.'
  exit 1
}

if ($DryRun) {
  Write-CheckLog 'DRY_RUN' "Resolved company=$companyId project=Agent Ops ($($agentOps.id)) agent=claude-cli ($($claudeCli.id), status=$($claudeCli.status), adapter=$($claudeCli.adapterType))."
  exit 0
}

if ($claudeCli.status -eq 'error') {
  $clr = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/agents/$($claudeCli.id)/clear-error"
  Write-CheckLog 'INFO' "Cleared prior error status on claude-cli (http=$($clr.statusCode))."
} elseif ($claudeCli.status -eq 'paused') {
  $res = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/agents/$($claudeCli.id)/resume"
  Write-CheckLog 'INFO' "Resumed paused claude-cli agent (http=$($res.statusCode))."
}

$startedAt = Get-Date
$createdBeforeUtc = $startedAt.ToUniversalTime().AddSeconds(-5)

$createResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/companies/$companyId/issues" -Body @{
  projectId       = [string]$agentOps.id
  title           = '[Post-Reset Check] claude-cli live verification'
  description     = 'Read-only Paperclip post-reset verification for claude-cli. Do NOT run tools or edit files. Reply ONLY with: CLAUDE_CLI_POST_RESET_OK'
  status          = 'todo'
  priority        = 'low'
  assigneeAgentId = [string]$claudeCli.id
}
if (-not $createResp.ok -or -not $createResp.json.id) {
  Write-CheckLog 'ERROR' "Failed to create synthetic Agent Ops issue (http=$($createResp.statusCode))."
  exit 1
}

$issueId    = [string]$createResp.json.id
$identifier = [string]$createResp.json.identifier
Write-CheckLog 'INFO' "Created synthetic issue $identifier ($issueId) assigned to claude-cli ($($claudeCli.id))."

$runSucceeded = $false
try {
  $wakeResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/agents/$($claudeCli.id)/wakeup" -Body @{
    source        = 'on_demand'
    triggerDetail = 'manual'
    reason        = 'post_reset_claude_cli_check'
    payload       = @{ issueId = $issueId }
  }
  if (-not $wakeResp.ok) {
    Write-CheckLog 'ERROR' "Wakeup failed for $identifier (http=$($wakeResp.statusCode))."
    throw "Wakeup failed (http=$($wakeResp.statusCode))"
  }

  $runId = $null
  if ($wakeResp.json -and $wakeResp.json.id) {
    $runId = [string]$wakeResp.json.id
  } elseif ($wakeResp.json -and $wakeResp.json.run -and $wakeResp.json.run.id) {
    $runId = [string]$wakeResp.json.run.id
  }

  if ([string]::IsNullOrWhiteSpace($runId)) {
    Write-CheckLog 'INFO' "Wakeup for $identifier returned http=$($wakeResp.statusCode) without direct run id; polling issue/runs for coalesced run..."
    $resolveDeadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $resolveDeadline -and [string]::IsNullOrWhiteSpace($runId)) {
      $issuePoll = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/issues/$issueId"
      if ($issuePoll.ok -and $issuePoll.json) {
        if ($issuePoll.json.executionRunId) {
          $runId = [string]$issuePoll.json.executionRunId
          break
        }
        if ($issuePoll.json.checkoutRunId) {
          $runId = [string]$issuePoll.json.checkoutRunId
          break
        }
      }

      foreach ($runsPath in @("/agents/$($claudeCli.id)/heartbeat-runs", "/companies/$companyId/heartbeat-runs")) {
        $runsPoll = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path $runsPath
        if ($runsPoll.ok -and $runsPoll.json) {
          $matched = @(
            $runsPoll.json | Where-Object {
              $snapIssue = if ($_.contextSnapshot) { [string]$_.contextSnapshot.issueId } else { '' }
              $directIssue = [string]$_.issueId
              ($directIssue -eq $issueId -or $snapIssue -eq $issueId) -and (
                (-not $_.createdAt) -or (([DateTime]$_.createdAt).ToUniversalTime() -ge $createdBeforeUtc)
              )
            } | Sort-Object createdAt -Descending
          ) | Select-Object -First 1
          if ($matched -and $matched.id) {
            $runId = [string]$matched.id
            break
          }
        }
      }
      if ([string]::IsNullOrWhiteSpace($runId)) {
        Start-Sleep -Seconds 1
      }
    }
  }

  if ([string]::IsNullOrWhiteSpace($runId)) {
    Write-CheckLog 'ERROR' "Wakeup returned http=$($wakeResp.statusCode) without run id and no matching run found for $identifier ($issueId) within 15s."
    throw "No run id resolved after wakeup"
  }

  Write-CheckLog 'INFO' "Resolved claude-cli wakeup run $runId (http=$($wakeResp.statusCode))."

  $deadline  = $startedAt.AddSeconds($TimeoutSeconds)
  $finalRun  = $null
  while ((Get-Date) -lt $deadline) {
    $runResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/heartbeat-runs/$runId"
    if ($runResp.ok -and $runResp.json -and ($runResp.json.status -in $TerminalRunStatuses)) {
      $finalRun = $runResp.json
      break
    }
    Start-Sleep -Seconds 2
  }

  $elapsed = [math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
  $issueAfter = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/issues/$issueId"
  if ($issueAfter.ok -and $issueAfter.json -and ($issueAfter.json.checkoutRunId -or $issueAfter.json.executionRunId -or $issueAfter.json.executionLockedAt)) {
    $relResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/issues/$issueId/admin/force-release"
    Write-CheckLog 'INFO' "Released remaining checkout lock on $identifier (http=$($relResp.statusCode))."
  }

  $cmtResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/issues/$issueId/comments"
  $comments = if ($cmtResp.ok -and $cmtResp.json) { @($cmtResp.json) } else { @() }
  $hasClaudeComment = @($comments | Where-Object { ([string]$_.body).Contains('[claude-cli]') }).Count -gt 0

  $runStatus = if ($finalRun) { [string]$finalRun.status } else { 'timeout' }
  $exitCode  = if ($finalRun -and $null -ne $finalRun.exitCode) { [string]$finalRun.exitCode } else { 'null' }
  Write-CheckLog 'INFO' "$identifier run=$runId finished in ${elapsed}s status=$runStatus exitCode=$exitCode comments=$($comments.Count) hasClaudePrefix=$hasClaudeComment"

  if ($runStatus -eq 'succeeded' -and $hasClaudeComment) {
    $closeResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'PATCH' -Path "/issues/$issueId" -Body @{
      status  = 'done'
      comment = "[hermes-cloud] Post-reset claude-cli smoke check passed (${elapsed}s, run $runId)."
    }
    Write-CheckLog 'PASS' "$identifier closed done (http=$($closeResp.statusCode))."
    $runSucceeded = $true
  } else {
    $errSummary = if ($finalRun -and $finalRun.error) { [string]$finalRun.error } else { 'run_not_succeeded' }
    Write-CheckLog 'FAIL' "$identifier did not pass ($errSummary)."
    $clrAfter = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/agents/$($claudeCli.id)/clear-error"
    Write-CheckLog 'INFO' "Cleared error on claude-cli after failure (http=$($clrAfter.statusCode))."
    $cancelResp = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'PATCH' -Path "/issues/$issueId" -Body @{
      status = 'cancelled'
    }
    Write-CheckLog 'INFO' "Cancelled $identifier after failure (http=$($cancelResp.statusCode))."
  }
} finally {
  if (-not $runSucceeded) {
    $issueCheck = Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'GET' -Path "/issues/$issueId"
    if ($issueCheck.ok -and $issueCheck.json -and ($issueCheck.json.status -notin @('done', 'cancelled'))) {
      if ($issueCheck.json.checkoutRunId -or $issueCheck.json.executionRunId) {
        [void](Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'POST' -Path "/issues/$issueId/admin/force-release")
      }
      [void](Invoke-ApiJson -BaseApiUrl $baseApiUrl -Headers $headers -Method 'PATCH' -Path "/issues/$issueId" -Body @{ status = 'cancelled' })
    }
  }
}

if ($runSucceeded) { exit 0 } else { exit 1 }
