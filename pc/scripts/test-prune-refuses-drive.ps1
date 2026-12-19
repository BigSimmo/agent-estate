# JOSA-953 b: the backup pruner must refuse every spelling of a Google Drive path. Dry-run only; nothing is deleted.
$script = Join-Path $PSScriptRoot 'prune-paperclip-backups.ps1'
$bad = @('G:\My Drive\x', 'G:/My Drive/x', 'G:', 'g:\anything', '\\?\G:\My Drive\x', 'H:\My Drive\Backups', 'C:\Users\x\Google Drive\b', 'C:\Users\x\GoogleDriveFS\b', '\\server\share\My Drive', 'https://drive.google.com/drive/folders/abc')
$fail = 0
foreach ($d in $bad) {
  $refused = $false
  try { & $script -BackupDir $d -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { $refused = $_.Exception.Message -match 'refusing Google Drive' }
  if (-not $refused) { Write-Output "FAIL not refused: $d"; $fail++ }
}
# A normal temp folder must not be refused as Drive.
$tmp = Join-Path $env:TEMP 'prune-test-empty'; New-Item -ItemType Directory -Force $tmp | Out-Null
try { & $script -BackupDir $tmp -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { if ($_.Exception.Message -match 'refusing Google Drive') { Write-Output "FAIL wrongly refused: $tmp"; $fail++ } }
# A junction whose target is a "My Drive" folder must be refused too.
$drv = Join-Path $env:TEMP 'prune-test-fake\My Drive\b'; New-Item -ItemType Directory -Force $drv | Out-Null
$jx = Join-Path $env:TEMP 'prune-test-junction'; if (Test-Path $jx) { cmd /c rmdir "$jx" | Out-Null }
cmd /c mklink /J "$jx" "$drv" | Out-Null
$refused = $false
try { & $script -BackupDir $jx -DryRun -LogPath (Join-Path $env:TEMP 'prune-test.log') | Out-Null } catch { $refused = $_.Exception.Message -match 'refusing Google Drive' }
if (-not $refused) { Write-Output "FAIL junction to Drive not refused"; $fail++ }
cmd /c rmdir "$jx" | Out-Null
if ($fail) { exit 1 }
Write-Output 'OK all Drive path forms refused'
