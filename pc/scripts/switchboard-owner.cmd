@echo off
setlocal
title Switchboard trial - protected setup v3
echo Press Enter to request Windows elevation, stage the reviewed files and use 1Password desktop.
echo It creates only the three trial items and their read-only, seven-day readers.
echo It does not start the trial. Never type a password or token in this window.
echo.
echo Close this window to leave everything unchanged.
pause >nul
"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$p=Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -WorkingDirectory 'C:\Windows\System32' -Verb RunAs -Wait -PassThru -ArgumentList '-NoLogo -NoProfile -Command & { $ErrorActionPreference=''Stop''; $source=''D:\Worktrees\switchboard-host-7d630568\pc\scripts\switchboard-owner.ps1''; $target=''C:\Program Files\SwitchboardTrial\owner-v3\switchboard-owner.ps1''; $hash=''548B06129709A10F60AEC81ED5446E8D33574D47E25114C89477A4427A9B6FF1''; $code=31; try { $srcLock=[IO.File]::Open($source,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $source).Hash -cne $hash) {exit 34}; Write-Host ''Checking the three Windows readers and staging the reviewed files.''; $status=@(& $source -Action Stage); if (@($status | Where-Object {$_ -like ''Owner setup staged.*''}).Count -ne 1){exit 31}; $lock=[IO.File]::Open($target,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $target).Hash -cne $hash) {exit 34}; $code=32; Write-Host ''Approve the 1Password desktop request to set up the trial readers.''; & $target -Action Setup; exit 0 } catch {if ($_.Exception.Message -match ''^Vault check (4[1-4]|1[123][1357])$''){exit ([int]$Matches[1])}; if ($_.Exception.Message -like ''*provisioning already attempted*''){exit 36}; if ($_.Exception.Message -like ''*Stop or unavailable*''){exit 37}; exit $code} finally { if ($lock){$lock.Dispose()}; if ($srcLock){$srcLock.Dispose()} } }'; if (!$p){exit 31}; exit $p.ExitCode"
set "result=%errorlevel%"
if "%result%"=="41" echo The 1Password desktop connection failed.
if "%result%"=="42" echo 1Password could not authenticate the trial account.
if "%result%"=="43" echo A trial vault could not be found or accessed.
if "%result%"=="44" echo The 1Password vault check timed out.
if "%result%"=="36" echo A previous attempt has a protected record and cannot be repeated.
if "%result%"=="37" echo Stop check unavailable or stopped.
if not "%result%"=="0" (
  echo Setup stopped with status %result%. Please leave the records in place and tell Codex it stopped. Do not retry.
) else (
  echo Verified all three readers. Tell Codex that the setup passed. The Worker is still off.
)
pause
