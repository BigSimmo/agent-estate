<#
.SYNOPSIS
    Pulls nightly age-encrypted backups from dedicated Cloudflare R2 bucket `paperclip-backups`
    into D:\PaperclipCloudBackups\ (2nd off-Hetzner copy). NEVER touches C:\Users\joshs\Backups\.
#>
[CmdletBinding()]
param(
    [string]$BucketName = "paperclip-backups",
    [string]$DestDir = "D:\PaperclipCloudBackups",
    [string]$R2EndpointUrl = $env:PAPERCLIP_R2_ENDPOINT_URL,
    [int]$KeepDays = 30,

    # Hermes Cloud backups (hermes\hermes-daily-*.enc): keep only the newest N on this PC. R2 itself is never changed.
    [ValidateRange(2, 365)][int]$KeepHermes = 14,
    # [P1-11] Pre-sync destination free-space guard (GiB). Exits cleanly with code 10 if free space is below floor.
    [Alias("MinFreeGB")]
    [ValidateRange(0.1, 10000)][double]$MinFreeGiB = 5.0,
    # Test-only override for synthetic low-space verification (-1 uses live DriveInfo).
    [long]$MockFreeBytes = -1,
    [switch]$DryRun,

    # -VerifyOnly: skip the sync; check the newest local *.age archive starts with the age-encryption.org/v1 header.
    [switch]$VerifyOnly,

    # -Decrypt: decrypt the newest archive into a fresh temp dir using age.exe (after sync, or with -VerifyOnly).
    # Requires -AgeKeyPath (your identity file, escrowed in 1Password). No default; the key is never read or printed here.
    [switch]$Decrypt,
    [string]$AgeKeyPath = "",
    [string]$DecryptOutDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Hard safety guard: never write inside C:\Users\joshs\Backups
$resolvedDest = [System.IO.Path]::GetFullPath($DestDir)
if ($resolvedDest -like "C:\Users\joshs\Backups*") {
    throw "SAFETY VIOLATION: DestDir must NEVER target C:\Users\joshs\Backups\"
}

function Assert-NotGoogleDrive {
    param([string]$Path)
    if ($Path -match '(?i)^G:\\' -or $Path -match '(?i)[\\/](Google Drive|GoogleDrive|My Drive|Shared drives)([\\/]|$)') {
        throw "SAFETY VIOLATION: DestDir must NEVER target Google Drive ($Path)"
    }
    try {
        $root = [System.IO.Path]::GetPathRoot($Path)
        if ($root) {
            $drive = New-Object System.IO.DriveInfo($root)
            if ($drive.IsReady -and $drive.VolumeLabel -match '(?i)Google\s*Drive') {
                throw "SAFETY VIOLATION: DestDir must NEVER target a Google Drive volume ($root)"
            }
        }
    } catch {
        if ($_.Exception.Message -like 'SAFETY VIOLATION*') { throw }
    }
}

function Assert-NoReparsePoint {
    param([string]$Path, [string]$Label = 'Target')
    $cur = [System.IO.Path]::GetFullPath($Path)
    $root = [System.IO.Path]::GetPathRoot($cur)
    while (-not [string]::IsNullOrEmpty($cur)) {
        if (Test-Path -LiteralPath $cur) {
            $attrs = [System.IO.File]::GetAttributes($cur)
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "SAFETY VIOLATION: $Label path is or traverses a junction/symlink/reparse point: $cur"
            }
        }
        if ($cur -eq $root) { break }
        $parent = [System.IO.Path]::GetDirectoryName($cur)
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cur) { break }
        $cur = $parent
    }
}

function Test-DestinationFreeSpace {
    # Checks available free space on the destination drive before running aws s3 sync.
    param(
        [string]$Path,
        [double]$RequiredGiB,
        [long]$OverrideFreeBytes = -1
    )
    $root = [System.IO.Path]::GetPathRoot($Path)
    if ([string]::IsNullOrWhiteSpace($root)) {
        return @{ Ok = $false; Root = $Path; FreeGiB = 0.0; RequiredGiB = $RequiredGiB; Message = "REFUSED: could not determine volume root for '$Path'." }
    }
    try {
        if ($OverrideFreeBytes -ge 0) {
            $freeBytes = $OverrideFreeBytes
        } else {
            $drive = New-Object System.IO.DriveInfo($root)
            if (-not $drive.IsReady) {
                return @{ Ok = $false; Root = $root; FreeGiB = 0.0; RequiredGiB = $RequiredGiB; Message = "REFUSED: destination volume '$root' is not ready." }
            }
            $freeBytes = [long]$drive.AvailableFreeSpace
        }
    } catch {
        return @{ Ok = $false; Root = $root; FreeGiB = 0.0; RequiredGiB = $RequiredGiB; Message = "REFUSED: failed to query free space on '$root': $($_.Exception.Message)" }
    }
    $freeGiB = [math]::Round($freeBytes / 1GB, 2)
    $reqBytes = [long][math]::Ceiling($RequiredGiB * 1GB)
    if ($freeBytes -lt $reqBytes) {
        return @{
            Ok          = $false
            Root        = $root
            FreeGiB     = $freeGiB
            RequiredGiB = $RequiredGiB
            Message     = "REFUSED: insufficient free space on $root ($freeGiB GiB free, $RequiredGiB GiB required). No files were downloaded or deleted."
        }
    }
    return @{
        Ok          = $true
        Root        = $root
        FreeGiB     = $freeGiB
        RequiredGiB = $RequiredGiB
        Message     = "Free space OK on $root ($freeGiB GiB free, $RequiredGiB GiB required)."
    }
}

function Test-DrillRunning {
    $pattern = '(?i)(real-drill\.mjs|drill-via-agentvault\.mjs|monthly-drill-wrapper\.ps1|sandbox-drill\.ps1)'
    $procs = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    return @($procs | Where-Object { $_.CommandLine -and ($_.CommandLine -match $pattern) })
}

Assert-NotGoogleDrive -Path $DestDir
Assert-NotGoogleDrive -Path $resolvedDest
Assert-NoReparsePoint -Path $resolvedDest -Label 'DestDir'

function Write-Log {
    param([string]$Msg)
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Write-Host "[$ts] $Msg"
}

if (-not (Test-Path $resolvedDest)) {
    if ($DryRun) {
        Write-Log "[DRY-RUN] Would create backup directory $resolvedDest"
    } else {
        New-Item -ItemType Directory -Path $resolvedDest -Force | Out-Null
    }
}

function Get-NewestArchive {
    param([string]$Dir)
    if (-not (Test-Path $Dir)) { return $null }
    return Get-ChildItem -Path $Dir -Filter "*.age" -File -Recurse -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

function Test-AgeHeader {
    # Reads only the first 64 bytes and checks for the age v1 header; works without age.exe.
    param([string]$FilePath)
    $fs = [System.IO.File]::OpenRead($FilePath)
    try {
        $buf = New-Object byte[] 64
        $n = $fs.Read($buf, 0, 64)
        $head = [System.Text.Encoding]::ASCII.GetString($buf, 0, $n)
    } finally {
        $fs.Dispose()
    }
    return $head.StartsWith("age-encryption.org/v1")
}

function Invoke-VerifyAndDecrypt {
    param($newest = (Get-NewestArchive -Dir $resolvedDest))
    if ($null -eq $newest) { throw "No *.age archive found under $resolvedDest" }
    Write-Log "Newest archive: $($newest.FullName) ($([math]::Round($newest.Length / 1MB, 2)) MB, $($newest.LastWriteTime))"
    if (-not (Test-AgeHeader -FilePath $newest.FullName)) {
        throw "Archive does not start with the age-encryption.org/v1 header (corrupt, truncated or NOT encrypted): $($newest.Name)"
    }
    Write-Log "Header OK: age-encryption.org/v1"
    if (-not $Decrypt) { return }

    if ([string]::IsNullOrWhiteSpace($AgeKeyPath)) { throw "-Decrypt requires -AgeKeyPath <identity file> (no default)." }
    if (-not (Test-Path -LiteralPath $AgeKeyPath)) { throw "Age identity file not found (path not echoed)." }
    $ageCmd = Get-Command age.exe -ErrorAction SilentlyContinue
    if ($null -eq $ageCmd) { throw "age.exe not on PATH. Install with: winget install FiloSottile.age" }

    if ([string]::IsNullOrWhiteSpace($DecryptOutDir)) {
        $DecryptOutDir = Join-Path ([System.IO.Path]::GetTempPath()) ("paperclip-restore-" + (Get-Date).ToString("yyyyMMdd-HHmmss"))
    }
    New-Item -ItemType Directory -Path $DecryptOutDir -Force | Out-Null
    $outFile = Join-Path $DecryptOutDir ($newest.Name -replace '\.age$', '')
    & $ageCmd.Source -d -i $AgeKeyPath -o $outFile $newest.FullName
    if ($LASTEXITCODE -ne 0) {
        if (Test-Path $outFile) { Remove-Item $outFile -Force -ErrorAction SilentlyContinue }
        throw "age decrypt failed with exit code $LASTEXITCODE"
    }
    Write-Log "Decrypted to $outFile (contains DB + secrets: delete after the drill: Remove-Item -Recurse -Force '$DecryptOutDir')"
}

if ($VerifyOnly) {
    if ($DryRun) {
        Write-Log "[DRY-RUN] Would verify age header of newest archive in $resolvedDest (and decrypt if -Decrypt)"
        return
    }
    Invoke-VerifyAndDecrypt
    return
}

if ([string]::IsNullOrWhiteSpace($R2EndpointUrl)) {
    if ($DryRun) {
        $R2EndpointUrl = "https://<account-id>.r2.cloudflarestorage.com"
        Write-Log "[DRY-RUN] PAPERCLIP_R2_ENDPOINT_URL not set; using placeholder $R2EndpointUrl"
    } else {
        throw "PAPERCLIP_R2_ENDPOINT_URL environment variable is required."
    }
}

# [P1-11] Pre-sync destination free-space guard - refuses cleanly before any download begins.
$spaceCheck = Test-DestinationFreeSpace -Path $resolvedDest -RequiredGiB $MinFreeGiB -OverrideFreeBytes $MockFreeBytes
Write-Log $spaceCheck.Message
if (-not $spaceCheck.Ok) {
    exit 10
}

$syncArgs = @(
    "s3", "sync",
    "s3://$BucketName/",
    $resolvedDest,
    "--endpoint-url", $R2EndpointUrl,
    "--only-show-errors"
)

if ($DryRun) {
    try {
        $activeDrills = @(Test-DrillRunning)
        if ($activeDrills.Count -gt 0) { Write-Log "[DRY-RUN] WARNING: restore drill appears to be running ($($activeDrills.Count) process(es)); a live run would stop." }
    } catch {
        Write-Log "[DRY-RUN] WARNING: could not check running restore drills."
    }
    if ($Decrypt) { Write-Log "[DRY-RUN] Would decrypt newest archive with age.exe after sync" }
    Write-Log "[DRY-RUN] aws $($syncArgs -join ' ')"
    Write-Log "[DRY-RUN] Would prune *.age files older than $KeepDays days in $resolvedDest"
    Write-Log "[DRY-RUN] Would sweep stale partial aws s3 sync temp files (*.enc.<8hex> older than 24h) in $resolvedDest\hermes"
    return
}

$activeDrills = @(Test-DrillRunning)
if ($activeDrills.Count -gt 0) {
    throw "SAFETY HOLD: a restore drill appears to be running ($($activeDrills.Count) process(es)); skipping R2 backup pull and prune."
}

$dailyCheck = Join-Path $resolvedDest 'daily'
$hermesCheck = Join-Path $resolvedDest 'hermes'
if (Test-Path -LiteralPath $dailyCheck) { Assert-NoReparsePoint -Path $dailyCheck -Label 'daily' }
if (Test-Path -LiteralPath $hermesCheck) { Assert-NoReparsePoint -Path $hermesCheck -Label 'hermes' }

# Newest $KeepHermes Hermes backups only, so a copy pruned here is not downloaded again the next night.
$hermesRx = '^hermes-daily-[0-9]{8}T[0-9]{6}Z\.enc$'
$listing = @(& aws.exe s3 ls "s3://$BucketName/hermes/" --endpoint-url $R2EndpointUrl)
if ($LASTEXITCODE -eq 0) {
    $r2Hermes = @($listing | ForEach-Object { ($_ -split '\s+')[-1] } | Where-Object { $_ -cmatch $hermesRx } | Sort-Object -Descending)
    foreach ($old in @($r2Hermes | Select-Object -Skip $KeepHermes)) {
        $syncArgs += @("--exclude", "hermes/$old", "--exclude", "hermes/$old.sha256")
    }
    # This aws version doesn't see a local file that has its .sha256 beside it, so it fetched every backup again each night.
    # Backup names are never reused, and aws renames a file only when it is complete: same name and size means it is here.
    foreach ($row in $listing) {
        $part = $row.Trim() -split '\s+', 4
        if ($part.Count -ne 4 -or $part[3] -notmatch '\.enc$') { continue }
        $have = Get-Item -LiteralPath (Join-Path $resolvedDest "hermes\$($part[3])") -ErrorAction SilentlyContinue
        if ($have -and $have.Length -eq [long]$part[2]) { $syncArgs += @("--exclude", "hermes/$($part[3])") }
    }
} else {
    Write-Warning "Could not list Hermes backups in R2; syncing everything this time"
}

Write-Log "Syncing encrypted backups from s3://$BucketName/ -> $resolvedDest"
& aws.exe @syncArgs
if ($LASTEXITCODE -ne 0) {
    throw "aws s3 sync failed with exit code $LASTEXITCODE"
}

# Never expire an archive before checking the sync result.
$newest = Get-NewestArchive -Dir $resolvedDest
Invoke-VerifyAndDecrypt -newest $newest
if ($null -eq $newest -or $KeepDays -lt 1) { throw "Unsafe archive retention state" }
$cutoff = (Get-Date).AddDays(-$KeepDays)
if ($newest.LastWriteTime -lt $cutoff) { throw "Newest backup is older than retention window" }
$daily = Join-Path $resolvedDest 'daily'
if (Test-Path -LiteralPath $daily -PathType Container) {
    Assert-NoReparsePoint -Path $daily -Label 'daily'
    $pending = @(Get-ChildItem -LiteralPath $daily -Filter "*.age" -File |
        Where-Object { $_.LastWriteTime -lt $cutoff }).Count
    if ($pending) { Write-Warning "$pending expired nested copies retained for review" }
}

# Re-check immediately before pruning in case a drill started during sync.
$activeDrills = @(Test-DrillRunning)
if ($activeDrills.Count -gt 0) {
    throw "SAFETY HOLD: a restore drill started during sync ($($activeDrills.Count) process(es)); skipping prune."
}

$expired = @(Get-ChildItem -LiteralPath $resolvedDest -Filter "*.age" -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt $cutoff -and $_.FullName -ne $newest.FullName })

$hermesDir = Join-Path $resolvedDest 'hermes'
$oldHermes = @()
$stalePartials = @()
if (Test-Path -LiteralPath $hermesDir -PathType Container) {
    Assert-NoReparsePoint -Path $hermesDir -Label 'hermes'
    $oldHermes = @(Get-ChildItem -LiteralPath $hermesDir -Filter 'hermes-daily-*.enc' -File |
        Where-Object { $_.Name -cmatch $hermesRx } | Sort-Object Name -Descending | Select-Object -Skip $KeepHermes)
    # aws leaves <name>.enc.<8 hex> behind when a download is cut off. Only sweep ones over a day old that nothing holds open.
    $staleTempCutoff = (Get-Date).AddHours(-24)
    $stalePartials = @(Get-ChildItem -LiteralPath $hermesDir -File -Force |
        Where-Object { $_.Name -match '\.enc\.[0-9a-fA-F]{8}$' -and $_.LastWriteTime -lt $staleTempCutoff } |
        Where-Object {
            try { [System.IO.File]::Open($_.FullName, 'Open', 'ReadWrite', 'None').Dispose(); $true } catch { $false }
        })
}

$toDelete = @()
foreach ($file in $expired) {
    Assert-NoReparsePoint -Path $file.FullName -Label 'expired archive'
    $toDelete += [PSCustomObject]@{ Kind = 'expired-age'; File = $file }
}
foreach ($file in $oldHermes) {
    Assert-NoReparsePoint -Path $file.FullName -Label 'old hermes backup'
    $toDelete += [PSCustomObject]@{ Kind = 'old-hermes'; File = $file }
    $shaPath = $file.FullName + '.sha256'
    if (Test-Path -LiteralPath $shaPath -PathType Leaf) {
        Assert-NoReparsePoint -Path $shaPath -Label 'old hermes checksum'
        $toDelete += [PSCustomObject]@{ Kind = 'old-hermes-sha256'; File = (Get-Item -LiteralPath $shaPath -Force) }
    }
}

foreach ($file in $stalePartials) {
    Assert-NoReparsePoint -Path $file.FullName -Label 'stale partial download'
    $toDelete += [PSCustomObject]@{ Kind = 'stale-partial'; File = $file }
}

if ($toDelete.Count -gt 0) {
    Write-Log "Pre-delete list ($($toDelete.Count) file(s)):"
    foreach ($entry in $toDelete) {
        $item = $entry.File
        Write-Log "  DELETE [$($entry.Kind)]: $($item.FullName) ($($item.Length) bytes, $($item.LastWriteTime.ToString('o')))"
    }
    foreach ($entry in $toDelete) {
        $item = $entry.File
        Assert-NoReparsePoint -Path $item.FullName -Label $entry.Kind
        Write-Log "Pruning $($entry.Kind): $($item.FullName)"
        Remove-Item -LiteralPath $item.FullName -Force
    }
} else {
    Write-Log "Pre-delete list: 0 file(s)."
}

Write-Log "R2 backup pull complete."
