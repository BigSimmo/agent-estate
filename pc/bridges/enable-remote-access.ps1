# Status and rollback only. Public ingress needs a separately reviewed, authenticated guard route.
[CmdletBinding()]
param(
  [ValidateSet('Status', 'DisableFunnel')]
  [string]$Mode = 'Status',
  [ValidateRange(1,65535)]
  [int]$FunnelPort = 10000
)

$ErrorActionPreference = 'Stop'

$PaperclipHome = Join-Path $HOME '.paperclip'
$ConfigPath = Join-Path $PaperclipHome 'instances\default\config.json'
$VbsPath = Join-Path $PaperclipHome 'paperclip-launcher.vbs'
$StartPs1 = Join-Path $PaperclipHome 'start-paperclip.ps1'
$CloudflaredExe = Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'
$CloudflaredCert = Join-Path $HOME '.cloudflared\cert.pem'
$ExpectedTailnetBackends = @('127.0.0.1:9119', '127.0.0.1:18889', '127.0.0.1:8642', '127.0.0.1:3100')

function Test-TailscaleFunnelEnabled {
  $raw = & tailscale status --json 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $raw) {
    return $null
  }
  $st = ($raw -join "`n") | ConvertFrom-Json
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

if ($Mode -eq 'Status') {
  $funnelEnabled = Test-TailscaleFunnelEnabled
  $cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
  $localHealth = Invoke-HttpProbe -Method 'GET' -Uri 'http://127.0.0.1:3100/api/health'
  $localOauth = Invoke-HttpProbe -Method 'GET' -Uri 'http://127.0.0.1:3100/.well-known/oauth-protected-resource'
  $localMcpUnauth = Invoke-HttpProbe -Method 'POST' -Uri 'http://127.0.0.1:3100/mcp/paperclip' -Body '{}' -ContentType 'application/json'
  $localRunnerUnauth = Invoke-HttpProbe -Method 'POST' -Uri 'http://127.0.0.1:3100/mcp/runner' -Body '{}' -ContentType 'application/json'
  [ordered]@{
    tailscaleFunnelCapability = if ($null -eq $funnelEnabled) { 'unknown' } elseif ($funnelEnabled) { 'enabled' } else { 'disabled' }
    cloudflaredExePresent = (Test-Path -LiteralPath $CloudflaredExe)
    cloudflaredCertPresent = (Test-Path -LiteralPath $CloudflaredCert)
    authDisableSignUp = [bool]$cfg.auth.disableSignUp
    localHealthStatus = $localHealth.Status
    localOauthProtectedResourceStatus = $localOauth.Status
    localMcpPaperclipUnauthStatus = $localMcpUnauth.Status
    localMcpRunnerUnauthStatus = $localRunnerUnauth.Status
  } | ConvertTo-Json -Depth 6
  exit 0
}

if ($Mode -eq 'DisableFunnel') {
  & tailscale funnel --https=$FunnelPort off
  if ($LASTEXITCODE -ne 0) { throw 'Could not disable Funnel.' }
  $raw = & tailscale status --json
  if ($LASTEXITCODE -ne 0) { throw 'Tailnet DNS unavailable.' }
  $TailscaleDns = (($raw -join "`n" | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
  if ($TailscaleDns -notmatch '^[a-z0-9.-]+\.ts\.net$') { throw 'Invalid tailnet DNS name.' }
  Update-LauncherPublicUrl -PublicUrl "https://${TailscaleDns}:3100"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $StartPs1
  if ($LASTEXITCODE -ne 0) { throw "Failed to restart Paperclip after disabling Funnel" }
  [void](Assert-ExistingTailnetRoutesIntact)
  Write-Output 'Funnel disabled on selected port. Verify other routes separately.'
  exit 0
}
