@echo off
setlocal
title Switchboard trial - one-time 1Password setup
echo Press Enter to request Windows elevation, stage the reviewed files and use 1Password desktop.
echo It creates only the three trial items and their read-only, seven-day readers.
echo It does not start the trial. Never type a password or token in this window.
echo.
echo Close this window to leave everything unchanged.
pause >nul
"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$p=Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -WorkingDirectory 'C:\Windows\System32' -Verb RunAs -Wait -PassThru -ArgumentList '-NoLogo -NoProfile -Command & { $ErrorActionPreference=''Stop''; $source=''D:\Worktrees\switchboard-host\pc\scripts\switchboard-owner.ps1''; $target=''C:\Program Files\SwitchboardTrial\owner-v1\switchboard-owner.ps1''; $hash=''BA5EF3FA2AB660B69982E4771E2D4AFBE820CDF3AB5085BC4F7793236EBD4D46''; $code=31; try { $srcLock=[IO.File]::Open($source,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $source).Hash -cne $hash) {exit 34}; Write-Host ''Checking the three Windows readers and staging the reviewed files.''; $status=@(& $source -Action Stage); if (@($status | Where-Object {$_ -like ''Owner setup staged.*''}).Count -ne 1){exit 31}; $lock=[IO.File]::Open($target,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $target).Hash -cne $hash) {exit 34}; $code=32; Write-Host ''Approve the 1Password desktop request to set up the trial readers.''; & $target -Action Setup; exit 0 } catch {exit $code} finally { if ($lock){$lock.Dispose()}; if ($srcLock){$srcLock.Dispose()} } }'; if (!$p){exit 31}; exit $p.ExitCode"
set "result=%errorlevel%"
if not "%result%"=="0" (
  echo Setup stopped with status %result%. Please leave the records in place and tell Codex it stopped. Do not retry.
) else (
  echo Verified all three readers. Tell Codex that the setup passed. The Worker is still off.
)
pause
