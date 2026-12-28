<#
 Real restore drill, inside a throwaway Windows Sandbox. Plain steps, one question at a time.
 Nothing here is kept after you close the sandbox. Keys are typed (or pasted) into hidden prompts, held in memory,
 and handed only to the one drill program; they are never written to a file or put on a command line.

 Before this script downloads anything it checks each file against a fingerprint (SHA-256) in the $Pinned table below.
 A fingerprint still set to 'FILL-ME' means "not checked yet": the script refuses to download that tool.
#>
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# ====================== PINNED DOWNLOADS (fill these in on your own PC before first use) ======================
# Url    : exact file to download.   Sha256 : its SHA-256 fingerprint, lower or upper case.
# 'FILL-ME' = refuse. How to get a fingerprint: README.md, "Pinning the downloads".
# Node's value was copied from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt (still re-check it yourself).
# The age and MinGit URLs are best guesses at the current release; confirm both URL and fingerprint on the release page.
$Pinned = @{
  Node   = @{ Url = 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip'
              Sha256 = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc' }
  MinGit = @{ Url = 'https://github.com/git-for-windows/git/releases/download/v2.47.1.windows.1/MinGit-2.47.1-64-bit.zip'
              Sha256 = '50b04b55425b5c465d076cdb184f63a0cd0f86f6ec8bb4d5860114a713d2c29a' }
  Age    = @{ Url = 'https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-windows-amd64.zip'
              Sha256 = '46db0db71f146061f7c8fffa912cb806aef1bc8450e27a3abc1744f0591b89fb' }
}
# ===============================================================================================================

$Tools   = 'C:\tools'
$Work    = 'C:\work'
$Drop    = Join-Path $env:USERPROFILE 'Downloads\drill'
$Repo    = 'BigSimmo/agent-estate'
$Branch  = 'review-base'
# Where each kind's key goes (same names real-drill.mjs reads).
$KeyEnv  = [ordered]@{ paperclip = 'DRILL_AGE_IDENTITY'; ocenc = 'DRILL_OCENC_PRIVATE_KEY'; browsernode = 'DRILL_BROWSERNODE_PASSPHRASE' }
$KeyExt  = @{ paperclip = '*.age'; ocenc = '*.enc'; browsernode = '*.ocbackup' }
$KeyAsk  = @{ paperclip = 'Paperclip key (starts AGE-SECRET-KEY-)'; ocenc = 'Hermes/OpenClaw private key (the whole PEM text, several lines)'; browsernode = 'BrowserNode passphrase' }

function Say($m) { Write-Host ''; Write-Host $m -ForegroundColor Cyan }

# Hidden entry. Several lines allowed: finish with an empty Enter. Result stays a SecureString.
function Read-Secret([string]$prompt) {
  Write-Host "$prompt" -ForegroundColor Yellow
  Write-Host '  (typing is hidden; paste is fine; press Enter on an empty line when done)'
  $sec = New-Object System.Security.SecureString
  $first = $true
  while ($true) {
    $line = Read-Host -AsSecureString
    if ($line.Length -eq 0) { $line.Dispose(); break }
    if (-not $first) { $sec.AppendChar("`n") }
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($line)
    try { for ($i = 0; $i -lt $line.Length; $i++) { $sec.AppendChar([char][Runtime.InteropServices.Marshal]::ReadInt16($bstr, 2 * $i)) } }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $line.Dispose() }
    $first = $false
  }
  $sec.MakeReadOnly()
  return $sec
}
function ConvertTo-PlainOnce([System.Security.SecureString]$s) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

function Install-Tool([string]$name) {
  $p = $Pinned[$name]
  if ($p.Sha256 -eq 'FILL-ME' -or [string]::IsNullOrWhiteSpace($p.Sha256)) {
    throw "REFUSING to download ${name}: its fingerprint in `$Pinned is still 'FILL-ME'. Fill it in first (see README.md)."
  }
  $zip = Join-Path $env:TEMP "$name.zip"
  Say "Downloading $name ..."
  Invoke-WebRequest -Uri $p.Url -OutFile $zip -UseBasicParsing
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash
  if ($got -ne $p.Sha256.ToUpperInvariant() -and $got.ToLowerInvariant() -ne $p.Sha256.ToLowerInvariant()) {
    Remove-Item -LiteralPath $zip -Force
    throw "$name download does NOT match its pinned fingerprint. Deleted it. Not continuing."
  }
  Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $Tools $name) -Force
  Remove-Item -LiteralPath $zip -Force
  Write-Host "  $name verified and unpacked."
}

try {
  Say 'Real restore drill. This window is a throwaway copy of Windows: close it when you are finished.'

  # 0. Refuse early if any fingerprint is missing, before anything is downloaded.
  $missing = @($Pinned.Keys | Where-Object { $Pinned[$_].Sha256 -eq 'FILL-ME' })
  if ($missing.Count) { throw "Not starting: fingerprint(s) still 'FILL-ME' for: $($missing -join ', '). Edit sandbox-drill.ps1 on your PC (README.md explains)." }

  # 1. Tools
  New-Item -ItemType Directory -Force -Path $Tools, $Work, $Drop | Out-Null
  foreach ($n in 'Node', 'MinGit', 'Age') { Install-Tool $n }
  $dirs = foreach ($exe in 'node.exe', 'git.exe', 'age.exe', 'age-keygen.exe') {
    $f = Get-ChildItem -LiteralPath $Tools -Recurse -Filter $exe -File | Select-Object -First 1
    if (-not $f) { throw "Could not find $exe after unpacking." }
    $f.DirectoryName
  }
  $node = (Get-ChildItem -LiteralPath $Tools -Recurse -Filter node.exe -File | Select-Object -First 1).FullName
  $toolPath = (($dirs | Select-Object -Unique) -join ';')
  # bsdtar (tar.exe) ships with Windows; the drill needs it for Paperclip archives.

  # 2. The drill code (read-only GitHub token; typed hidden, kept in memory only)
  Say "Step 1 of 3: get the drill program from GitHub ($Repo, branch $Branch)."
  $tokSec = Read-Secret 'GitHub read-only token for the agent-estate repository'
  $tok = ConvertTo-PlainOnce $tokSec
  try {
    $zipPath = Join-Path $env:TEMP 'estate.zip'
    Invoke-WebRequest -Uri "https://api.github.com/repos/$Repo/zipball/$Branch" -OutFile $zipPath -UseBasicParsing `
      -Headers @{ Authorization = "Bearer $tok"; 'User-Agent' = 'estate-sandbox-drill'; Accept = 'application/vnd.github+json' }
  } finally { $tok = $null; $tokSec.Dispose() }
  $src = Join-Path $Work 'src'
  Expand-Archive -LiteralPath $zipPath -DestinationPath $src -Force
  Remove-Item -LiteralPath $zipPath -Force
  $drill = Get-ChildItem -LiteralPath $src -Recurse -Filter real-drill.mjs -File | Select-Object -First 1
  if (-not $drill) { throw 'real-drill.mjs was not in the download.' }

  # 3. The backups
  Say "Step 2 of 3: get your backup files."
  Write-Host "  Open Edge in this window, download your newest backup files, and save them in:"
  Write-Host "    $Drop" -ForegroundColor Green
  Write-Host "  Kinds: Paperclip .age, Hermes/OpenClaw .enc (in hermes\ and openclaw\ subfolders or hermes-*/openclaw-* prefixes), BrowserNode .ocbackup, Ward Flow .bundle"
  Read-Host '  Press Enter when the files are there' | Out-Null
  $found = @{}
  foreach ($k in 'paperclip', 'browsernode') {
    $found[$k] = [bool](Get-ChildItem -LiteralPath $Drop -Filter $KeyExt[$k] -File -ErrorAction SilentlyContinue)
  }
  $hasBundle = [bool](Get-ChildItem -LiteralPath $Drop -Filter '*.bundle' -File -ErrorAction SilentlyContinue)
  # Configure only the kinds that have a file, so absent kinds are skipped rather than failed.
  $cfg = @{}
  foreach ($k in 'paperclip', 'browsernode') { if ($found[$k]) { $cfg[$k] = $Drop } }
  if ($hasBundle) { $cfg['wardflow'] = $Drop }

  # Split *.enc by hermes/openclaw subfolder or filename prefix so real-drill.mjs restores each separately.
  $topEnc = @(Get-ChildItem -LiteralPath $Drop -Filter '*.enc' -File -ErrorAction SilentlyContinue)
  foreach ($sub in 'hermes', 'openclaw') {
    $subDir = Join-Path $Drop $sub
    $subFiles = @(if (Test-Path -LiteralPath $subDir -PathType Container) { Get-ChildItem -LiteralPath $subDir -Filter '*.enc' -File -ErrorAction SilentlyContinue })
    $prefixed = @($topEnc | Where-Object { $_.Name -match "(?i)^${sub}-" })
    if ($prefixed.Count -gt 0) {
      $stage = Join-Path $Work "staged-$sub"
      New-Item -ItemType Directory -Force -Path $stage | Out-Null
      foreach ($f in @($subFiles + $prefixed)) {
        Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $stage $f.Name) -Force
        $shaFile = $f.FullName + '.sha256'
        if (Test-Path -LiteralPath $shaFile -PathType Leaf) { Copy-Item -LiteralPath $shaFile -Destination (Join-Path $stage ($f.Name + '.sha256')) -Force }
      }
      $cfg[$sub] = $stage
    } elseif ($subFiles.Count -gt 0) {
      $cfg[$sub] = $subDir
    }
  }
  $otherEnc = @($topEnc | Where-Object { $_.Name -notmatch '(?i)^(hermes|openclaw)-' })
  if ($otherEnc.Count -gt 0) {
    $stageOther = Join-Path $Work 'staged-ocenc'
    New-Item -ItemType Directory -Force -Path $stageOther | Out-Null
    foreach ($f in $otherEnc) {
      Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $stageOther $f.Name) -Force
      $shaFile = $f.FullName + '.sha256'
      if (Test-Path -LiteralPath $shaFile -PathType Leaf) { Copy-Item -LiteralPath $shaFile -Destination (Join-Path $stageOther ($f.Name + '.sha256')) -Force }
    }
    $cfg['ocenc'] = $stageOther
  }
  $found['ocenc'] = [bool]($cfg.ContainsKey('hermes') -or $cfg.ContainsKey('openclaw') -or $cfg.ContainsKey('ocenc'))
  if ($cfg.Count -eq 0) { throw "No backup files found in $Drop." }
  $cfgPath = Join-Path $env:TEMP 'drill.json'
  ($cfg | ConvertTo-Json) | Set-Content -LiteralPath $cfgPath -Encoding ASCII

  # 4. Keys (only for kinds that have a file), then run
  Say 'Step 3 of 3: keys. Only asked for the kinds you downloaded.'
  $secrets = @{}
  foreach ($k in $KeyEnv.Keys) {
    if ($found[$k]) { $secrets[$k] = Read-Secret $KeyAsk[$k] } else { Write-Host "  No $k backup found; skipping its key." }
  }

  Say 'Running the drill. Backups are opened in a temporary folder that is wiped after each one.'
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $node
  $psi.Arguments = ('"{0}" --config "{1}" --apply' -f $drill.FullName, $cfgPath)
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['PATH'] = "$toolPath;$env:SystemRoot\System32;$env:SystemRoot"
  foreach ($k in $secrets.Keys) { $psi.EnvironmentVariables[$KeyEnv[$k]] = ConvertTo-PlainOnce $secrets[$k] }  # child only
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $out = $proc.StandardOutput.ReadToEnd()
  $proc.WaitForExit()
  $code = $proc.ExitCode
  # zero the secrets now the child is done
  foreach ($k in @($psi.EnvironmentVariables.Keys)) { if ($k -like 'DRILL_*') { $psi.EnvironmentVariables[$k] = '' } }
  foreach ($s in $secrets.Values) { $s.Dispose() }
  $secrets = $null; $psi = $null; [GC]::Collect()

  Say 'Result (counts only):'
  Write-Host $out
  try {
    $r = $out.Trim().Split("`n")[-1] | ConvertFrom-Json
    foreach ($k in $r.kinds) {
      $state = if ($k.skipped) { 'skipped' } elseif ($k.ok) { 'OK' } else { 'FAILED' }
      $why = if ($k.reason) { " - $($k.reason)" } else { '' }
      Write-Host ("  {0,-18} {1,-8} {2} file(s){3}" -f $k.kind, $state, $k.files, $why)
    }
    Write-Host ''
    if ($r.ok) { Write-Host 'DRILL PASSED.' -ForegroundColor Green } else { Write-Host 'DRILL FAILED: see the lines above.' -ForegroundColor Red }
  } catch { Write-Host "Could not read the result (exit code $code)." -ForegroundColor Red }
  $err = $errTask.Result; if ($err) { Write-Host $err }
  Write-Host ''
  Write-Host 'Done. Close this window to throw the sandbox (and every file in it) away.'
} catch {
  Write-Host ''
  Write-Host "STOPPED: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Nothing was restored. Close this window to throw the sandbox away.'
}
