<#
 Registers (or removes) the scheduled task "Estate monthly PC care".
   .\install-pc-care-task.ps1                          # preview only
   .\install-pc-care-task.ps1 -Install [-Notify <notify-josh.ps1>]
   .\install-pc-care-task.ps1 -Undo                    # removes only that task
 Day 3 of each month, 10:30, as the signed-in user, not elevated. -Install copies the report scripts to
 %USERPROFILE%\Tools\pc-care so a change of branch in a checkout can't change what runs. Run -Undo then -Install to
 refresh the copy (also after a Node re-lock). Reports: %LOCALAPPDATA%\pc-care.
#>
param([switch]$Install, [switch]$Undo, [string]$Notify = '')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($Install -and $Undo) { throw 'Use only one of -Install or -Undo.' }
$name = 'Estate monthly PC care'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$scripts = Split-Path -Parent $here
$tools = if ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'Tools\pc-care' } else { '' }

if ($Undo) {
  if (Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false; "Removed '$name'." }
  else { "No task named '$name'." }
  return
}
if (-not $Install) { "Preview: would copy the scripts to $tools and register '$name' (day 3, 10:30). Nothing changed."; return }
if (-not $tools) { throw 'USERPROFILE is not set.' }
if (-not $env:ProgramFiles) { throw 'ProgramFiles is not set.' }
if (-not $env:SystemRoot) { throw 'SystemRoot is not set.' }
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
if (Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue) { throw "A task named '$name' already exists. Run -Undo first." }
if ($Notify) {
  if (-not (Test-Path -LiteralPath $Notify -PathType Leaf)) { throw "Notify script not found: $Notify" }
  $Notify = (Resolve-Path -LiteralPath $Notify).ProviderPath
}
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw "Node not found: $node" }
$switchboard = Join-Path $scripts 'switchboard-service.ps1'
if (-not (Test-Path -LiteralPath $switchboard -PathType Leaf)) { throw "Messaging script not found: $switchboard (run from a repository checkout)." }
$pin = [regex]::Match((Get-Content -Raw -LiteralPath $switchboard), "(?im)^\`$NodePin='([0-9A-F]{64})'").Groups[1].Value.ToUpperInvariant()
if (-not $pin) { throw 'Could not read the Node lock from switchboard-service.ps1' }
foreach ($dir in 'pc-care', 'new-pc-kit') {
  $srcDir = Join-Path $scripts $dir
  $dstDir = Join-Path $tools "code\$dir"
  if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) { throw "Source folder not found: $srcDir" }
  if ([IO.Path]::GetFullPath($srcDir).TrimEnd('\') -ieq [IO.Path]::GetFullPath($dstDir).TrimEnd('\')) {
    throw 'Run install-pc-care-task.ps1 from a repository checkout, not from the installed Tools copy.'
  }
}

$report = Join-Path $tools 'code\pc-care\pc-care-report.mjs'
$vbs = Join-Path $tools 'run-hidden.vbs'
$pathsToCheck = @($node, $report, $vbs, $wscript)
if ($Notify) { $pathsToCheck += $Notify }
foreach ($p in $pathsToCheck) {
  # Reject characters that could break VBScript string literals, CreateProcess quoting, or WScript.Shell.Run env expansion.
  if ($p -match '["\r\n\0%]' -or $p.EndsWith('\')) { throw "Path contains unsupported character for scheduled task: $p" }
}

function Escape-Xml([string]$s) { [System.Security.SecurityElement]::Escape($s) }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$now = Get-Date
$first = Get-Date -Year $now.Year -Month $now.Month -Day 3 -Hour 10 -Minute 30 -Second 0 -Millisecond 0
if ($first -le $now) { $first = $first.AddMonths(1) }
$start = $first.ToString("yyyy-MM-dd'T'HH:mm:ss")
$months = ('January','February','March','April','May','June','July','August','September','October','November','December' | ForEach-Object { "<$_/>" }) -join ''
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Monthly PC care report and rebuild-kit check. Reads only; writes one report.</Description></RegistrationInfo>
  <Triggers><CalendarTrigger><StartBoundary>$start</StartBoundary><Enabled>true</Enabled>
    <ScheduleByMonth><DaysOfMonth><Day>3</Day></DaysOfMonth><Months>$months</Months></ScheduleByMonth></CalendarTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>$(Escape-Xml $user)</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT1H</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
  <Actions Context="Author"><Exec><Command>$(Escape-Xml $wscript)</Command><Arguments>$(Escape-Xml ('//B //Nologo "{0}"' -f $vbs))</Arguments></Exec></Actions>
</Task>
"@

foreach ($dir in 'pc-care', 'new-pc-kit') {
  $srcDir = Join-Path $scripts $dir
  $dstDir = Join-Path $tools "code\$dir"
  New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
  Get-ChildItem -LiteralPath $srcDir -File | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $dstDir $_.Name) -Force
  }
}
Set-Content -LiteralPath (Join-Path $tools 'code\node-pin.txt') -Value $pin -Encoding ASCII
$command = '""{0}"" ""{1}""' -f $node, $report
if ($Notify) { $command += ' --notify ""{0}""' -f $Notify }
Set-Content -LiteralPath $vbs -Encoding Unicode -Value @(
  'Set s = CreateObject("WScript.Shell")',
  ('WScript.Quit s.Run("{0}", 0, True)' -f $command))

Register-ScheduledTask -TaskName $name -TaskPath '\' -Xml $xml | Out-Null
"Registered '$name'. First run: $start. Undo: .\install-pc-care-task.ps1 -Undo"
