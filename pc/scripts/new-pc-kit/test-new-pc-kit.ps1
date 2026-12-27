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
    wingetPackages = @(@{ id = 'NonExistent.SyntheticPkg'; version = '1.2.3'; purpose = 'test' })
    repositories = @(@{ name = 'syn-repo'; remote = 'https://example.invalid/repo.git'; branch = 'main'; target = (Join-Path $tmp 'syn-repo') })
    configDirectories = @(@{ name = 'syn-cfg'; target = (Join-Path $tmp 'syn-cfg'); source = 'bundle' })
    scheduledTaskGroups = @(@{ group = 'syn'; tasks = @('NonExistent_Synthetic_Task'); source = 'xml' })
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $synManifest -Encoding UTF8

  $out1 = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $synManifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($out1.mode -ne 'dry-run') { throw "Expected dry-run mode, got $($out1.mode)" }
  if (-not ($out1.steps | Where-Object { $_.action -like '*NonExistent.SyntheticPkg --exact --version 1.2.3' })) { throw 'Pinned version missing from the dry-run step' }
  if ($out1.pendingOwner -ne 1) { throw "Expected 1 pendingOwner, got $($out1.pendingOwner)" }
  if ($out1.failed -ne 0) { throw "Expected 0 failed, got $($out1.failed)" }
  if (Test-Path -LiteralPath (Join-Path $tmp 'syn-repo')) { throw 'Dry-run created syn-repo!' }

  # Idempotent second run produces identical counts
  $out2 = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $synManifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($out1.totalSteps -ne $out2.totalSteps -or $out1.planned -ne $out2.planned) {
    throw 'Dry-run is not idempotent!'
  }

  # Real example manifest parses & dry-runs cleanly (counts only; SkipSystemProbe avoids slow winget under load)
  $realOut = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $manifest -RepoRoot (Join-Path $tmp 'repos') -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($realOut.mode -ne 'dry-run' -or $realOut.failed -ne 0) {
    throw "Example manifest dry-run failed: mode=$($realOut.mode) failed=$($realOut.failed)"
  }

  # Regression tests for Codex review findings (#382):
  # (a) -Apply -Json stays valid JSON even when winget and git write noisy progress text to stdout/stderr.
  # (b) Git fallback discovers %ProgramFiles%\Git\cmd\git.exe even when git is absent from PATH;
  #     PATH refresh helper is called after winget installs.
  $shimDir = Join-Path $tmp 'shims'
  $fakePf = Join-Path $tmp 'pf'
  $fakeGitDir = Join-Path $fakePf 'Git\cmd'
  New-Item -ItemType Directory -Force -Path $shimDir, $fakeGitDir | Out-Null
  "@echo off`r`nif `"%1`"==`"list`" (echo Name Id Version`r`nexit /b 0)`r`necho Downloading package progress...`r`necho noisy-stderr 1>&2`r`nexit /b 0" | Set-Content -LiteralPath (Join-Path $shimDir 'winget.cmd') -Encoding ASCII
  "@echo off`r`necho Cloning into synthetic...`r`necho clone-stderr 1>&2`r`nexit /b 0" | Set-Content -LiteralPath (Join-Path $shimDir 'git.cmd') -Encoding ASCII
  # Use a wrapper script that invokes New-PcKit.ps1 with PATH limited to shimDir (winget + noisy git) so no real installs occur.
  $applyManifest = Join-Path $tmp 'apply-manifest.json'
  @{
    schema = 'new-pc-kit/v1'
    signIns = @()
    wingetPackages = @(@{ id = 'Synthetic.Tool'; purpose = 'test' })
    repositories = @(@{ name = 'syn-clone'; remote = 'https://example.invalid/syn.git'; branch = 'main'; target = (Join-Path $tmp 'syn-clone-target') })
    configDirectories = @()
    scheduledTaskGroups = @()
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $applyManifest -Encoding UTF8

  $applyRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "`$env:PATH = '$shimDir'; & '$script' -ManifestPath '$applyManifest' -Apply -AllowExistingPc -Json" | Out-String
  $applyJson = $applyRaw | ConvertFrom-Json
  if ($applyJson.mode -ne 'apply' -or $applyJson.ok -ne 2 -or $applyJson.failed -ne 0) {
    throw "Noisy -Apply -Json test failed: $applyRaw"
  }

  # A drive this machine lacks is reported as blocked, not a crash.
  $freeDrive = 'ZYXWVUTSRQ'.ToCharArray() | Where-Object { -not (Test-Path -LiteralPath "$($_):\") } | Select-Object -First 1
  $driveManifest = Join-Path $tmp 'drive-manifest.json'
  @{
    schema = 'new-pc-kit/v1'
    signIns = @()
    wingetPackages = @()
    repositories = @(@{ name = 'syn-drive'; remote = 'https://example.invalid/syn.git'; branch = 'main'; target = "$($freeDrive):\Repos\syn" })
    configDirectories = @()
    scheduledTaskGroups = @()
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $driveManifest -Encoding UTF8
  $driveOut = powershell -NoProfile -ExecutionPolicy Bypass -File $script -ManifestPath $driveManifest -SkipSystemProbe -Json | Out-String | ConvertFrom-Json
  if ($driveOut.failed -ne 1 -or $driveOut.steps[0].status -ne 'blocked') { throw 'Missing drive was not reported as blocked!' }

  # -Apply refuses a PC that already has the PC worker task, even with no marker file.
  "@echo off`r`necho `"TaskName`",`"Next Run Time`",`"Status`"`r`necho `"\Paperclip_PC_Worker`",`"N/A`",`"Ready`"" | Set-Content -LiteralPath (Join-Path $shimDir 'schtasks.cmd') -Encoding ASCII
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $null = powershell -NoProfile -ExecutionPolicy Bypass -Command "`$env:PATH = '$shimDir'; `$env:USERPROFILE = '$tmp'; & '$script' -ManifestPath '$driveManifest' -Apply -Json" 2>&1
  $guardRc = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  if ($guardRc -eq 0) { throw 'Apply ran on a PC with the PC worker task!' }
  Remove-Item -LiteralPath (Join-Path $shimDir 'schtasks.cmd')

  # winget "nothing newer" exit code counts as installed, not as a failure (winget stubbed as a function).
  $stubManifest = Join-Path $tmp 'stub-manifest.json'
  @{
    schema = 'new-pc-kit/v1'
    signIns = @()
    wingetPackages = @(@{ id = 'Synthetic.Tool'; purpose = 'test' })
    repositories = @()
    configDirectories = @()
    scheduledTaskGroups = @()
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $stubManifest -Encoding UTF8
  $stubRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "function winget { if (`$args[0] -eq 'list') { `$global:LASTEXITCODE = 0; 'Name Id' } else { `$global:LASTEXITCODE = 0x8A15002B } }; & '$script' -ManifestPath '$stubManifest' -Apply -AllowExistingPc -Json" | Out-String
  $stubStep = @(($stubRaw | ConvertFrom-Json).steps | Where-Object { $_.stage -eq 'winget' })[0]
  if ($stubStep.status -ne 'ok' -or $stubStep.action -ne 'already-installed') { throw "Already-installed exit code test failed: $stubRaw" }

  # Pinned version: a different installed version must NOT skip, while the exact pinned version skips.
  $pinManifest = Join-Path $tmp 'pin-manifest.json'
  @{
    schema = 'new-pc-kit/v1'
    signIns = @()
    wingetPackages = @(@{ id = 'Synthetic.Pinned'; version = '1.2.3'; purpose = 'test' })
    repositories = @()
    configDirectories = @()
    scheduledTaskGroups = @()
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $pinManifest -Encoding UTF8
  $wrongVerRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "function winget { `$global:LASTEXITCODE = 0; 'Name Id Version Available Source', 'Pinned Synthetic.Pinned 1.2.0 1.2.3 winget' }; & '$script' -ManifestPath '$pinManifest' -Json" | Out-String
  $wrongVerStep = @(($wrongVerRaw | ConvertFrom-Json).steps | Where-Object { $_.stage -eq 'winget' })[0]
  if ($wrongVerStep.status -ne 'planned' -or $wrongVerStep.action -notlike '*--version 1.2.3') { throw "Wrong installed version falsely skipped: $wrongVerRaw" }
  $exactVerRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "function winget { `$global:LASTEXITCODE = 0; 'Name Id Version Source', 'Pinned Synthetic.Pinned 1.2.3 winget' }; & '$script' -ManifestPath '$pinManifest' -Json" | Out-String
  $exactVerStep = @(($exactVerRaw | ConvertFrom-Json).steps | Where-Object { $_.stage -eq 'winget' })[0]
  if ($exactVerStep.status -ne 'ok' -or $exactVerStep.action -ne 'skip-already-installed') { throw "Exact pinned version was not skipped: $exactVerRaw" }

  # Pinned version with a "nothing newer" exit code: a newer installed version fails (even when the pin is listed as Available
  # or is only part of the installed version), the pinned one passes.
  foreach ($case in @(
    @{ row = 'Pinned Synthetic.Pinned 1.3.0 winget'; status = 'failed' },
    @{ row = 'Pinned Synthetic.Pinned 1.3.0 1.2.3 winget'; status = 'failed' },
    @{ row = 'Pinned Synthetic.Pinned 1.2.3.1 winget'; status = 'failed' },
    @{ row = 'Pinned Synthetic.Pinned 1.2.3 winget'; status = 'ok' }
  )) {
    $newerRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "function winget { if (`$args[0] -eq 'install') { `$global:LASTEXITCODE = 0x8A15002B } else { `$global:LASTEXITCODE = 0; 'Name Id Version Available Source'; if (`$args -contains '--id') { '$($case.row)' } } }; & '$script' -ManifestPath '$pinManifest' -Apply -AllowExistingPc -Json" | Out-String
    $newerStep = @(($newerRaw | ConvertFrom-Json).steps | Where-Object { $_.stage -eq 'winget' })[0]
    if ($newerStep.status -ne $case.status) { throw "Pinned re-check wrong for [$($case.row)]: $newerRaw" }
    if ($case.status -eq 'failed' -and $newerStep.action -notlike 'another version is installed; uninstall it first*') { throw "Pinned re-check message wrong: $newerRaw" }
  }

  # Verify Resolve-GitExecutable fallback when git is missing from PATH (ProgramFiles\Git\cmd\git.exe).
  $pfCheck = Join-Path $fakePf 'Git\cmd\git.exe'
  New-Item -ItemType File -Force -Path $pfCheck | Out-Null
  $srcText = Get-Content -LiteralPath $script -Raw
  if ($srcText -notmatch 'Update-ProcessPathFromRegistry' -or $srcText -notmatch 'Resolve-GitExecutable') {
    throw 'Missing PATH refresh or git fallback helpers!'
  }
  $fallbackRaw = powershell -NoProfile -ExecutionPolicy Bypass -Command "`$env:PATH = ''; `$env:ProgramFiles = '$fakePf'; `$env:LOCALAPPDATA = '$tmp'; `$ast = [System.Management.Automation.Language.Parser]::ParseFile('$script', [ref]`$null, [ref]`$null); `$fn = `$ast.Find({ param(`$n) `$n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and `$n.Name -eq 'Resolve-GitExecutable' }, `$true).Extent.Text; Invoke-Expression `$fn; Resolve-GitExecutable" | Out-String
  if ($fallbackRaw.Trim() -ne $pfCheck) {
    throw "Git fallback failed: expected [$pfCheck], got [$($fallbackRaw.Trim())]"
  }

  Write-Output ("PASS synthetic_steps=5 real_steps={0} real_ok={1} real_planned={2} real_pending_owner={3} apply_json_clean=true git_fallback=true" -f $realOut.totalSteps, $realOut.ok, $realOut.planned, $realOut.pendingOwner)
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
