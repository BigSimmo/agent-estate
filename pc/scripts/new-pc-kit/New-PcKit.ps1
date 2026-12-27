# New-PC Kit (Package 16, Task 43, JOSA-984)
# Idempotent, secret-free bootstrapper. DRY-RUN BY DEFAULT: pass -Apply only on a clean target Windows machine/VM.
# Never stores passwords, tokens, keys, or personal sign-in state (Josh signs into 1Password himself).
[CmdletBinding()]
param(
  [string]$ManifestPath = (Join-Path $PSScriptRoot 'manifest.example.json'),
  [string]$RepoRoot = '',
  [switch]$Apply,
  [switch]$AllowExistingPc,
  [switch]$SkipSystemProbe,
  [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Expand-WinPath([string]$raw) {
  return [Environment]::ExpandEnvironmentVariables($raw)
}

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
  throw "Manifest not found: $ManifestPath"
}

$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.schema -ne 'new-pc-kit/v1') {
  throw "Unsupported manifest schema: $($manifest.schema)"
}

# A working PC is recognised by the marker file or by its registered PC worker task.
$existingTasks = @()
if (-not $SkipSystemProbe) {
  try {
    $existingTasks = @(schtasks /query /fo CSV 2>$null | ConvertFrom-Csv | ForEach-Object { ([string]$_.TaskName).TrimStart('\') })
  } catch { }
}
$primaryMarker = Join-Path $env:USERPROFILE '.paperclip\primary-pc.lock'
$workingPc = (Test-Path -LiteralPath $primaryMarker) -or ($existingTasks -contains 'Paperclip_PC_Worker')
if ($Apply -and $workingPc -and -not $AllowExistingPc) {
  throw "Refusing -Apply on an existing primary PC (primary-pc.lock or the Paperclip_PC_Worker task is present). Test on a clean Windows VM."
}

# Returns the drive (such as 'D:') a path needs but this machine does not have, else $null.
function Get-MissingDrive([string]$path) {
  if ($path -match '^([A-Za-z]:)' -and -not (Test-Path -LiteralPath ($Matches[1] + '\'))) { return $Matches[1] }
  return $null
}

$steps = New-Object System.Collections.Generic.List[object]

# 1. Owner sign-in checklist (always manual, never automated)
foreach ($s in @($manifest.signIns)) {
  $steps.Add([ordered]@{ stage = 'sign-in'; item = [string]$s; action = 'manual-owner'; status = 'pending-owner' })
}

function Update-ProcessPathFromRegistry {
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($raw in @($env:PATH, [Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'))) {
    if ($raw) {
      foreach ($seg in ($raw -split ';')) {
        $trimmed = $seg.Trim()
        if ($trimmed -and -not ($parts -contains $trimmed)) { $parts.Add($trimmed) }
      }
    }
  }
  if ($parts.Count -gt 0) {
    $env:PATH = ($parts -join ';')
  }
}

function Resolve-GitExecutable {
  $cmd = Get-Command git -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return [string]$cmd.Source }
  foreach ($candidate in @(
    (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe')
  )) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
  }
  return $null
}

# True only when winget list output shows this exact version as the installed one (the word right after the id; "Available" comes later).
function Test-PinnedVersionListed([string]$listing, [string]$id, [string]$version) {
  return ($listing -match ('(?im)\s' + [regex]::Escape($id) + '[ \t]+' + [regex]::Escape($version) + '(?:\s|$)'))
}

# 2. Programs via winget (single cached snapshot; idempotent check)
$hasWinget = (-not $SkipSystemProbe) -and ($null -ne (Get-Command winget -ErrorAction SilentlyContinue))
$wingetSnapshot = ''
$wingetInstalledAny = $false
if ($hasWinget) {
  try {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $wingetSnapshot = (& winget list --accept-source-agreements 2>&1 | Out-String)
    } finally {
      $ErrorActionPreference = $prevEap
    }
  } catch { $wingetSnapshot = '' }
}
foreach ($pkg in @($manifest.wingetPackages)) {
  $id = [string]$pkg.id
  $installed = $false
  $ver = @()
  $pinnedVer = ''
  if ($pkg.PSObject.Properties['version'] -and $pkg.version) {
    $pinnedVer = [string]$pkg.version
    $ver = @('--version', $pinnedVer)
  }
  if ($hasWinget -and $wingetSnapshot) {
    $escapedId = [regex]::Escape($id)
    if ($pinnedVer) {
      $installed = Test-PinnedVersionListed $wingetSnapshot $id $pinnedVer
    } else {
      $installed = ($wingetSnapshot -match "(?im)\s$escapedId\s")
    }
  }
  if ($installed) {
    $steps.Add([ordered]@{ stage = 'winget'; item = $id; action = 'skip-already-installed'; status = 'ok' })
  } elseif (-not $Apply) {
    $verSuffix = if ($ver.Count -gt 0) { ' ' + ($ver -join ' ') } else { '' }
    $steps.Add([ordered]@{ stage = 'winget'; item = $id; action = "dry-run: winget install --id $id --exact$verSuffix"; status = 'planned' })
  } elseif (-not $hasWinget) {
    $steps.Add([ordered]@{ stage = 'winget'; item = $id; action = 'winget-missing'; status = 'blocked' })
  } else {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $wingetOut = $null
    $pinnedList = ''
    $rc = 1
    try {
      $wingetOut = & winget install --id $id --exact @ver --silent --accept-package-agreements --accept-source-agreements 2>&1
      $rc = $LASTEXITCODE
      # For a pinned version these codes can also mean a newer version is installed, so ask which one it is.
      if ($pinnedVer -and $rc -in @(0x8A150061, 0x8A15002B)) {
        $pinnedList = (& winget list --id $id --exact --accept-source-agreements 2>&1 | Out-String)
      }
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($rc -eq 0) { $wingetInstalledAny = $true }
    # winget exit codes that still mean the package is there: already installed, no newer version, restart to finish.
    $action = 'installed'
    $good = $rc -eq 0
    $otherVersion = $false
    if ($rc -in @(0x8A150061, 0x8A15002B)) {
      if ($pinnedVer -and -not (Test-PinnedVersionListed $pinnedList $id $pinnedVer)) { $otherVersion = $true }
      else { $good = $true; $action = 'already-installed' }
    }
    if ($rc -in @(3010, 0x8A150109)) { $good = $true; $wingetInstalledAny = $true; $action = 'installed (restart Windows to finish)' }
    if (-not $good) { $action = "winget install failed (exit $rc)" }
    if ($otherVersion) { $action = "another version is installed; uninstall it first (pinned: $pinnedVer)" }
    $steps.Add([ordered]@{ stage = 'winget'; item = $id; action = $action; status = $(if ($good) { 'ok' } else { 'failed' }) })
  }
}

# 3. Repositories (refresh PATH after winget installs so newly installed Git.Git is discovered)
if ($wingetInstalledAny) {
  Update-ProcessPathFromRegistry
}
$gitExe = Resolve-GitExecutable
$hasGit = -not [string]::IsNullOrEmpty($gitExe)
foreach ($repo in @($manifest.repositories)) {
  $target = Expand-WinPath ([string]$repo.target)
  if ($RepoRoot -and $target -match '^D:\\Repos\\(.+)$') { $target = Join-Path $RepoRoot $Matches[1] }
  $missing = Get-MissingDrive $target
  if ($missing) {
    $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = "drive $missing not found: rerun with -RepoRoot <folder>"; status = 'blocked' })
    continue
  }
  $exists = Test-Path -LiteralPath (Join-Path $target '.git')
  if ($exists) {
    $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = "skip-present ($target)"; status = 'ok' })
  } elseif (-not $Apply) {
    $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = "dry-run: git clone -b $($repo.branch) $($repo.remote) $target"; status = 'planned' })
  } elseif (-not $hasGit) {
    $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = 'git-missing'; status = 'blocked' })
  } else {
    try {
      $parent = Split-Path -Parent $target
      if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    } catch {
      $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = "cannot create folder for $target"; status = 'failed' })
      continue
    }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $gitOut = $null
    $rc = 1
    try {
      $gitOut = & $gitExe clone --branch ([string]$repo.branch) ([string]$repo.remote) $target 2>&1
      $rc = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    $action = "cloned ($target)"
    if ($rc -ne 0) {
      $why = @($gitOut | ForEach-Object { [string]$_ } | Where-Object { $_.Trim() }) | Select-Object -Last 1
      $action = "clone failed (exit $rc): $why. Private repo? Run 'gh auth login' then 'gh auth setup-git', and run again."
    }
    $steps.Add([ordered]@{ stage = 'repo'; item = [string]$repo.name; action = $action; status = $(if ($rc -eq 0) { 'ok' } else { 'failed' }) })
  }
}

# 4. Config directories (checklist / existence check only; secrets restored separately via 1Password)
foreach ($cfg in @($manifest.configDirectories)) {
  $target = Expand-WinPath ([string]$cfg.target)
  $present = Test-Path -LiteralPath $target
  $steps.Add([ordered]@{
    stage = 'config'
    item = [string]$cfg.name
    action = $(if ($present) { "present ($target)" } else { "restore from: $($cfg.source)" })
    status = $(if ($present) { 'ok' } else { 'planned' })
  })
}

# 5. Scheduled task groups (read-only check; import XML only during clean VM restore)
foreach ($grp in @($manifest.scheduledTaskGroups)) {
  foreach ($tn in @($grp.tasks)) {
    $present = $existingTasks -contains [string]$tn
    $steps.Add([ordered]@{
      stage = 'task'
      item = [string]$tn
      action = $(if ($present) { 'already-registered' } else { "planned-import ($($grp.source))" })
      status = $(if ($present) { 'ok' } else { 'planned' })
    })
  }
}

$summary = [ordered]@{
  mode = $(if ($Apply) { 'apply' } else { 'dry-run' })
  schema = [string]$manifest.schema
  totalSteps = $steps.Count
  ok = @($steps | Where-Object { $_.status -eq 'ok' }).Count
  planned = @($steps | Where-Object { $_.status -eq 'planned' }).Count
  pendingOwner = @($steps | Where-Object { $_.status -eq 'pending-owner' }).Count
  failed = @($steps | Where-Object { $_.status -in @('failed', 'blocked') }).Count
  steps = $steps
}

if ($Json) {
  $summary | ConvertTo-Json -Depth 6
} else {
  Write-Output ("New-PcKit mode={0} total={1} ok={2} planned={3} pending_owner={4} failed={5}" -f $summary.mode, $summary.totalSteps, $summary.ok, $summary.planned, $summary.pendingOwner, $summary.failed)
  foreach ($st in $steps) {
    Write-Output ("  [{0}] {1}: {2} -> {3}" -f $st.status, $st.stage, $st.item, $st.action)
  }
}
if ($summary.failed -gt 0) { exit 1 }
exit 0
