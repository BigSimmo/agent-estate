<#
.SYNOPSIS
  GFS retention pruner for hourly Paperclip PostgreSQL backups (#90).
.DESCRIPTION
  Retains newest 24 hourly, up to 7 daily (newest per calendar day), and up to 4 weekly
  (newest per ISO-8601 week) paperclip-YYYYMMDD-HHMMSS.sql.gz dumps in-place.
  Skips files modified within MinAgeMinutes (default 5) and verifies `gzip -t` on the
  newest surviving dump before deleting any older dump.
  PowerShell 5.1 compatible.
#>
[CmdletBinding()]
param(
  [string]$BackupDir = 'C:\Users\joshs\.paperclip\instances\default\data\backups',
  [int]$KeepHourly = 24,
  [int]$KeepDaily = 7,
  [int]$KeepWeekly = 4,
  [int]$MinAgeMinutes = 5,
  [string]$LogPath = 'C:\Users\joshs\.paperclip\instances\default\logs\backup-prune.log',
  [switch]$DryRun,
  [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Owner rule 19 Dec 2026 (P49): anything saved in Google Drive is kept. Never prune there.
# The path is normalised first (slashes, \\?\ prefix, full path, symlink/junction targets) so no spelling slips past.
function Test-IsDrivePath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $true }
  $p = ($Path -replace '/', '\') -replace '^\\\\\?\\(UNC\\)?', ''
  $candidates = @($p)
  try {
    $full = [System.IO.Path]::GetFullPath($p)
    $candidates += $full
    $item = Get-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue
    if ($item) {
      # PS 5.1 has .Target (no .LinkTarget); PS 7 has both. StrictMode forbids reading a missing property, so probe by name.
      foreach ($prop in 'LinkTarget', 'Target') {
        $pp = $item.PSObject.Properties[$prop]
        if ($pp -and $pp.Value) { foreach ($t in @($pp.Value)) { $candidates += ([string]$t -replace '/', '\') } }
      }
    }
    if ($item) { $candidates += $item.FullName }
  } catch { return $true }  # cannot normalise: fail closed
  foreach ($c in $candidates) {
    if ($c -match '(?i)(^G:|^[A-Za-z]:\\My Drive|My ?Drive|Google ?Drive|GoogleDriveFS|drive\.google\.com|^https?:)') { return $true }
  }
  return $false
}
if (Test-IsDrivePath $BackupDir) {
  throw "prune-paperclip-backups: refusing Google Drive path '$BackupDir' (Drive contents are never deleted)"
}

function Get-IsoWeekKey([datetime]$Dt) {
  # ISO 8601: week belongs to the year of its Thursday (Monday=1..Sunday=7)
  $dow = [int]$Dt.DayOfWeek
  if ($dow -eq 0) { $dow = 7 }
  $thu = $Dt.Date.AddDays(4 - $dow)
  $cal = [System.Globalization.CultureInfo]::InvariantCulture.Calendar
  $wk = $cal.GetWeekOfYear($thu, [System.Globalization.CalendarWeekRule]::FirstFourDayWeek, [System.DayOfWeek]::Monday)
  return ('{0:D4}-W{1:D2}' -f $thu.Year, $wk)
}

function Resolve-GzipExe {
  $cmd = Get-Command 'gzip' -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }
  $gitGzip = 'C:\Program Files\Git\usr\bin\gzip.exe'
  if (Test-Path -LiteralPath $gitGzip -PathType Leaf) { return $gitGzip }
  return $null
}

function Test-GzipFile([string]$FilePath, [string]$GzipExe) {
  if ($GzipExe) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $out = & $GzipExe -t $FilePath 2>&1
      $rc = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prev
    }
    return ($rc -eq 0)
  }
  $py = Get-Command 'python' -ErrorAction SilentlyContinue
  if (-not $py) { return $false }
  $code = 'import gzip,sys; f=gzip.open(sys.argv[1],"rb"); [None for _ in iter(lambda:f.read(1048576),b"")]; f.close()'
  $null = & $py.Source -I -c $code $FilePath 2>&1
  return ($LASTEXITCODE -eq 0)
}

function Write-PruneLog([string]$Message) {
  if ($DryRun -or [string]::IsNullOrWhiteSpace($LogPath)) { return }
  try {
    $parent = Split-Path -Parent $LogPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    $stamp = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
    Add-Content -LiteralPath $LogPath -Value "$stamp $Message" -Encoding UTF8
  } catch { }
}

if (-not (Test-Path -LiteralPath $BackupDir -PathType Container)) {
  throw "Backup directory not found: $BackupDir"
}

$nowUtc = (Get-Date).ToUniversalTime()
$minAgeCutoffUtc = $nowUtc.AddMinutes(-1 * [Math]::Max(0, $MinAgeMinutes))
$nameRx = [regex]'^paperclip-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.sql\.gz$'

$allFiles = @(Get-ChildItem -LiteralPath $BackupDir -File -ErrorAction Stop)
$skippedYoung = New-Object System.Collections.ArrayList
$skippedOther = New-Object System.Collections.ArrayList
$candidates = New-Object System.Collections.ArrayList

foreach ($f in $allFiles) {
  $m = $nameRx.Match($f.Name)
  if (-not $m.Success) {
    [void]$skippedOther.Add($f.Name)
    continue
  }
  if ($f.LastWriteTimeUtc -gt $minAgeCutoffUtc) {
    [void]$skippedYoung.Add([PSCustomObject]@{
      name = $f.Name
      age_seconds = [math]::Round(($nowUtc - $f.LastWriteTimeUtc).TotalSeconds, 1)
    })
    continue
  }
  $dt = [datetime]::new(
    [int]$m.Groups[1].Value,
    [int]$m.Groups[2].Value,
    [int]$m.Groups[3].Value,
    [int]$m.Groups[4].Value,
    [int]$m.Groups[5].Value,
    [int]$m.Groups[6].Value
  )
  [void]$candidates.Add([PSCustomObject]@{
    file = $f
    name = $f.Name
    bytes = [int64]$f.Length
    stamp = $dt
    dayKey = $dt.ToString('yyyy-MM-dd')
    weekKey = Get-IsoWeekKey $dt
  })
}

$sorted = @($candidates | Sort-Object @{ Expression = 'stamp'; Descending = $true }, @{ Expression = 'name'; Descending = $true })

$keepHourlyList = New-Object System.Collections.ArrayList
$keepDailyList = New-Object System.Collections.ArrayList
$keepWeeklyList = New-Object System.Collections.ArrayList
$pruneList = New-Object System.Collections.ArrayList

$hourlyDays = New-Object 'System.Collections.Generic.HashSet[string]'
$dailyDays = New-Object 'System.Collections.Generic.HashSet[string]'
$keptWeeks = New-Object 'System.Collections.Generic.HashSet[string]'

for ($i = 0; $i -lt $sorted.Count; $i++) {
  $item = $sorted[$i]
  if ($keepHourlyList.Count -lt $KeepHourly) {
    [void]$keepHourlyList.Add($item)
    [void]$hourlyDays.Add($item.dayKey)
    continue
  }
  if (-not $hourlyDays.Contains($item.dayKey) -and -not $dailyDays.Contains($item.dayKey) -and $keepDailyList.Count -lt $KeepDaily) {
    [void]$keepDailyList.Add($item)
    [void]$dailyDays.Add($item.dayKey)
    [void]$keptWeeks.Add($item.weekKey)
    continue
  }
  if (-not $hourlyDays.Contains($item.dayKey) -and -not $dailyDays.Contains($item.dayKey) -and -not $keptWeeks.Contains($item.weekKey) -and $keepWeeklyList.Count -lt $KeepWeekly) {
    [void]$keepWeeklyList.Add($item)
    [void]$keptWeeks.Add($item.weekKey)
    continue
  }
  [void]$pruneList.Add($item)
}

$survivingCount = $keepHourlyList.Count + $keepDailyList.Count + $keepWeeklyList.Count
$newestSurviving = $null
if ($keepHourlyList.Count -gt 0) { $newestSurviving = $keepHourlyList[0] }
elseif ($sorted.Count -gt 0) { $newestSurviving = $sorted[0] }

$gzipExe = Resolve-GzipExe
$newestVerified = $false
if ($newestSurviving) {
  $newestVerified = Test-GzipFile -FilePath $newestSurviving.file.FullName -GzipExe $gzipExe
}

$deleted = New-Object System.Collections.ArrayList
$deleteErrors = New-Object System.Collections.ArrayList
$bytesToReclaim = [int64]0
foreach ($p in $pruneList) { $bytesToReclaim += $p.bytes }
$bytesKept = [int64]0
foreach ($k in $keepHourlyList) { $bytesKept += $k.bytes }
foreach ($k in $keepDailyList) { $bytesKept += $k.bytes }
foreach ($k in $keepWeeklyList) { $bytesKept += $k.bytes }

if ($pruneList.Count -gt 0) {
  if ($survivingCount -lt 1) {
    throw "Safety abort: surviving_count ($survivingCount) < 1; refusing to prune."
  }
  if (-not $newestVerified) {
    throw "Safety abort: gzip -t failed on newest surviving dump '$($newestSurviving.name)'; refusing to prune."
  }
  if (-not $DryRun) {
    foreach ($p in $pruneList) {
      try {
        Remove-Item -LiteralPath $p.file.FullName -Force -ErrorAction Stop
        [void]$deleted.Add($p.name)
      } catch {
        [void]$deleteErrors.Add("$($p.name): $($_.Exception.Message)")
      }
    }
  }
}

$newestName = $null
if ($newestSurviving) { $newestName = $newestSurviving.name }

$result = [PSCustomObject]@{
  ok = ($deleteErrors.Count -eq 0 -and ($survivingCount -eq 0 -or $newestVerified))
  dry_run = [bool]$DryRun
  backup_dir = $BackupDir
  total_matching_eligible = $sorted.Count
  skipped_young_count = $skippedYoung.Count
  skipped_young = @($skippedYoung)
  skipped_other = @($skippedOther)
  newest_surviving = $newestName
  newest_gzip_ok = [bool]$newestVerified
  kept_total = $survivingCount
  kept_hourly = @($keepHourlyList | ForEach-Object { $_.name })
  kept_daily = @($keepDailyList | ForEach-Object { $_.name })
  kept_weekly = @($keepWeeklyList | ForEach-Object { $_.name })
  prune_planned_count = $pruneList.Count
  prune_planned = @($pruneList | ForEach-Object { $_.name })
  deleted_count = $deleted.Count
  delete_errors = @($deleteErrors)
  bytes_kept = $bytesKept
  bytes_reclaimed = $bytesToReclaim
  mb_kept = [math]::Round($bytesKept / 1MB, 2)
  mb_reclaimed = [math]::Round($bytesToReclaim / 1MB, 2)
}

Write-PruneLog ("OK dry_run=$DryRun eligible=$($sorted.Count) kept=$survivingCount pruned=$($deleted.Count) mb_kept=$($result.mb_kept) mb_reclaimed=$($result.mb_reclaimed) newest=$($result.newest_surviving)")

if ($Json) {
  $result | ConvertTo-Json -Depth 4
} else {
  Write-Output ("prune-paperclip-backups: dry_run={0} eligible={1} kept={2} (H={3}/D={4}/W={5}) prune={6} deleted={7} newest_gzip_ok={8} mb_kept={9} mb_reclaimed={10}" -f `
    $DryRun, $sorted.Count, $survivingCount, $keepHourlyList.Count, $keepDailyList.Count, $keepWeeklyList.Count, $pruneList.Count, $deleted.Count, $newestVerified, $result.mb_kept, $result.mb_reclaimed)
}

if (-not $result.ok) { exit 1 }
exit 0
