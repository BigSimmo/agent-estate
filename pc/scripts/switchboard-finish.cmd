@echo off
setlocal
title Switchboard trial - finish protected setup
echo Windows staging is complete. Keep your 1Password desktop app open and unlocked.
echo It creates only the three trial items and their read-only, seven-day readers.
echo It does not start the trial. Never type a password or token in this window.
echo.
echo Press Enter to request elevation and finish setup, or close this window to cancel.
pause >nul
"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$p=Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -WorkingDirectory 'C:\Windows\System32' -Verb RunAs -Wait -PassThru -ArgumentList '-NoLogo -NoProfile -Command & { $ErrorActionPreference=''Stop''; $f=''C:\Program Files\SwitchboardTrial\owner-v1\switchboard-owner.ps1''; try { $lock=[IO.File]::Open($f,''Open'',''Read'',''Read''); if ((Get-FileHash -LiteralPath $f).Hash -cne ''BA5EF3FA2AB660B69982E4771E2D4AFBE820CDF3AB5085BC4F7793236EBD4D46'') {exit 34}; & $f -Action Setup; exit 0 } catch {if ($_.Exception.Message -like ''Trial provisioning stopped during vault preflight.*''){exit 35}; if ($_.Exception.Message -like ''*provisioning already attempted*''){exit 36}; if ($_.Exception.Message -like ''*Stop or unavailable*''){exit 37}; exit 32} finally { if ($lock){$lock.Dispose()} } }'; if (!$p){exit 31}; exit $p.ExitCode"
set "result=%errorlevel%"
if "%result%"=="35" echo The desktop vault check failed before any credential was created.
if "%result%"=="36" echo A previous attempt has a protected record and cannot be repeated.
if "%result%"=="37" echo Stop check unavailable or stopped.
if not "%result%"=="0" (
  echo Setup stopped with status %result%. Please leave the records in place and tell Codex it stopped. Do not retry.
) else (
  echo Verified all three readers. Tell Codex that the setup passed. The Worker is still off.
)
pause
