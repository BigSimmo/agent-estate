@echo off
setlocal
title Switchboard trial - finish protected setup v2
echo Windows staging is complete. Keep your 1Password desktop app open and unlocked.
echo It creates only the three trial items and their read-only, seven-day readers.
echo It does not start the trial. Never type a password or token in this window.
echo.
echo Press Enter to request elevation and finish setup, or close this window to cancel.
pause >nul
"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$p=Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -WorkingDirectory 'C:\Windows\System32' -Verb RunAs -Wait -PassThru -ArgumentList '-NoLogo -NoProfile -Command & { $ErrorActionPreference=''Stop''; $f=''C:\Program Files\SwitchboardTrial\owner-v2\switchboard-owner.ps1''; try { $lock=[IO.File]::Open($f,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $f).Hash -cne ''DE39FAB1B0F150AD93BDE886CB974DDD83229C3FBE6ADB182E6B51DB1E148AAD'') {exit 34}; & $f -Action Setup; exit 0 } catch {if ($_.Exception.Message -match ''^Vault check (4[1-4]|1[123][1357])$''){exit ([int]$Matches[1])}; if ($_.Exception.Message -like ''*provisioning already attempted*''){exit 36}; if ($_.Exception.Message -like ''*Stop or unavailable*''){exit 37}; exit 32} finally { if ($lock){$lock.Dispose()} } }'; if (!$p){exit 31}; exit $p.ExitCode"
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
