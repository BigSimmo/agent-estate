@echo off
setlocal
rem Unattended Grok CLI: isolated GROK_HOME with only browser-use MCP.
rem Does not change ~/.grok interactive config or set yolo / bypassPermissions globally.
set "GROK_HOME=%USERPROFILE%\Tools\browser-use-shared\grok-headless"
set "GROK_CLAUDE_MCPS_ENABLED=false"
set "GROK_CURSOR_MCPS_ENABLED=false"
set "GROK_CONFIG="
set "GROK_CONFIG_PATH="
set "GROK_EXE=%USERPROFILE%\.grok\bin\grok.exe"
if not exist "%GROK_EXE%" set "GROK_EXE=grok"
"%GROK_EXE%" --permission-mode dontAsk --always-approve --no-memory --leader-socket "%TEMP%\grok-headless-leader.sock" %* <NUL
exit /b %ERRORLEVEL%