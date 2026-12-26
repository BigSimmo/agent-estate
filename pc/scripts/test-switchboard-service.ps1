# Installs, starts, stops and undoes the everyday Switchboard host for real, on a throwaway GitHub Windows machine.
# It uses a real separate account, real scheduled tasks and the real shared rules. The Switchboard programs are
# replaced by a harmless one that only reports what the account can see, so just their fingerprints are changed.
param([Parameter(Mandatory=$true)][string]$Rules)
$ErrorActionPreference='Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Only for a throwaway GitHub machine' }
$root='C:\Program Files\SwitchboardTrial'
$work='C:\switchboard-test'
$repo=[IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$hermes="$env:LOCALAPPDATA\hermes"
$session='Estate_Switchboard_Standing_Host'

function Step([string]$Text) { Write-Host "$([DateTime]::Now.ToString('HH:mm:ss')) $Text" }
function Wait-Until([scriptblock]$Check,[string]$What,[int]$Seconds=60) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
        try { if (& $Check) { return } } catch { }
        Start-Sleep -Milliseconds 300
    }
    if ($log -and (Test-Path -LiteralPath $log)) { Get-Content -LiteralPath $log | Write-Host }
    throw "Did not happen: $What"
}
function Invoke-Service([string]$Name,[switch]$Fails) {
    $ErrorActionPreference='Continue'
    $output=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\pc\scripts\switchboard-service.ps1" -ServiceAction $Name 2>&1 | Out-String
    $ErrorActionPreference='Stop'
    if (($LASTEXITCODE -ne 0) -ne [bool]$Fails) {
        if ($log -and (Test-Path -LiteralPath $log)) { Get-Content -LiteralPath $log | Write-Host }
        Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 60 -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'Standing_Host' } | ForEach-Object { Write-Host "$($_.Id) $($_.Message)" }
        throw "$Name ended with $LASTEXITCODE : $output"
    }
    $output
}
function Get-Seen { [IO.File]::ReadAllText($seen) | ConvertFrom-Json }
function Assert-True($Value,[string]$What) { if (!$Value) { throw "Failed: $What" } }

# --- The PC as the trial leaves it, with a harmless program ---
Step 'Prepare'
$null=& wevtutil.exe set-log Microsoft-Windows-TaskScheduler/Operational /enabled:true
$null=New-Item -ItemType Directory -Force -Path $work,"$work\pc\worker\vendor","$work\vm","C:\Users\joshs\ai-rules","$hermes\agent-pauses","$hermes\scripts\state","$hermes\hermes-agent\venv","$hermes\tools\python-3","$hermes\memories","$hermes\secrets","$env:APPDATA\OpenClawTray","$env:USERPROFILE\Tools\OpenClaw\BrowserNode","$env:USERPROFILE\Tools\OpenClaw\Integrations\gateway","$env:USERPROFILE\Private","$env:USERPROFILE\.ssh"
Copy-Item -Recurse -Path "$repo\pc\scripts" -Destination "$work\pc\scripts"
Copy-Item -Recurse -Path "$repo\vm\switchboard" -Destination "$work\vm\switchboard"
Copy-Item -Path "$repo\pc\worker\vendor\*" -Destination "$work\pc\worker\vendor"
Copy-Item -Path "$Rules\hardstops.mjs","$Rules\protect-ward-flow.mjs","$Rules\save-before-delete.mjs" -Destination 'C:\Users\joshs\ai-rules'
[IO.File]::WriteAllText("$hermes\login.txt",'synthetic')
[IO.File]::WriteAllText("$env:USERPROFILE\Private\note.txt",'synthetic')
# As on the PC: the Hermes root doesn't inherit, some folders are locked, and Python sits behind a link.
$null=& icacls.exe $hermes /inheritance:d
$null=& icacls.exe "$hermes\secrets" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
$null=New-Item -ItemType Junction -Path "$hermes\tools\python-current" -Target "$hermes\tools\python-3"
[IO.File]::WriteAllText("$hermes\hermes-agent\venv\pyvenv.cfg","home = $hermes\tools\python-current`n")
foreach ($file in "$hermes\tools\python-3\part.txt","$hermes\memories\note.txt","$hermes\secrets\note.txt","$env:APPDATA\OpenClawTray\gateways.json") { [IO.File]::WriteAllText($file,'synthetic') }
[IO.File]::WriteAllText("$env:USERPROFILE\Tools\OpenClaw\Integrations\gateway\part.mjs",'export default "synthetic"')
[IO.File]::WriteAllText("$env:USERPROFILE\.ssh\known_hosts","synthetic.example ssh-ed25519 AAAA`n")
[IO.File]::WriteAllText("$env:USERPROFILE\.ssh\config","Host hermes-cloud`n  HostName synthetic.example`n  User sample`n  IdentityFile ~/.ssh/private`n")
[IO.File]::WriteAllText("$work\report.mjs",@'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { pathToFileURL } from 'node:url'
const release = 'file:///C:/Program%20Files/SwitchboardTrial/release1/'
const { desktopStop } = await import(release + 'vm/switchboard/pc-line.mjs')
const { estopStatus } = await import(release + 'guards/protect-ward-flow.mjs')
const { checkAgentPause } = await import(release + 'guards/hardstops.mjs')
const attempt = action => { try { return action() } catch (error) { return error.code } }
const stopped = desktopStop(process.env, estopStatus, checkAgentPause)
const local = process.env.LOCALAPPDATA
const facts = {
  user: userInfo().username, home: homedir(), pid: process.ppid,
  login: attempt(() => readFileSync(local + '\\hermes\\login.txt', 'utf8')),
  part: await import(pathToFileURL(homedir() + '\\Tools\\OpenClaw\\Integrations\\gateway\\part.mjs')).then(part => part.default, error => error.code),
  tray: attempt(() => readFileSync(process.env.APPDATA + '\\OpenClawTray\\gateways.json', 'utf8')),
  python: attempt(() => readFileSync(local + '\\hermes\\tools\\python-current\\part.txt', 'utf8')),
  memories: attempt(() => readFileSync(local + '\\hermes\\memories\\note.txt', 'utf8')),
  secrets: attempt(() => readFileSync(local + '\\hermes\\secrets\\note.txt', 'utf8')),
  change: attempt(() => writeFileSync(local + '\\hermes\\login.txt', 'changed')),
  release: attempt(() => writeFileSync('C:\\Program Files\\SwitchboardTrial\\standing\\standing.json', 'changed')),
  other: attempt(() => readFileSync(process.argv[2], 'utf8')),
}
const file = local + '\\switchboard\\seen.json'
const report = () => {
  try {
    writeFileSync(file + '.tmp', JSON.stringify({ ...facts, hermes: stopped('hermes-local'), openclaw: stopped('openclaw-cloud') }))
    renameSync(file + '.tmp', file)
  } catch {}
}
setInterval(report, 200)
process.stdin.on('end', () => process.exit(0)).resume()
'@)
$code=@"
using System;using System.Diagnostics;
class Harmless { static int Main(string[] a) {
  if (a.Length != 1 || a[0] != "desktop") return 0;
  var s = new ProcessStartInfo(@"C:\Program Files\nodejs\node.exe", "\"$($work.Replace('\','\\'))\\report.mjs\" \"$("$env:USERPROFILE\Private\note.txt".Replace('\','\\'))\"");
  s.UseShellExecute = false; s.RedirectStandardInput = true;
  using (var p = Process.Start(s)) { p.WaitForExit(); return p.ExitCode; }
} }
"@
Add-Type -TypeDefinition $code -OutputAssembly "$work\harmless.exe" -OutputType ConsoleApplication
$harmless=(Get-FileHash -LiteralPath "$work\harmless.exe").Hash
$node=(Get-FileHash -LiteralPath 'C:\Program Files\nodejs\node.exe').Hash
Step "Node on this machine matches the PC's fingerprint: $($node -eq '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237')"
# Change only the fingerprints of the programs replaced above.
foreach ($file in Get-ChildItem "$work\pc\scripts\switchboard-*.ps1") {
    $text=[IO.File]::ReadAllText($file.FullName)
    $new=$text.Replace('0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C',$harmless).
        Replace('AADC85DDC2F37B5BC0A7E533E4B65D00E10A5C741E79E144364B566A5FF01E07',$harmless).
        Replace('6B56E47F762E658E744DB1585C3685086B094DFB1B4D5555C431DE1FBC8D74DE',$harmless).
        Replace('3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237',$node)
    if ($new -cne $text) { [IO.File]::WriteAllText($file.FullName,$new) }
}
$service="$work\pc\scripts\switchboard-service.ps1"
$text=[IO.File]::ReadAllText($service)
foreach ($name in 'isolation','store','owner','release','trial-tasks','desktop-trial','standing') {
    $file="switchboard-$name.ps1"
    $text=[regex]::Replace($text,"'$file'='[0-9A-F]{64}'","'$file'='$((Get-FileHash -LiteralPath "$work\pc\scripts\$file").Hash)'")
}
[IO.File]::WriteAllText($service,$text)

. "$work\pc\scripts\switchboard-isolation.ps1"
. "$work\pc\scripts\switchboard-store.ps1"
. "$work\pc\scripts\switchboard-release.ps1"
. "$work\pc\scripts\switchboard-desktop-trial.ps1"
$ids=@(Get-TrialSids)
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$null=[IO.Directory]::CreateDirectory($root,(New-TrialAcl 'S-1-5-19' -Directory))
$program=[IO.File]::ReadAllBytes("$work\harmless.exe")
New-ReaderFile "$root\switchboard-isolation.ps1" (New-TrialAcl 'S-1-5-19') ([IO.File]::ReadAllBytes("$work\pc\scripts\switchboard-isolation.ps1"))
New-ReaderFile $ProbePath (New-TrialAcl 'S-1-5-19') $program
foreach ($n in 0..2) { New-ReaderFile "$root\reader-$n.marker" (New-TrialAcl $ids[$n]) ([byte[]]@(1)) }
foreach ($name in 'SwitchboardDesktop.exe','SwitchboardSession.exe','SwitchboardSend.exe','SwitchboardGuard.exe') {
    New-ReaderFile "$root\$name" (New-SessionReleaseAcl @($ids[0],$owner)) $program
}
$null=[IO.Directory]::CreateDirectory("$root\release1",(New-SessionReleaseAcl ($ids + $owner) -Directory))
New-ReaderFile "$root\release1\earlier.txt" (New-SessionReleaseAcl ($ids + $owner)) ([byte[]]@(1))
foreach ($n in 0..2) {
    $principal=New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -RunLevel Limited -ProcessTokenSidType Unrestricted
    $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Set-ProbePriority $settings
    $task=New-ScheduledTask -Description $TrialTag -Action (Get-TrialExec $n $ids) -Principal $principal -Settings $settings
    Register-ScheduledTask -TaskPath '\' -TaskName $TrialNames[$n] -InputObject $task | Disable-ScheduledTask | Out-Null
}
Assert-ReaderSetup $ids
$before=(Get-ChildItem -Recurse $root | ForEach-Object { "$($_.FullName) $((Get-Acl -LiteralPath $_.FullName).Sddl)" }) -join "`n"

# --- Install ---
Step 'A stop in force refuses the install and leaves nothing changed'
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
$null=Invoke-Service Install -Fails
Remove-Item -LiteralPath "$hermes\ESTOP"
$after=(Get-ChildItem -Recurse $root | ForEach-Object { "$($_.FullName) $((Get-Acl -LiteralPath $_.FullName).Sddl)" }) -join "`n"
Assert-True ($after -ceq $before) 'the refused install left the earlier release as it was'
Assert-True (!(Get-LocalUser SwitchboardHost).Enabled) 'the refused install left the account disabled'

Step 'Install'
Invoke-Service Install | Write-Host
$account=(Get-LocalUser SwitchboardHost).SID.Value
Assert-True (Get-LocalUser SwitchboardHost).Enabled 'account enabled'
$profilePath=(Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$account").ProfileImagePath
$log="$profilePath\AppData\Local\switchboard\standing.log"
$seen="$profilePath\AppData\Local\switchboard\seen.json"
$hold="$profilePath\AppData\Local\switchboard\openclaw-run.json"
$ssh=[IO.File]::ReadAllText("$profilePath\.ssh\config")
Assert-True ($ssh -match 'hostname synthetic\.example' -and $ssh -notmatch 'IdentityFile|private') 'the server entry was copied without a key'
Assert-True ((Get-ScheduledTask -TaskPath '\' -TaskName $session).State -eq 'Disabled') 'install starts nothing'
$null=Invoke-Service Install -Fails

# --- Start ---
Step 'Start'
Invoke-Service Start | Write-Host
Wait-Until { (Get-Seen).user -eq 'SwitchboardHost' } 'the program ran as its own account'
$view=Get-Seen
Step ($view | ConvertTo-Json -Compress)
foreach ($part in 'login','part','tray','python') { Assert-True ($view.$part -eq 'synthetic') "it can read what it needs: $part" }
foreach ($part in 'memories','secrets') { Assert-True ($view.$part -in 'EPERM','EACCES') "it cannot read the owner's Hermes $part" }
Assert-True ($view.change -in 'EPERM','EACCES' -and $view.release -in 'EPERM','EACCES') 'it can change neither the shared folders nor its settings'
Assert-True ($view.other -in 'EPERM','EACCES') 'it cannot read anything else of the owner'
Assert-True ($view.hermes -eq $false -and $view.openclaw -eq $false) 'clear while no stop is set'
$tasks=@{}
foreach ($name in $TrialNames) { $tasks[$name]=(Get-ScheduledTask -TaskPath '\' -TaskName $name).State }
Assert-True ($tasks[$TrialNames[0]] -in 'Ready','Running' -and $tasks[$TrialNames[1]] -eq 'Disabled' -and $tasks[$TrialNames[2]] -eq 'Disabled') 'only the relay is on'
Wait-Until { (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $TrialNames[0]).LastTaskResult -eq 0 } 'the relay ran by its own schedule' 150
$null=Invoke-Service Start -Fails
Assert-True (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count -eq 1) 'a second start is refused and changes nothing'

Step "The owner's own stop files reach it"
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
Wait-Until { $now=Get-Seen; $now.hermes -and $now.openclaw } 'the emergency stop was seen'
Remove-Item -LiteralPath "$hermes\ESTOP"
Wait-Until { $now=Get-Seen; !$now.hermes -and !$now.openclaw } 'the release was seen'
[IO.File]::WriteAllText("$hermes\agent-pauses\hermes-local.json",'{"agentId":"hermes-local","active":true,"reason":"synthetic"}')
Wait-Until { $now=Get-Seen; $now.hermes -and !$now.openclaw } 'one paused agent stopped only that agent'
Remove-Item -LiteralPath "$hermes\agent-pauses\hermes-local.json"
Wait-Until { !(Get-Seen).hermes } 'the pause ended'
# A stop file that the account may not read must count as a stop.
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
$null=& icacls.exe "$hermes\ESTOP" /inheritance:r /grant:r "*${owner}:F"
Wait-Until { $now=Get-Seen; $now.hermes -and $now.openclaw } 'an unreadable stop file counted as a stop'
Remove-Item -LiteralPath "$hermes\ESTOP"
Wait-Until { !(Get-Seen).openclaw } 'clear again'

Step 'A crash is restarted, but never over an answer whose end is unknown'
$first=(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').ProcessId
Stop-Process -Id $first -Force
Wait-Until { $now=@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop'); $now.Count -eq 1 -and $now[0].ProcessId -ne $first } 'it restarted'
[IO.File]::WriteAllText($hold,'{"runId":"synthetic"}')
Stop-Process -Id (Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').ProcessId -Force
Wait-Until { (Get-Content -LiteralPath $log -Tail 1) -match 'not confirmed ended' } 'the unknown answer held it' 90
# Kill the supervisor too. A fresh one must reach the same decision from the record on disk.
$supervisor=Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'ServiceAction Answer' }
Assert-True (@($supervisor).Count -eq 1) 'one supervisor'
Stop-Process -Id $supervisor.ProcessId -Force
$lines=@(Get-Content -LiteralPath $log).Count
Start-ScheduledTask -TaskPath '\' -TaskName $session
Wait-Until { $now=@(Get-Content -LiteralPath $log); $now.Count -gt $lines -and $now[-1] -match 'not confirmed ended' } 'the hold survived a new supervisor' 90
Assert-True (!@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) 'nothing started while held'
Remove-Item -LiteralPath $hold
Wait-Until { @(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count -eq 1 } 'it started once the hold cleared' 90

# --- Stop, and a stop when something is wrong ---
Step 'Stop'
$clock=[Diagnostics.Stopwatch]::StartNew()
# The harmless program ignores the closed line, so this is the forced path, which must report itself.
$forced=Invoke-Service Stop -Fails
Step "Stopped in $([int]$clock.Elapsed.TotalSeconds) seconds"
Assert-True ($forced -match 'Forced desktop stop') 'a forced stop is reported'
function Assert-Off {
    Assert-True (!@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) 'the program ended'
    Assert-True (!@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'ServiceAction Answer' }).Count) 'the supervisor ended'
    Assert-True ((Get-ScheduledTask -TaskPath '\' -TaskName $session).State -eq 'Disabled') 'the answering task is off'
    Assert-ReaderSetup $ids
}
Assert-Off
Assert-True ((Invoke-Service Stop) -match 'answering is off') 'a second stop is clean'

Step 'An administrator account or a changed setting is refused'
Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $account
$null=Invoke-Service Start -Fails
Assert-Off
Assert-True ((Get-Content -LiteralPath $log -Tail 1) -match 'must not be an administrator') 'an administrator never answers'
Remove-LocalGroupMember -SID 'S-1-5-32-544' -Member $account
$acl=Get-Acl -LiteralPath "$root\standing\standing.json"
$null=& icacls.exe "$root\standing\standing.json" /grant "*${account}:M"
$null=Invoke-Service Start -Fails
Assert-Off
Set-Acl -LiteralPath "$root\standing\standing.json" -AclObject $acl

Step 'Stop still turns the tasks off when a file has been changed'
Invoke-Service Start | Write-Host
$library="$work\pc\scripts\switchboard-standing.ps1"
$original=[IO.File]::ReadAllText($library)
[IO.File]::WriteAllText($library,$original + "`n# changed")
$null=Invoke-Service Stop -Fails
# A program that is still running makes Windows say Running, so read the switch itself.
foreach ($name in $session,$TrialNames[0]) {
    $task=Get-ScheduledTask -TaskPath '\' -TaskName $name
    Assert-True (!$task.Settings.Enabled) "$name is off (Windows says $($task.State))"
}
[IO.File]::WriteAllText($library,$original)

# --- Undo ---
Step 'Undo, from the running program that is left'
$null=Invoke-Service Stop -Fails
Invoke-Service Undo | Write-Host
$after=(Get-ChildItem -Recurse $root | ForEach-Object { "$($_.FullName) $((Get-Acl -LiteralPath $_.FullName).Sddl)" }) -join "`n"
Assert-True ($after -ceq $before) 'the earlier release is back exactly as it was'
Assert-True (!(Get-LocalUser SwitchboardHost).Enabled) 'the account is disabled'
Assert-True (!(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -EQ $session)) 'the task is gone'
foreach ($path in $hermes,"$hermes\hermes-agent","$hermes\login.txt","$hermes\tools\python-3","$env:APPDATA\OpenClawTray","$env:USERPROFILE\Tools\OpenClaw\BrowserNode",$env:APPDATA,$env:USERPROFILE) {
    Assert-True ((Get-Acl -LiteralPath $path).Sddl -notmatch [regex]::Escape($account)) 'its access was removed'
}
Assert-ReaderSetup $ids
Step 'Install again after an undo'
Invoke-Service Install | Write-Host
Invoke-Service Undo | Write-Host
'PASS real account, scheduled tasks, stop files, restart, holds, stop and undo on Windows. Harmless programs only.'
