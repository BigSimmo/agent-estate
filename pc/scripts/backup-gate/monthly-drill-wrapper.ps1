<#
 Runs the monthly real restore drill once and passes its exit code straight back to Task Scheduler.
 No secrets here: drill-via-agentvault.mjs asks agentvault to inject each key into one child process. Which vault items,
 folders and launcher to use is read from -ConfigPath, a file on this PC that is not in the repo.
 Posting to the hub is OFF unless -Post is given.
 Exit codes: 0 ok, 1 a backup failed to restore or clean-up is incomplete, 2 bad arguments or config, 3 the result
 could not be posted to the hub, 127 = script or node not found.
#>
param(
  [Parameter(Mandatory)][string]$RepoPath,
  [Parameter(Mandatory)][string]$ConfigPath,
  [Parameter(Mandatory)][string]$ReceiptDir,
  [switch]$Post,
  [string]$HubUrl = 'https://edge.joshsimpson.me/api/backup-gate'
)
$ErrorActionPreference = 'Stop'
try {
  $script = Join-Path $RepoPath 'pc\scripts\backup-gate\drill-via-agentvault.mjs'
  if (-not (Test-Path -LiteralPath $script)) { [Console]::Error.WriteLine("drill-via-agentvault.mjs not found under $RepoPath"); exit 127 }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('node not found on PATH'); exit 127 }
  New-Item -ItemType Directory -Force -Path $ReceiptDir | Out-Null
  $out = Join-Path $ReceiptDir ('real-drill-{0}-{1}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), [guid]::NewGuid().ToString('N'))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 127
}
$nodeArgs = @($script, '--config', $ConfigPath, '--out', $out)
if ($Post) { $nodeArgs += @('--post', $HubUrl) }
$ErrorActionPreference = 'Continue'
& node @nodeArgs
$code = $LASTEXITCODE   # capture immediately, before anything else can overwrite it
exit $code
