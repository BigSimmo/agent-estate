# Installs, starts, stops and undoes the everyday Switchboard host for real, on a throwaway GitHub Windows machine.
# It uses a real separate account, real scheduled tasks and the real shared rules. The Switchboard programs are
# replaced by a harmless one that only reports what the account can see, so just their fingerprints are changed.
# Hermes is the real program with its real packages, answering from a local stand-in for OpenAI.
param([Parameter(Mandatory=$true)][string]$Rules,[Parameter(Mandatory=$true)][string]$HermesSource,[Parameter(Mandatory=$true)][string]$Packages,[Parameter(Mandatory=$true)][string]$Python)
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
function Invoke-Service([string]$Name,[switch]$Fails,[string]$Typed) {
    $ErrorActionPreference='Continue'
    $output=$Typed | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\pc\scripts\switchboard-service.ps1" -ServiceAction $Name 2>&1 | Out-String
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
$null=New-Item -ItemType Directory -Force -Path $work,"$work\pc\worker\vendor","$work\vm","C:\Users\joshs\ai-rules","$hermes\agent-pauses","$hermes\scripts\state","$hermes\hermes-agent\venv\Lib","$hermes\tools","$hermes\memories","$hermes\secrets","$env:APPDATA\OpenClawTray","$env:USERPROFILE\Private","$env:USERPROFILE\.ssh"
Copy-Item -Recurse -Path "$repo\pc\scripts" -Destination "$work\pc\scripts"
Copy-Item -Recurse -Path "$repo\vm\switchboard" -Destination "$work\vm\switchboard"
Copy-Item -Path "$repo\pc\worker\vendor\*" -Destination "$work\pc\worker\vendor"
Copy-Item -Path "$Rules\hardstops.mjs","$Rules\protect-ward-flow.mjs","$Rules\save-before-delete.mjs" -Destination 'C:\Users\joshs\ai-rules'
foreach ($pair in @($HermesSource,"$hermes\hermes-agent"),@($Packages,"$hermes\hermes-agent\venv\Lib\site-packages"),@($Python,"$hermes\tools\python-3")) {
    $null=& robocopy.exe $pair[0] $pair[1] /E /MT:16 /NFL /NDL /NP /XD .git node_modules
    if ($LASTEXITCODE -ge 8) { throw 'The practice Hermes was not prepared' }
}
[IO.File]::WriteAllText("$hermes\hermes-agent\.env",'synthetic')
[IO.File]::WriteAllText("$hermes\auth.json",'synthetic')
[IO.File]::WriteAllText("$env:USERPROFILE\Private\note.txt",'synthetic')
# As on the PC: the Hermes root doesn't inherit, some folders are locked, and Python sits behind a link.
$null=& icacls.exe $hermes /inheritance:d
$null=& icacls.exe "$hermes\secrets" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
$null=New-Item -ItemType Junction -Path "$hermes\tools\python-current" -Target "$hermes\tools\python-3"
[IO.File]::WriteAllText("$hermes\hermes-agent\venv\pyvenv.cfg","home = $hermes\tools\python-current`n")
foreach ($file in "$hermes\memories\note.txt","$hermes\secrets\note.txt","$env:APPDATA\OpenClawTray\gateways.json") { [IO.File]::WriteAllText($file,'synthetic') }
[IO.File]::WriteAllText("$env:USERPROFILE\.ssh\known_hosts","synthetic.example ssh-ed25519 AAAA`n")
[IO.File]::WriteAllText("$env:USERPROFILE\.ssh\config","Host hermes-cloud`n  HostName synthetic.example`n  User sample`n  IdentityFile ~/.ssh/private`n")
[IO.File]::WriteAllText("$work\report.mjs",@'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
const release = 'file:///C:/Program%20Files/SwitchboardTrial/release1/'
const { desktopStop } = await import(release + 'vm/switchboard/pc-line.mjs')
const { estopStatus } = await import(release + 'guards/protect-ward-flow.mjs')
const { checkAgentPause } = await import(release + 'guards/hardstops.mjs')
const attempt = action => { try { return action() ?? 'done' } catch (error) { return error.code } }
const stopped = desktopStop(process.env, estopStatus, checkAgentPause)
const local = process.env.LOCALAPPDATA
const [note, ownerHermes, ownerTray] = process.argv.slice(2)
const copy = 'C:\\Program Files\\SwitchboardTrial\\standing\\hermes\\'
const facts = {
  user: userInfo().username, home: homedir(), pid: process.ppid,
  login: attempt(() => readFileSync(ownerHermes + '\\auth.json', 'utf8')),
  program: attempt(() => readFileSync(ownerHermes + '\\hermes-agent\\run_agent.py', 'utf8')),
  tray: attempt(() => readFileSync(ownerTray + '\\gateways.json', 'utf8')),
  memories: attempt(() => readFileSync(ownerHermes + '\\memories\\note.txt', 'utf8')),
  secrets: attempt(() => readFileSync(ownerHermes + '\\secrets\\note.txt', 'utf8')),
  other: attempt(() => readFileSync(note, 'utf8')),
  names: attempt(() => readdirSync(ownerHermes).includes('auth.json')),
  change: attempt(() => writeFileSync(ownerHermes + '\\agent-pauses\\made.json', '{}')),
  release: attempt(() => writeFileSync('C:\\Program Files\\SwitchboardTrial\\standing\\standing.json', 'changed')),
  copy: attempt(() => writeFileSync(copy + 'app\\run_agent.py', 'changed')),
  added: attempt(() => writeFileSync(copy + 'packages\\added.py', 'changed')),
  settings: existsSync(copy + 'app\\.env'),
}
execFile(copy + 'python\\python.exe', ['-I', '-B', '-X', 'utf8', 'C:\\switchboard-test\\vm\\switchboard\\hermes-login-check.py',
  'C:\\Program Files\\SwitchboardTrial\\release1\\vm\\switchboard\\hermes-answer.py'], { timeout: 90_000 }, (error, stdout, stderr) => {
  try { facts.hermesRun = JSON.parse(stdout) } catch { facts.hermesRun = { failed: String(error?.code), why: stderr.slice(-1500) } }
})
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
  var s = new ProcessStartInfo(@"C:\Program Files\nodejs\node.exe", "\"$($work.Replace('\','\\'))\\report.mjs\" \"$("$env:USERPROFILE\Private\note.txt".Replace('\','\\'))\" \"$($hermes.Replace('\','\\'))\" \"$("$env:APPDATA\OpenClawTray".Replace('\','\\'))\"");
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
# Made-up stand-ins for the next shared rules, put in place later while the service runs.
$live='C:\Users\joshs\ai-rules'
foreach ($name in 'protect-ward-flow.mjs','save-before-delete.mjs') {
    foreach ($copy in 'now','later') { $null=New-Item -ItemType Directory -Force "$work\rules-$copy"; Copy-Item -LiteralPath "$live\$name" -Destination "$work\rules-$copy" }
    [IO.File]::AppendAllText("$work\rules-later\$name","`n// later`n")
}
$service="$work\pc\scripts\switchboard-service.ps1"
$text=[IO.File]::ReadAllText($service).
    Replace('C7D6C43515AE6513D39B6E42C613174992128A780C0029FF1179F8456F9EE7AA',(Get-FileHash "$work\rules-later\protect-ward-flow.mjs").Hash).
    Replace('A0A0A78BC87DC7017B600C95E23DDAA274E6ECF5C17B97BC2364C12AE44109CD',(Get-FileHash "$work\rules-later\save-before-delete.mjs").Hash)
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
foreach ($part in 'login','program','tray','memories','secrets','other') { Assert-True ($view.$part -in 'EPERM','EACCES') "it cannot read the owner's $part" }
foreach ($part in 'change','release','copy','added') { Assert-True ($view.$part -in 'EPERM','EACCES') "it cannot change: $part" }
Assert-True ($view.names -eq $true) 'it can see that a stop file appears'
Assert-True ($view.settings -eq $false) "settings beside the owner's Hermes were not copied"
Wait-Until { (Get-Seen).hermesRun } 'Hermes finished' 100
$run=(Get-Seen).hermesRun
Step ($run | ConvertTo-Json -Compress)
Assert-True ($run.answer -ceq 'Synthetic answer.' -and $run.renewed) 'the real Hermes copy answered as this account, and renewed and kept its own login'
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
$mirror="$hermes\scripts\state\estop-edge-cache.json"
[IO.File]::WriteAllText($mirror,'damaged')
Wait-Until { $now=Get-Seen; $now.hermes -and $now.openclaw } 'a damaged copy of the online stop counted as a stop'
Remove-Item -LiteralPath $mirror
Wait-Until { !(Get-Seen).openclaw } 'clear after the copy'
Rename-Item -LiteralPath "$hermes\agent-pauses" -NewName 'agent-pauses-away'
Wait-Until { $now=Get-Seen; $now.hermes -and $now.openclaw } 'a missing pause folder counted as a stop'
Rename-Item -LiteralPath "$hermes\agent-pauses-away" -NewName 'agent-pauses'
Wait-Until { !(Get-Seen).openclaw } 'clear once the pause folder is back'
# A stop file that the account may not read must count as a stop.
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
$null=& icacls.exe "$hermes\ESTOP" /inheritance:r /grant:r "*${owner}:F"
Wait-Until { $now=Get-Seen; $now.hermes -and $now.openclaw } 'an unreadable stop file counted as a stop'
Remove-Item -LiteralPath "$hermes\ESTOP"
Wait-Until { !(Get-Seen).openclaw } 'clear again'

Step "From here on, the owner's shared rules are the next version"
Copy-Item -Force "$work\rules-later\*" $live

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
$null=Invoke-Service ClearHold -Fails
Assert-True (Test-Path -LiteralPath $hold) 'a held answer is not cleared while answering is on'
Remove-Item -LiteralPath $hold
Wait-Until { @(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count -eq 1 } 'it started once the hold cleared' 90

# --- Stop, and a stop when something is wrong ---
Step 'Stop'
$clock=[Diagnostics.Stopwatch]::StartNew()
# The harmless program ignores the closed line, so this is the forced path, which must report itself.
$forced=Invoke-Service Stop
Step "Stopped in $([int]$clock.Elapsed.TotalSeconds) seconds"
Assert-True ($forced -match 'answering is off' -and $forced -match 'Forced desktop stop') 'a forced stop is reported'
function Assert-Off {
    Assert-True (!@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) 'the program ended'
    Assert-True (!@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'ServiceAction Answer' }).Count) 'the supervisor ended'
    Assert-True ((Get-ScheduledTask -TaskPath '\' -TaskName $session).State -eq 'Disabled') 'the answering task is off'
    Assert-ReaderSetup $ids
}
Assert-Off
Assert-True ((Invoke-Service Stop) -match 'answering is off') 'a second stop is clean'
[IO.File]::WriteAllText($hold,'{"runId":"synthetic"}')
Assert-True ((Invoke-Service ClearHold) -match 'set aside' -and !(Test-Path -LiteralPath $hold)) 'the owner cleared a held answer'
Assert-True (@(Get-ChildItem "$hold.cleared-*").Count -eq 1) 'its record was kept'
Assert-True ((Invoke-Service ClearHold) -match 'No answer is held') 'nothing left to clear'

# The one-off script that makes only this login on an installed service, then starts it.
function Test-PairAgain {
    $run="$work\pair-again"
    $null=New-Item -ItemType Directory -Path $run
    $script=[IO.File]::ReadAllText("$repo\pc\scripts\switchboard-pair-again.ps1").
        Replace('D:\Worktrees\switchboard-standing-cc17dda5\pc\scripts\switchboard-service.ps1',$service).
        Replace('3DE91DBD74312A363D43F70ABC2EC09E31E184C770AB5505B2206D00EE0C200C',(Get-FileHash -LiteralPath $service).Hash).
        Replace('D:\Temp\handover-run\one-yes',$run)
    [IO.File]::WriteAllText("$run\run.ps1",$script)
    $begin={ Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"$run\run.ps1" -PassThru -WindowStyle Hidden }
    $read={ [IO.File]::ReadAllText((Get-ChildItem 'C:\Program Files\SwitchboardTrial-pair-*\status.txt' | Where-Object { $_.CreationTime -gt $since } | Select-Object -Last 1).FullName) }
    # Any program of the owner's can set this. It must not reach the administrator's Node.
    [IO.File]::WriteAllText("$run\planted.cjs","require('fs').writeFileSync('$("$run\planted.txt".Replace('\','/'))','ran')")
    $env:NODE_OPTIONS="--require $("$run\planted.cjs".Replace('\','/'))"
    # A stop path that points elsewhere must not hide the real stop.
    $env:HERMES_ESTOP_PATH="$run\no-such-stop"
    $since=Get-Date
    $process=& $begin
    Wait-Until { (& $read) -match 'FINISHED' } 'the one-off script refused a second login'
    Assert-True ((& $read) -match 'already an OpenClaw login') 'an existing login is left alone'
    $process.WaitForExit()
    Move-Item -LiteralPath $device -Destination "$work\moved-device.json"
    $send={
        $pipe=[IO.Pipes.NamedPipeClientStream]::new('.','ai-system-pairing-20261226',[IO.Pipes.PipeDirection]::Out)
        $pipe.Connect(20000)
        $writer=[IO.StreamWriter]::new($pipe); $writer.WriteLine($code); $writer.Flush(); $pipe.WaitForPipeDrain(); $writer.Dispose()
    }
    [IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
    $since=Get-Date
    $process=& $begin
    Wait-Until { (& $read) -match 'WAITING pairing' } 'the one-off script asked for the code'
    & $send
    Wait-Until { (& $read) -match 'FINISHED' } 'the one-off script obeyed the real stop'
    Assert-True ((& $read) -match 'FAILED pairing: Stop or unavailable' -and !(Test-Path -LiteralPath $device)) 'a stop in force prevents the login'
    Remove-Item -LiteralPath "$hermes\ESTOP"
    $process.WaitForExit()
    # With any other process named, nothing is sent on the line.
    $env:SWITCHBOARD_RELAY_PID='4'; $env:NODE_OPTIONS=$null
    $said=$code | & 'C:\Program Files\nodejs\node.exe' "$work\vm\switchboard\openclaw-pair.mjs" "$run\refused.json"
    Assert-True ($LASTEXITCODE -eq 1 -and "$said" -ceq 'Not paired: Gateway unavailable' -and !(Test-Path -LiteralPath "$run\refused.json")) 'the wrong process at the far end gets no code'
    $env:SWITCHBOARD_RELAY_PID=$null
    $env:NODE_OPTIONS="--require $("$run\planted.cjs".Replace('\','/'))"
    $since=Get-Date
    [IO.File]::WriteAllText("$run\start.go",'left over')
    $process=& $begin
    try {
        Wait-Until { (& $read) -match 'WAITING pairing' } 'the one-off script asked for the code'
        & $send
        Wait-Until { (& $read) -match 'WAITING start' } 'the one-off script made the login'
        Assert-True ((Get-Acl -LiteralPath $device).Sddl -ceq (Get-Acl -LiteralPath "$work\moved-device.json").Sddl) 'its login has the same owner and access'
        Start-Sleep -Seconds 3
        Assert-True ((& $read) -notmatch 'START Start') 'a signal from an earlier run starts nothing'
        [IO.File]::WriteAllText("$run\start.go",'go')
        Wait-Until { (& $read) -match 'FINISHED' } 'the one-off script finished' 180
    } finally { $env:NODE_OPTIONS=$null; $env:HERMES_ESTOP_PATH=$null; Write-Host (& $read) }
    Assert-True (!(Test-Path -LiteralPath "$run\planted.txt")) "the owner's Node settings did not reach it"
    Assert-True ((& $read) -match 'Waiting for approval of device [0-9a-f]{64}') 'it waited for the approval too'
    Assert-True ((& $read) -match 'RUNNING messaging' -and (& $read) -notmatch 'own-token|synthetic-one') 'it started the service and showed no secret'
    $process.WaitForExit()
    $null=Invoke-Service Stop
}

Step 'Its own OpenClaw login, from a made-up gateway'
[IO.File]::WriteAllText("$work\gateway.mjs",@'
import { startGateway } from './vm/switchboard/test-gateway.mjs'
let held = 4 // Two for each login below.
let tries = 0
// The first two tries are turned away until "the owner approves", as at a real gateway.
await startGateway(() => undefined, { port: 18889, refuse: ({ auth }) => auth.bootstrapToken && ++tries % 3 && held-- > 0 ? { error: { code: 'NOT_PAIRED', details: { code: 'PAIRING_REQUIRED' } } } : undefined, auth: params => ({ role: 'operator', scopes: params.scopes, ...params.auth.bootstrapToken ? { deviceToken: 'own-token' } : {} }) })
'@)
$gateway=Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' -ArgumentList "$work\gateway.mjs" -PassThru -WindowStyle Hidden
$device="$profilePath\AppData\Local\switchboard\openclaw-device.json"
try {
    Wait-Until { [Net.Sockets.TcpClient]::new('127.0.0.1',18889).Dispose(); $true } 'the made-up gateway started'
    $null=Invoke-Service Pair -Fails -Typed 'not a code'
    Assert-True (!(Test-Path -LiteralPath $device)) 'a wrong code keeps nothing'
    $code=[Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('{"bootstrapToken":"synthetic-one-time-code-000"}')).TrimEnd('=')
    $paired=Invoke-Service Pair -Typed $code
    Assert-True ($paired -match 'Waiting for approval of device [0-9a-f]{64}') 'it waited for the approval with the same device'
    Copy-Item -LiteralPath $device -Destination "$work\first-device.json"
    Test-PairAgain
} finally { Stop-Process -Id $gateway.Id -Force }
$id=([IO.File]::ReadAllText($device) | ConvertFrom-Json).id
Assert-True ($id -cmatch '\A[0-9a-f]{64}\z' -and $paired -match ([IO.File]::ReadAllText("$work\first-device.json") | ConvertFrom-Json).id -and $paired -notmatch 'own-token|synthetic-one') 'paired, and only its name was shown'
$acl=Get-Acl -LiteralPath $device
$who=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
Assert-True ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544' -and !@($who | Where-Object { $_ -notin 'S-1-5-18','S-1-5-32-544',$account }).Count) "only this account and Windows' administrators can open its login"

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
# Rules that are only half updated, or unknown, are refused at Start.
Copy-Item -Force "$work\rules-now\save-before-delete.mjs" $live
Assert-True ((Invoke-Service Start -Fails) -match 'Changed stop dependency') 'half-updated rules'
Copy-Item -Force "$work\rules-later\*" $live
[IO.File]::AppendAllText("$live\protect-ward-flow.mjs","`n// unknown`n")
Assert-True ((Invoke-Service Start -Fails) -match 'Changed stop dependency') 'unknown rules'
Assert-Off
Copy-Item -Force "$work\rules-later\*" $live

Step 'Stop still ends everything when one file has been changed and another is missing'
Invoke-Service Start | Write-Host
$library="$work\pc\scripts\switchboard-standing.ps1"
$original=[IO.File]::ReadAllText($library)
[IO.File]::WriteAllText($library,$original + "`n# changed")
Move-Item -LiteralPath "$work\pc\scripts\switchboard-isolation.ps1" -Destination "$work\isolation-away.ps1"
$partial=Invoke-Service Stop -Fails
Assert-True ($partial -match 'Answering is off, but the rest did not finish' -and $partial -notmatch 'NOT CONFIRMED') 'it says exactly what is off'
Assert-True (!@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) 'the program really ended'
Assert-True (!@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'ServiceAction Answer' }).Count) 'the supervisor really ended'
foreach ($name in $session,$TrialNames[0]) { Assert-True ((Get-ScheduledTask -TaskPath '\' -TaskName $name).State -eq 'Disabled') "$name is off" }
[IO.File]::WriteAllText($library,$original)
Move-Item -LiteralPath "$work\isolation-away.ps1" -Destination "$work\pc\scripts\switchboard-isolation.ps1"
$null=Invoke-Service Stop

# --- Undo ---
Step 'Undo while it is running'
Invoke-Service Start | Write-Host
$undone=Invoke-Service Undo
Write-Host $undone
Assert-True ($undone -match "openclaw devices remove $id") 'undo names the login that is left to cancel'
$after=(Get-ChildItem -Recurse $root | ForEach-Object { "$($_.FullName) $((Get-Acl -LiteralPath $_.FullName).Sddl)" }) -join "`n"
Assert-True ($after -ceq $before) 'the earlier release is back exactly as it was'
Assert-True (!(Get-LocalUser SwitchboardHost).Enabled) 'the account is disabled'
Assert-True (!(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -EQ $session)) 'the task is gone'
foreach ($path in $hermes,"$hermes\hermes-agent","$hermes\auth.json","$hermes\scripts","$hermes\scripts\state","$hermes\agent-pauses",$env:LOCALAPPDATA,$env:USERPROFILE) {
    Assert-True ((Get-Acl -LiteralPath $path).Sddl -notmatch [regex]::Escape($account)) 'its access was removed'
}
Assert-ReaderSetup $ids
Step 'Install again after an undo'
$null=Invoke-Service Install -Fails # The next rules need a new version of this script.
Copy-Item -Force "$work\rules-now\*" $live
Invoke-Service Install | Write-Host
Invoke-Service Undo | Write-Host
'PASS real account, scheduled tasks, stop files, restart, holds, stop and undo on Windows. The Switchboard programs were harmless ones, and Hermes was real with a made-up login.'
