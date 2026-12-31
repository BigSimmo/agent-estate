<#
 Registers (or removes) the scheduled task "Estate monthly real restore drill".

   .\install-monthly-drill.ps1                 # same as -WhatIf: prints what WOULD be registered, changes nothing
   .\install-monthly-drill.ps1 -Install        # registers the task; refuses if one with that name already exists
   .\install-monthly-drill.ps1 -Undo           # removes only that task

 The task runs on day 1 of each month at 10:00 (this PC's local time, so the PC must be on Perth time), as the
 current user, not elevated. If the PC was off at 10:00 it runs when next available. A failed run routes one generic RED note via notify-josh;
 -NoAlert turns that off. It writes receipts to
 -ReceiptDir; with -Post it also posts counts to the hub (off by default). No secrets are stored in the task or in
 these scripts. The config and receipts default to %USERPROFILE%\.estate-drill, not AppData: a folder that a packaged
 desktop app creates under AppData is private to that app, so Task Scheduler would not see it.
#>
[CmdletBinding()]
param(
  [switch]$WhatIf,
  [switch]$Install,
  [switch]$Undo,
  [switch]$Post,
  [switch]$AlertOnFailure,
  [switch]$NoAlert,
  [string]$HubUrl = 'https://edge.joshsimpson.me/api/backup-gate',
  [string]$ConfigPath,
  [string]$ReceiptDir,
  [string]$RepoPath
)
$ErrorActionPreference = 'Stop'
# Defaults are computed here, not in the param block: Windows PowerShell 5.1 can leave $PSScriptRoot empty or fail to
# resolve it while defaults are bound, which broke the default -WhatIf preview unless -RepoPath was given.
# Only 5.1-compatible syntax below (no ??, ?:, ?., -Parallel).
$here = $PSScriptRoot
if ([string]::IsNullOrEmpty($here)) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrEmpty($RepoPath)) { $RepoPath = [System.IO.Path]::GetFullPath((Join-Path $here '..\..\..')) }
$dataRoot = Join-Path $env:USERPROFILE '.estate-drill'
if ([string]::IsNullOrEmpty($ConfigPath)) { $ConfigPath = Join-Path $dataRoot 'monthly-drill.json' }
if ([string]::IsNullOrEmpty($ReceiptDir)) { $ReceiptDir = Join-Path $dataRoot 'receipts' }
$TaskName = 'Estate monthly real restore drill'
$Wrapper  = Join-Path $RepoPath 'pc\scripts\backup-gate\monthly-drill-wrapper.ps1'

if ($Install -and $Undo) { throw 'Use only one of -Install or -Undo.' }
if (-not $Install -and -not $Undo) { $WhatIf = $true }   # safe default

$tz = (Get-TimeZone).Id
if ($tz -ne 'W. Australia Standard Time') {
  Write-Warning "This PC's time zone is '$tz', not 'W. Australia Standard Time' (Perth). The task fires at 10:00 on THIS PC's clock."
}

function Escape-Xml([string]$s) { [System.Security.SecurityElement]::Escape($s) }

# Quote one argument for a Windows command line.
function Q([string]$s) { '"' + ($s -replace '"', '\"') + '"' }

$arguments = '-NoProfile -ExecutionPolicy Bypass -File {0} -RepoPath {1} -ConfigPath {2} -ReceiptDir {3}' -f (Q $Wrapper), (Q $RepoPath), (Q $ConfigPath), (Q $ReceiptDir)
if ($Post) { $arguments += ' -Post -HubUrl {0}' -f (Q $HubUrl) }
if ($NoAlert) { $arguments += ' -NoAlert' }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$now = Get-Date
$first = (Get-Date -Year $now.Year -Month $now.Month -Day 1 -Hour 10 -Minute 0 -Second 0 -Millisecond 0).AddMonths(1)
$start = $first.ToString("yyyy-MM-dd'T'HH:mm:ss")
$months = ('January','February','March','April','May','June','July','August','September','October','November','December' | ForEach-Object { "<$_/>" }) -join ''

$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Monthly restore drill of the real backups. Writes a receipt; posts counts to the edge hub only if installed with -Post.</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>$start</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByMonth><DaysOfMonth><Day>1</Day></DaysOfMonth><Months>$months</Months></ScheduleByMonth>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>$(Escape-Xml $user)</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>powershell.exe</Command><Arguments>$(Escape-Xml $arguments)</Arguments></Exec>
  </Actions>
</Task>
"@

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

if ($Undo) {
  if ($WhatIf) { Write-Host "WhatIf: would unregister the task '$TaskName' (only that task). Exists now: $([bool]$existing)"; return }
  if (-not $existing) { Write-Host "No task named '$TaskName'; nothing to remove."; return }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Removed '$TaskName'."
  return
}

if ($WhatIf) {
  Write-Host "WhatIf: nothing is changed. Would register scheduled task '$TaskName':"
  Write-Host "  When      : day 1 of every month at 10:00 local time (first run $start); run as soon as possible if missed"
  Write-Host "  Who       : $user (not elevated, only when logged on)"
  Write-Host "  Limits    : stop after 2 hours; if already running, skip the new start"
  Write-Host "  Command   : powershell.exe $arguments"
  Write-Host "  Wrapper   : fetches the newest backups, then runs real-drill.mjs once per kind through agentvault"
  Write-Host "  Hub post  : $(if ($Post) { "ON, to $HubUrl" } else { 'off' })"
  Write-Host "  Fail alert: $(if ($NoAlert) { 'off' } else { 'ON, one RED note via the installed notify-josh' })"
  Write-Host "  Config    : $ConfigPath (exists: $(Test-Path -LiteralPath $ConfigPath)); see monthly-drill.example.json"
  Write-Host "  Receipts  : $ReceiptDir"
  Write-Host "  Task exists already: $([bool]$existing)"
  Write-Host "Run with -Install to register it."
  return
}

# -Install
if ($existing) { throw "A task named '$TaskName' already exists. Run with -Undo first, then -Install again." }
if (-not (Test-Path -LiteralPath $Wrapper)) { throw "Wrapper not found: $Wrapper (check -RepoPath)." }
if (-not (Test-Path -LiteralPath $ConfigPath)) { throw "Drill config not found: $ConfigPath (check -ConfigPath)." }
Register-ScheduledTask -TaskName $TaskName -Xml $xml | Out-Null
Write-Host "Registered '$TaskName'. First run: $start. Remove it with -Undo."
