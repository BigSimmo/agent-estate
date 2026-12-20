<#
 Runs the real restore drill once and passes its exit code straight back to Task Scheduler.
 No secrets here: keys are injected into the node process by `agentvault run`; the hub token (EDGE_HUB_TOKEN)
 is supplied the same way. Exit codes come from real-drill.mjs: 0 ok, 1 a backup failed to restore, 2 bad
 arguments, 3 the result could not be posted to the hub. 127 = agentvault or node not found.
#>
param(
  [Parameter(Mandatory)][string]$RepoPath,
  [Parameter(Mandatory)][string]$ConfigPath,
  [Parameter(Mandatory)][string]$ReceiptDir,
  [string]$HubUrl = 'https://edge.joshsimpson.me/api/backup-gate'
)
$ErrorActionPreference = 'Stop'
try {
  $script = Join-Path $RepoPath 'pc\scripts\backup-gate\real-drill.mjs'
  if (-not (Test-Path -LiteralPath $script)) { Write-Error "real-drill.mjs not found under $RepoPath"; exit 127 }
  if (-not (Get-Command agentvault -ErrorAction SilentlyContinue)) { Write-Error 'agentvault not found on PATH'; exit 127 }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Error 'node not found on PATH'; exit 127 }
  New-Item -ItemType Directory -Force -Path $ReceiptDir | Out-Null
  $out = Join-Path $ReceiptDir ('real-drill-{0}-{1}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), [guid]::NewGuid().ToString('N'))
} catch {
  Write-Error $_.Exception.Message
  exit 127
}
$ErrorActionPreference = 'Continue'
& agentvault run -- node $script --config $ConfigPath --apply --post $HubUrl --out $out
$code = $LASTEXITCODE   # capture immediately, before anything else can overwrite it
exit $code
