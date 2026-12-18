[CmdletBinding()]
param(
  [ValidateSet('Status', 'Funnel', 'DisableFunnel')]
  [string]$Mode = 'Status',
  [int]$FunnelPort = 10000
)

$ErrorActionPreference = 'Stop'

$PaperclipHome = 'C:\Users\joshs\.paperclip'
$ConfigPath = Join-Path $PaperclipHome 'instances\default\config.json'
$VbsPath = Join-Path $PaperclipHome 'paperclip-launcher.vbs'
$StartPs1 = Join-Path $PaperclipHome 'start-paperclip.ps1'
$TailscaleDns = 'josh.tail24aece.ts.net'
$FunnelConsentUrl = 'https://login.tailscale.com/f/funnel?node=nTipSCJmni11CNTRL'
$ExpectedTailnetBackends = @('127.0.0.1:9119', '127.0.0.1:18889', '127.0.0.1:8642', '127.0.0.1:3100')

function Test-TailscaleFunnelEnabled {
  $raw = & tailscale status --json 2>$null
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) {
    return $false
  }
  $st = $raw | ConvertFrom-Json
  $caps = @()
  if ($st.Self.Capabilities) { $caps += @($st.Self.Capabilities) }
  if ($st.Self.CapMap) { $caps += @($st.Self.CapMap.PSObject.Properties.Name) }
  foreach ($cap in $caps) {
    if ("$cap" -match '(^|/)funnel$') {
      return $true
    }
  }
  return $false
}

function Ensure-PaperclipConfigHardened {
  param([string]$ExtraHostname = '')
  $cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
  $changed = $false
  if (-not $cfg.auth.disableSignUp) {
    $cfg.auth.disableSignUp = $true
    $changed = $true
  }
  if (-not [string]::IsNullOrWhiteSpace($ExtraHostname)) {
    $hostLower = $ExtraHostname.Trim().ToLowerInvariant()
    $existing = @($cfg.server.allowedHostnames | ForEach-Object { "$_".Trim().ToLowerInvariant() })
    if ($existing -notcontains $hostLower) {
      $cfg.server.allowedHostnames = @($cfg.server.allowedHostnames) + @($hostLower)
      $changed = $true
    }
  }
  if ($changed) {
    $json = $cfg | ConvertTo-Json -Depth 12
    [IO.File]::WriteAllText($ConfigPath, $json + "`r`n", [Text.UTF8Encoding]::new($false))
  }
}

function Update-LauncherPublicUrl {
  param([string]$PublicUrl)
  $raw = Get-Content -LiteralPath $VbsPath -Raw
  $lines = $raw -split "`r?`n"
  $newLines = New-Object System.Collections.Generic.List[string]
  $sawPublicUrl = $false
  $sawDisableSignUp = $false
  $sawTrustProxy = $false

  foreach ($line in $lines) {
    if ($line -match '^env\.Item\("PAPERCLIP_PUBLIC_URL"\)\s*=') {
      $newLines.Add("env.Item(""PAPERCLIP_PUBLIC_URL"") = ""$PublicUrl""")
      $sawPublicUrl = $true
    }
    elseif ($line -match '^env\.Item\("PAPERCLIP_AUTH_DISABLE_SIGN_UP"\)\s*=') {
      $newLines.Add('env.Item("PAPERCLIP_AUTH_DISABLE_SIGN_UP") = "true"')
      $sawDisableSignUp = $true
    }
    elseif ($line -match '^env\.Item\("TRUST_PROXY"\)\s*=') {
      $newLines.Add('env.Item("TRUST_PROXY") = "loopback"')
      $sawTrustProxy = $true
    }
    elseif ($line -match '^env\.Item\("BETTER_AUTH_TRUSTED_ORIGINS"\)\s*=\s*"([^"]*)"') {
      $origins = @($Matches[1] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
      if ($origins -notcontains $PublicUrl) {
        $origins += $PublicUrl
      }
      $joined = ($origins | Select-Object -Unique) -join ','
      $newLines.Add("env.Item(""BETTER_AUTH_TRUSTED_ORIGINS"") = ""$joined""")
    }
    else {
      $newLines.Add($line)
    }
  }

  $anchor = 'env.Item("PAPERCLIP_OPEN_ON_LISTEN") = "false"'
  if (-not ($sawPublicUrl -and $sawDisableSignUp -and $sawTrustProxy)) {
    $finalLines = New-Object System.Collections.Generic.List[string]
    foreach ($l in $newLines) {
      $finalLines.Add($l)
      if ($l -eq $anchor) {
        if (-not $sawDisableSignUp) { $finalLines.Add('env.Item("PAPERCLIP_AUTH_DISABLE_SIGN_UP") = "true"') }
        if (-not $sawTrustProxy) { $finalLines.Add('env.Item("TRUST_PROXY") = "loopback"') }
        if (-not $sawPublicUrl) { $finalLines.Add("env.Item(""PAPERCLIP_PUBLIC_URL"") = ""$PublicUrl""") }
      }
    }
    $newLines = $finalLines
  }

  $outText = ($newLines -join "`r`n").TrimEnd("`r", "`n")
  [IO.File]::WriteAllText($VbsPath, $outText, [Text.UTF8Encoding]::new($false))
}

function Invoke-HttpProbe {
  param(
    [string]$Method,
    [string]$Uri,
    [string]$Body = '',
    [string]$ContentType = ''
  )
  try {
    $params = @{ Method = $Method; Uri = $Uri; TimeoutSec = 10; UseBasicParsing = $true }
    if ($Body -ne '') { $params['Body'] = $Body }
    if ($ContentType -ne '') { $params['ContentType'] = $ContentType }
    $resp = Invoke-WebRequest @params
    return [pscustomobject]@{ Status = [int]$resp.StatusCode; Body = $resp.Content; Headers = $resp.Headers }
  }
  catch {
    $r = $_.Exception.Response
    if ($r) {
      $code = [int]$r.StatusCode
      $bodyText = ''
      try {
        $sr = New-Object IO.StreamReader($r.GetResponseStream())
        $bodyText = $sr.ReadToEnd()
        $sr.Dispose()
      } catch {}
      return [pscustomobject]@{ Status = $code; Body = $bodyText; Headers = $r.Headers }
    }
    return [pscustomobject]@{ Status = 0; Body = $_.Exception.Message; Headers = @{} }
  }
}

function Assert-ExistingTailnetRoutesIntact {
  $serveText = (& tailscale serve status 2>&1) -join "`n"
  foreach ($backend in $ExpectedTailnetBackends) {
    if ($serveText -notmatch [regex]::Escape($backend)) {
      throw "Existing tailnet route missing backend $backend in tailscale serve status."
    }
  }
  return $serveText
}

function Verify-RemoteEndpoints {
  param([string]$PublicBaseUrl)
  $localHealth = Invoke-HttpProbe -Method 'GET' -Uri 'http://127.0.0.1:3100/api/health'
  $pubHealth = Invoke-HttpProbe -Method 'GET' -Uri "$PublicBaseUrl/api/health"
  $oauthRes = Invoke-HttpProbe -Method 'GET' -Uri "$PublicBaseUrl/.well-known/oauth-protected-resource"
  $mcpUnauth = Invoke-HttpProbe -Method 'POST' -Uri "$PublicBaseUrl/mcp/paperclip" -Body '{}' -ContentType 'application/json'
  $mcpRunnerUnauth = Invoke-HttpProbe -Method 'POST' -Uri "$PublicBaseUrl/mcp/runner" -Body '{}' -ContentType 'application/json'
  $compUnauth = Invoke-HttpProbe -Method 'GET' -Uri "$PublicBaseUrl/api/companies"
  $signupCheck = Invoke-HttpProbe -Method 'POST' -Uri "$PublicBaseUrl/api/auth/sign-up/email" -Body '{"email":"blocked-probe@example.invalid","password":"BlockedTestPassword123!","name":"Blocked"}' -ContentType 'application/json'

  [void](Assert-ExistingTailnetRoutesIntact)

  $ok = ($localHealth.Status -eq 200) -and
        ($pubHealth.Status -eq 200) -and
        ($oauthRes.Status -eq 200) -and
        ($mcpUnauth.Status -eq 401) -and
        ($mcpRunnerUnauth.Status -eq 401) -and
        ($compUnauth.Status -eq 403) -and
        ($signupCheck.Status -ne 200 -and $signupCheck.Status -ne 0)

  $summary = [ordered]@{
    ok = $ok
    publicBaseUrl = $PublicBaseUrl
    localHealthStatus = $localHealth.Status
    publicHealthStatus = $pubHealth.Status
    oauthProtectedResourceStatus = $oauthRes.Status
    unauthMcpPaperclipStatus = $mcpUnauth.Status
    unauthMcpRunnerStatus = $mcpRunnerUnauth.Status
    unauthCompaniesStatus = $compUnauth.Status
    blockedSignUpStatus = $signupCheck.Status
  }
  $summary | ConvertTo-Json -Depth 4
  if (-not $ok) {
    throw "Remote endpoint verification failed for $PublicBaseUrl"
  }
}

if ($Mode -eq 'Status') {
  $funnelEnabled = Test-TailscaleFunnelEnabled
  $cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
  $vbsText = Get-Content -LiteralPath $VbsPath -Raw
  $publicUrlLine = ($vbsText -split "`r?`n" | Where-Object { $_ -match 'PAPERCLIP_PUBLIC_URL' } | Select-Object -First 1)
  $localHealth = Invoke-HttpProbe -Method 'GET' -Uri 'http://127.0.0.1:3100/api/health'
  $localOauth = Invoke-HttpProbe -Method 'GET' -Uri 'http://127.0.0.1:3100/.well-known/oauth-protected-resource'
  $localMcpUnauth = Invoke-HttpProbe -Method 'POST' -Uri 'http://127.0.0.1:3100/mcp/paperclip' -Body '{}' -ContentType 'application/json'
  $localRunnerUnauth = Invoke-HttpProbe -Method 'POST' -Uri 'http://127.0.0.1:3100/mcp/runner' -Body '{}' -ContentType 'application/json'
  $serveText = (& tailscale serve status 2>&1) -join "`n"
  $funnelText = (& tailscale funnel status 2>&1) -join "`n"

  [ordered]@{
    tailscaleFunnelCapability = if ($funnelEnabled) { 'enabled' } else { 'disabled' }
    funnelConsentUrl = if ($funnelEnabled) { $null } else { $FunnelConsentUrl }
    authDisableSignUp = [bool]$cfg.auth.disableSignUp
    allowedHostnames = @($cfg.server.allowedHostnames)
    launcherPublicUrlLine = $publicUrlLine
    localHealthStatus = $localHealth.Status
    localOauthProtectedResourceStatus = $localOauth.Status
    localMcpPaperclipUnauthStatus = $localMcpUnauth.Status
    localMcpRunnerUnauthStatus = $localRunnerUnauth.Status
    tailscaleServeStatus = $serveText.Trim()
    tailscaleFunnelStatus = $funnelText.Trim()
  } | ConvertTo-Json -Depth 6
  exit 0
}

if ($Mode -eq 'Funnel') {
  if (-not (Test-TailscaleFunnelEnabled)) {
    Write-Output "Tailscale Funnel is currently DISABLED on this tailnet."
    Write-Output "Josh-only 1-click enable URL: $FunnelConsentUrl"
    Write-Output "After enabling Funnel in your browser, re-run: enable-remote-access.ps1 -Mode Funnel"
    exit 2
  }
  Ensure-PaperclipConfigHardened
  & tailscale funnel --bg --https=$FunnelPort http://127.0.0.1:3100
  if ($LASTEXITCODE -ne 0) {
    throw "tailscale funnel failed with exit code $LASTEXITCODE"
  }
  $publicUrl = "https://${TailscaleDns}:${FunnelPort}"
  Update-LauncherPublicUrl -PublicUrl $publicUrl
  & powershell -NoProfile -ExecutionPolicy Bypass -File $StartPs1
  if ($LASTEXITCODE -ne 0) { throw "Failed to restart Paperclip after enabling Funnel" }
  Verify-RemoteEndpoints -PublicBaseUrl $publicUrl
  exit 0
}

if ($Mode -eq 'DisableFunnel') {
  & tailscale funnel --https=$FunnelPort off
  Update-LauncherPublicUrl -PublicUrl "https://${TailscaleDns}:3100"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $StartPs1
  if ($LASTEXITCODE -ne 0) { throw "Failed to restart Paperclip after disabling Funnel" }
  [void](Assert-ExistingTailnetRoutesIntact)
  Write-Output "Tailscale Funnel port $FunnelPort disabled; Paperclip reverted to tailnet-only https://${TailscaleDns}:3100."
  exit 0
}
