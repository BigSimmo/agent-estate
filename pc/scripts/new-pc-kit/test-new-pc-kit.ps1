Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script = Join-Path $PSScriptRoot 'New-PcKit.ps1'
$manifest = Join-Path $PSScriptRoot 'manifest.example.json'

# 1. PowerShell parse check
$errors = $null
[System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$errors) | Out-Null
if ($errors -and $errors.Count -gt 0) {
  throw "Parse error: $($errors[0].Message)"
}

# 2. Zero secret / private host / destructive command patterns
$rawScript = Get-Content -LiteralPath $script -Raw
$rawManifest = Get-Content -LiteralPath $manifest -Raw
foreach ($blob in @($rawScript, $rawManifest)) {
  if ($blob -match 'sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|pcp_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{30,}|joshsimpson\.me|joshsimpson@|\b\d{8,}\b') {
    throw 'Sensitive literal or private host found in new-pc-kit!'
  }
}
if ($rawScript -match 'Remove-Item|Format-Volume|Clear-Disk|DROP\s+TABLE|rm\s+-rf') {
  throw 'Destructive command found in New-PcKit.ps1!'
}

# 3. Synthetic manifest dry-run test (idempotent, exit 0, changes nothing)
$tmp = Join-Path $env:TEMP "new-pc-kit-test-$([guid]::NewGuid().ToString('N').Substring(0,8))"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  $synManifest = Join-Path $tmp 'manifest.json'
  @{
    schema = 'new-pc-kit/v1'
    signIns = @('1Password Desktop')
    wingetPackages = @(@{ id = 'NonExistent.SyntheticPkg'; purpose = 'test' })
    repositories = @(@{ name = 'syn-repo'; remote = 'https://example.invalid/repo.git'; branch = 'main'; target = (Join-Path $tmp 'syn-repo') })
    configDirectories = @(@{ name = 'syn-cfg'; target = (Join-Path $tmp 'syn-cfg'); source = 'bundle' })
    scheduledTaskGroups = @(@{ group = 'syn'; tasks = @('NonExistent_Synthetic_Task'); source = 'xml' })
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $synManifest -Encoding UTF8

  $out1 = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $synManifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($out1.mode -ne 'dry-run') { throw "Expected dry-run mode, got $($out1.mode)" }
  if ($out1.pendingOwner -ne 1) { throw "Expected 1 pendingOwner, got $($out1.pendingOwner)" }
  if ($out1.failed -ne 0) { throw "Expected 0 failed, got $($out1.failed)" }
  if (Test-Path -LiteralPath (Join-Path $tmp 'syn-repo')) { throw 'Dry-run created syn-repo!' }

  # Idempotent second run produces identical counts
  $out2 = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $synManifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($out1.totalSteps -ne $out2.totalSteps -or $out1.planned -ne $out2.planned) {
    throw 'Dry-run is not idempotent!'
  }

  # Real example manifest parses & dry-runs cleanly (counts only; SkipSystemProbe avoids slow winget under load)
  $realOut = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $manifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($realOut.mode -ne 'dry-run' -or $realOut.failed -ne 0) {
    throw "Example manifest dry-run failed: mode=$($realOut.mode) failed=$($realOut.failed)"
  }
  Write-Output ("PASS synthetic_steps={0} real_steps={1} real_ok={2} real_planned={3} real_pending_owner={4}" -f $out1.totalSteps, $realOut.totalSteps, $realOut.ok, $realOut.planned, $realOut.pendingOwner)
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
