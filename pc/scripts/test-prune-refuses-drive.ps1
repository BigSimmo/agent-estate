# JOSA-953 b: the backup pruner must refuse every spelling of a Google Drive path. Dry-run only; nothing is deleted.
$script = Join-Path $PSScriptRoot 'prune-paperclip-backups.ps1'
$bad = @('G:\My Drive\x', 'G:/My Drive/x', 'G:', 'g:\anything', '\\?\G:\My Drive\x', 'H:\My Drive\Backups', 'C:\Users\x\Google Drive\b', 'C:\Users\x\GoogleDriveFS\b', '\\server\share\My Drive', 'https://drive.google.com/drive/folders/abc')
$fail = 0
foreach ($d in $bad) {
  $refused = $false
  try { & $script -BackupDir $d -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { $refused = $_.Exception.Message -match 'refusing Google Drive or non-allowlisted' }
  if (-not $refused) { Write-Output "FAIL not refused: $d"; $fail++ }
}
# A normal temp folder must not be refused as Drive.
$tmp = Join-Path $env:TEMP 'prune-test-empty'; New-Item -ItemType Directory -Force $tmp | Out-Null
try { & $script -BackupDir $tmp -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { if ($_.Exception.Message -match 'refusing Google Drive or non-allowlisted') { Write-Output "FAIL wrongly refused: $tmp"; $fail++ } }
# A junction whose target is a "My Drive" folder must be refused too.
$drv = Join-Path $env:TEMP 'prune-test-fake\My Drive\b'; New-Item -ItemType Directory -Force $drv | Out-Null
$jx = Join-Path $env:TEMP 'prune-test-junction'; if (Test-Path $jx) { cmd /c rmdir "$jx" | Out-Null }
cmd /c mklink /J "$jx" "$drv" | Out-Null
$refused = $false
try { & $script -BackupDir $jx -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { $refused = $_.Exception.Message -match 'refusing Google Drive or non-allowlisted' }
if (-not $refused) { Write-Output "FAIL junction to Drive not refused"; $fail++ }
cmd /c rmdir "$jx" | Out-Null
# Bypasses found in review of PR 115: relative path, parent junction, admin share, PSDrive, path outside the allowlist.
function Expect-Refused($label, [scriptblock]$run) {
  $r = $false; try { & $run | Out-Null } catch { $r = $_.Exception.Message -match 'refusing Google Drive or non-allowlisted' }
  if (-not $r) { Write-Output "FAIL not refused: $label"; $script:fail++ }
}
$log = Join-Path $env:TEMP 'prune-test.log'
$fakeBack = Join-Path $env:TEMP 'prune-test-fake\My Drive\b'
Push-Location (Join-Path $env:TEMP 'prune-test-fake\My Drive')
Expect-Refused 'relative path inside My Drive' { & $script -BackupDir 'b' -DryRun -LogPath $log }
Pop-Location
$pj = Join-Path $env:TEMP 'prune-test-parentjx'; if (Test-Path $pj) { cmd /c rmdir "$pj" | Out-Null }
cmd /c mklink /J "$pj" (Join-Path $env:TEMP 'prune-test-fake\My Drive') | Out-Null
Expect-Refused 'parent junction to Drive' { & $script -BackupDir (Join-Path $pj 'b') -DryRun -LogPath $log }
cmd /c rmdir "$pj" | Out-Null
$unc = '\\localhost\' + ($env:TEMP.Substring(0,1)) + '$' + $env:TEMP.Substring(2) + '\prune-test-fake\My Drive\b'
Expect-Refused 'admin share' { & $script -BackupDir $unc -DryRun -LogPath $log }
New-PSDrive -Name PruneBk -PSProvider FileSystem -Root (Join-Path $env:TEMP 'prune-test-fake\My Drive') -ErrorAction SilentlyContinue | Out-Null
Expect-Refused 'PSDrive into Drive' { & $script -BackupDir 'PruneBk:\b' -DryRun -LogPath $log }
Remove-PSDrive PruneBk -ErrorAction SilentlyContinue
Expect-Refused 'outside allowlist' { & $script -BackupDir 'C:\Windows\Temp' -DryRun -LogPath $log }
if ($fail) { exit 1 }
Write-Output 'OK all Drive path forms refused'
