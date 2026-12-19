# Codex API lane spend guard wrapper (josh 20 Dec 2026, US$200 cap). Hourly scheduled task + -Init once.
# Reads the read-only OpenAI admin key from Windows CredMan (target paperclip/openai-admin-spend-guard,
# stored from 1Password "OpenAI Admin key - spend guard (read-only)" via agentvault) into this process only,
# runs the guard, alerts through notify-josh.ps1. No value is printed or written to disk.
param([switch]$Init)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pcControl = 'C:\Users\joshs\AppData\Local\hermes\pc-control'
. (Join-Path $here 'credman-token.ps1')
$log = Join-Path $env:USERPROFILE '.paperclip\codex-api-spend-guard.log'
function Log([string]$m) { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date).ToString('s'), $m) }
$rc = 1; $out = ''
try {
  $env:OPENAI_ADMIN_KEY = Read-CredManToken 'paperclip/openai-admin-spend-guard'
  $pyArgs = @((Join-Path $here 'codex_api_spend_guard.py'))
  if ($Init) { $pyArgs += '--init' }
  $out = (& python @pyArgs 2>&1 | Out-String).Trim()
  $rc = $LASTEXITCODE
  Log "rc=$rc $out"
  Write-Output $out
} catch {
  Log "rc=1 wrapper_error $($_.Exception.Message)"
  Write-Output "ERROR wrapper: $($_.Exception.Message)"
} finally {
  Remove-Item Env:OPENAI_ADMIN_KEY -ErrorAction SilentlyContinue
}
$notify = Join-Path $pcControl 'notify-josh.ps1'
if ($rc -eq 20) {
  & $notify "RED: OpenAI API spend reached the US`$200 cap ($out). Paperclip codex and hermes-cloud API runs are blocked until josh decides." | Out-Null
  if (Test-Path (Join-Path $env:USERPROFILE '.paperclip\hermes-api-lane.on')) {
    $rv = ''; $rvRc = 1
    try {
      $ErrorActionPreference = 'Continue'
      $rv = (& ssh hermes-cloud /opt/data/bin/hermes-api-lane-revert.sh 2>&1 | Out-String).Trim()
      $rvRc = $LASTEXITCODE
    } catch { $rv = "ssh error: $($_.Exception.Message)"; $rvRc = 1 }
    Log "hermes_api_revert rc=$rvRc $rv"
    if ($rvRc -eq 0) {
      & $notify "RED: Hermes Cloud model set back to the ChatGPT plan ($rv). A graceful gateway restart applies it." | Out-Null
    } else {
      & $notify "RED: Hermes Cloud revert to the ChatGPT plan FAILED (rc=$rvRc). Paperclip hermes-cloud runs are blocked, but Hermes Cloud may still use API credits. Restore config.yaml.bak-20261220-pre-api by hand." | Out-Null
    }
  }
}
elseif ($rc -eq 10) {
  $flag = Join-Path $env:USERPROFILE '.paperclip\codex-api-spend-warned.flag'
  if (-not (Test-Path $flag)) { & $notify "AMBER: Codex API lane spend near the US`$200 cap ($out)." | Out-Null; New-Item -ItemType File $flag -Force | Out-Null }
}
elseif ($rc -ne 0) { & $notify "AMBER: Codex API spend guard could not read spend; the lane blocks itself after 3 h without a fresh read." | Out-Null }
exit $rc
