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
function Invoke-Service([string]$Name,[switch]$Fails,[string]$Typed,[string[]]$More=@()) {
    $ErrorActionPreference='Continue'
    $output=$Typed | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\pc\scripts\switchboard-service.ps1" -ServiceAction $Name @More 2>&1 | Out-String
    $ErrorActionPreference='Stop'
    if (($LASTEXITCODE -ne 0) -ne [bool]$Fails) {
        if ($log -and (Test-Path -LiteralPath $log)) { Get-Content -LiteralPath $log | Write-Host }
        Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 60 -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'Standing_Host' } | ForEach-Object { Write-Host "$($_.Id) $($_.Message)" }
        throw "$Name ended with $LASTEXITCODE : $output"
    }
    $output
}
function Test-Said([string]$Text,[string]$Words) { ($Text -replace '\s','').Contains(($Words -replace '\s','')) }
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
const own = local + '\\antigravity\\'
const locked = 'C:\\Program Files\\SwitchboardTrial\\standing\\antigravity\\agy.exe'
const agyLogin = locked.replace('agy.exe', 'antigravity-oauth-token-unified')
if (existsSync(agyLogin)) {
  const child = execFile(process.execPath, ['C:\\Program Files\\SwitchboardTrial\\release1\\vm\\switchboard\\agy-answer.mjs', locked, own.slice(0, -1)], { timeout: 60_000 }, (error, stdout) => {
    facts.agy = { code: error?.code ?? 0, stdout, left: readdirSync(own + 'runs'), change: attempt(() => writeFileSync(locked, 'changed')), beside: attempt(() => writeFileSync(locked + '.dll', 'changed')), login: attempt(() => writeFileSync(agyLogin, 'changed')) }
  })
  child.stdin.end('Synthetic question?')
}
const claude = 'C:\\Program Files\\SwitchboardTrial\\standing\\claude\\claude.exe'
const claudeLogin = claude.replace('claude.exe', 'claude-login')
if (existsSync(claudeLogin)) {
  const began = Date.now()
  const child = execFile(process.execPath, ['C:\\Program Files\\SwitchboardTrial\\release1\\vm\\switchboard\\claude-answer.mjs', claude, local + '\\claude-answers'], { timeout: 60_000 }, (error, stdout) => {
    facts.claude = { code: error?.code ?? 0, stdout, ms: Date.now() - began, left: readdirSync(local + '\\claude-answers\\runs'), change: attempt(() => writeFileSync(claude, 'changed')), beside: attempt(() => writeFileSync(claude + '.dll', 'changed')), login: attempt(() => writeFileSync(claudeLogin, 'changed')) }
  })
  child.stdin.end('Synthetic question?')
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
  if (a.Length == 1 && a[0] == "setup-token") Console.WriteLine("sk-ant-oat01-" + string.Concat(System.Linq.Enumerable.Repeat("synthetic-", 10)));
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
# A made-up 1Password: it keeps one item, and its reader sees one vault and that item.
[IO.File]::AppendAllText("$work\pc\scripts\switchboard-provision.ps1",@'

function Invoke-SwitchboardProvisionOp([string]$OpPath,[string[]]$Arguments,[string]$Payload,[string]$Reader) {
    $vault='a'*26; $item='b'*26
    if ($Reader -ceq 'ops_earlier' -and $Arguments[0] -ceq 'read') { if ($env:MADE_UP_EXPIRED) { throw 'Expired' }; return 'earlier key' }
    if ($Reader -and $Reader -cne 'ops_synthetic') { throw 'Wrong reader' }
    switch ("$($Arguments[0..1])") {
        'vault get' { "{`"id`":`"$vault`",`"name`":`"Switchboard - PC Host`"}" }
        'item create' { $sent=$Payload | ConvertFrom-Json; $script:madeUpKey=$sent.fields[0].value; if ($env:MADE_UP_STOP) { [IO.File]::WriteAllText($env:MADE_UP_STOP,'synthetic stop') }; if ($env:MADE_UP_ODD) { return "{`"value`":`"$madeUpKey" }; "{`"id`":`"$item`",`"title`":`"$($sent.title)`",`"vault`":{`"id`":`"$vault`"}}" }
        'service-account create' { if ($Arguments -notcontains '--expires-in=90d' -or $Arguments -notcontains "${vault}:read_items") { throw 'Wrong access' }; "ops_synthetic`n" }
        'vault list' { if (!$Reader) { throw 'Not the reader' }; $other=if ($env:MADE_UP_WIDE) { ",{`"id`":`"other`"}" }; "[{`"id`":`"$vault`"}$other]" }
        default { if (!$Reader -or $Arguments[1] -cne "op://$vault/$item/password") { throw 'Wrong item' }; $madeUpKey }
    }
}
'@)
# Made-up stand-ins for the next shared rules, put in place later while the service runs.
$live='C:\Users\joshs\ai-rules'
foreach ($name in 'hardstops.mjs','protect-ward-flow.mjs','save-before-delete.mjs') {
    foreach ($copy in 'now','later') { $null=New-Item -ItemType Directory -Force "$work\rules-$copy"; Copy-Item -LiteralPath "$live\$name" -Destination "$work\rules-$copy" }
    [IO.File]::AppendAllText("$work\rules-later\$name","`n// later`n")
}
$service="$work\pc\scripts\switchboard-service.ps1"
$text=[IO.File]::ReadAllText($service).
    Replace('1390945B80BFBEB04B4070A70D7C41890B68253345B02716584E3B9283A9C9D2',(Get-FileHash "$work\rules-later\hardstops.mjs").Hash).
    Replace('A02F0D3A5827C83551A6FE5949E148F1D10C2918912B4BB1ED16036CD12E46C7',(Get-FileHash "$work\rules-later\protect-ward-flow.mjs").Hash).
    Replace('A0A0A78BC87DC7017B600C95E23DDAA274E6ECF5C17B97BC2364C12AE44109CD',(Get-FileHash "$work\rules-later\save-before-delete.mjs").Hash)
foreach ($name in 'isolation','store','owner','release','trial-tasks','desktop-trial','standing') {
    $file="switchboard-$name.ps1"
    $text=[regex]::Replace($text,"'$file'='[0-9A-F]{64}'","'$file'='$((Get-FileHash -LiteralPath "$work\pc\scripts\$file").Hash)'")
}
# The files that an update changes, as three made-up earlier releases. Only the newest has the Antigravity files, and none has Claude's.
$added='agy-answer.mjs','agy-signin.mjs','claude-answer.mjs','claude-signin.mjs'
$earlierSets=[ordered]@{'earlier-release-antigravity'=@('agents.mjs','pc-line.mjs');'earlier-release-grok'=@('agents.mjs','hermes-answer.py','host.mjs','pc-line.mjs');'earlier-release'=@('agents.mjs','hermes-answer.py','hermes-signin.mjs','host.mjs','pc-line.mjs')}
$text2=[IO.File]::ReadAllText("$work\pc\scripts\switchboard-update.ps1")
$start=0
foreach ($set in $earlierSets.Keys) {
    $null=New-Item -ItemType Directory -Force "$work\$set"
    $start=$text2.IndexOf("'$set'=@{",$start)
    foreach ($leaf in 'agents.mjs','hermes-answer.py','hermes-signin.mjs','host.mjs','pc-line.mjs') {
        $extra=if ($leaf -in $earlierSets[$set]) { "`n$(if ($leaf -like '*.py') { '#' } else { '//' }) $set`n" }
        [IO.File]::WriteAllText("$work\$set\$leaf",[IO.File]::ReadAllText("$work\vm\switchboard\$leaf") + $extra)
        $at=$text2.IndexOf("'release1\vm\switchboard\$leaf'='",$start) + "'release1\vm\switchboard\$leaf'='".Length
        $text2=$text2.Remove($at,64).Insert($at,(Get-FileHash "$work\$set\$leaf").Hash)
    }
}
[IO.File]::WriteAllText("$work\pc\scripts\switchboard-update.ps1",$text2)
foreach ($file in 'switchboard-provision.ps1','switchboard-key.ps1','switchboard-update.ps1') {
    $text=[regex]::Replace($text,"'$file'='[0-9A-F]{64}'","'$file'='$((Get-FileHash -LiteralPath "$work\pc\scripts\$file").Hash)'")
}
$text=$text.Replace('09626037AF4AAA71703185447E111DC69761AA863E52EAAFC3E0B6238F9FD1F0',$harmless)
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
Add-Type -AssemblyName System.Security
$sum=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes('earlier key'))).Replace('-','').ToLowerInvariant()
$earlier='{"token":"ops_earlier","vault":"'+'a'*26+'","item":"'+'b'*26+'","sha256":"'+$sum+'"}'
New-ReaderFile "$root\reader-0.bin" (New-TrialAcl $ids[0]) ([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($earlier),$null,'LocalMachine'))
$first0=(Get-FileHash -LiteralPath "$root\reader-0.bin").Hash
$null=[IO.Directory]::CreateDirectory("$root\cli-v3",(New-TrialAcl 'S-1-5-19' -Directory))
New-ReaderFile "$root\cli-v3\op.exe" (New-TrialAcl 'S-1-5-19') $program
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
Assert-True ($run.grok.answer -ceq 'Synthetic answer.' -and $run.grok.renewed -and $run.grok.apart -and "$($run.grok.model)" -ceq 'grok-4.6' -and "$($run.grok.stored)" -ceq 'False' -and @($run.grok.sent | ForEach-Object { $_ }) -notcontains 'tools' -and $run.grok.moved -eq 307 -and "$($run.grok.afterMoved)" -ceq '/moved/responses') 'and answered as Grok on a separate login, with no tools and nothing kept, and never follows a redirect'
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
Assert-True (Test-Said (Invoke-Service GrokSignIn -Fails) 'Stop everyday answering first') 'no Grok sign-in while answering is on'
$null=Invoke-Service NewKey -Fails -More '-Record',"$work\early.json"
Assert-True (!(Test-Path "$work\early.json") -and (Get-FileHash "$root\reader-0.bin").Hash -ceq $first0) 'the key is not changed while answering is on'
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

Step 'A new key for this PC, from a made-up 1Password'
$bin="$root\reader-0.bin"
$access=(Get-Acl -LiteralPath $bin).Sddl
# Windows wraps error text anywhere, so it is compared without spaces.
function Assert-Unchanged([string]$What) {
    Assert-True ((Get-FileHash $bin).Hash -ceq $first0 -and (Get-Acl -LiteralPath $bin).Sddl -ceq $access) "${What}: the key in use is unchanged"
}
$answering=Get-ScheduledTask -TaskPath '\' -TaskName $session
$null=$answering | Enable-ScheduledTask
foreach ($name in 'NewKey','RestoreKey') { Assert-True (Test-Said (Invoke-Service $name -Fails -More $(if ($name -eq 'NewKey') { '-Record',"$work\idle.json" } else { @() })) 'Stop everyday answering first') "$name is refused while answering could start" }
$null=Invoke-Service Stop # Its own schedule may have started it meanwhile.
Assert-Off
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
$null=Invoke-Service NewKey -Fails -More '-Record',"$work\stop.json"
$null=Invoke-Service RestoreKey -Fails
Remove-Item -LiteralPath "$hermes\ESTOP"
$env:MADE_UP_STOP="$hermes\ESTOP"
$said=Invoke-Service NewKey -Fails -More '-Record',"$work\stop.json"
$env:MADE_UP_STOP=$null
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True (Test-Said $said '1Password holds an unused item named') 'a stop part-way ends it before a login is made, and says what is left over'
$env:MADE_UP_ODD='1'
$said=Invoke-Service NewKey -Fails -More '-Record',"$work\stop.json"
$env:MADE_UP_ODD=$null
Assert-True ((Test-Said $said 'Unexpected 1Password answer') -and $said -notmatch '"value"') 'a damaged answer is not quoted'
$env:MADE_UP_WIDE='1'
$null=Invoke-Service NewKey -Fails -More '-Record',"$work\stop.json"
$env:MADE_UP_WIDE=$null
Assert-True (!(Test-Path "$work\stop.json") -and !(Test-Path "$work\idle.json")) 'a refused change leaves no record'
Assert-Unchanged 'refusals'

$said=Invoke-Service NewKey -More '-Record',"$work\pc.json"
$record=[IO.File]::ReadAllText("$work\pc.json") | ConvertFrom-Json
$kept=[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($bin),$null,'LocalMachine')) | ConvertFrom-Json
Assert-True ($record.agent -ceq 'pc' -and $record.sha256 -cmatch '\A[0-9a-f]{64}\z' -and $kept.sha256 -ceq $record.sha256 -and $kept.token -ceq 'ops_synthetic') 'the relay has the new key, and its fingerprint is on record'
Assert-True ((Get-Acl -LiteralPath $bin).Sddl -ceq $access) 'only the relay can read it'
Assert-True (!(Test-Said $said 'ops_synthetic')) 'nothing secret was shown'
$null=Invoke-Service NewKey -Fails -More '-Record',"$work\pc.json" # A record is never overwritten.
$new=(Get-FileHash $bin).Hash
$env:MADE_UP_EXPIRED='1'
Assert-True (Test-Said (Invoke-Service RestoreKey -Fails) 'did not confirm') 'a key that no longer works is not put back'
$env:MADE_UP_EXPIRED=$null
Assert-True ((Get-FileHash $bin).Hash -ceq $new) 'the working key stays'
Assert-True ((Invoke-Service RestoreKey) -match $sum) 'the last key is back, with its fingerprint'
Assert-Unchanged 'restore'
$null=Invoke-Service RestoreKey -Fails

# The swap itself, run directly: a failure after the renames, a power cut between them, then a record that can't be finished.
$direct=@"
`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security,System.Web.Extensions
. '$work\pc\scripts\switchboard-isolation.ps1'
. '$work\pc\scripts\switchboard-store.ps1'
. '$work\pc\scripts\switchboard-key.ps1'
function Assert-KeyStep {}
if (`$args[0] -eq 'full') {
    `$write=`${function:Write-KeyRecord}
    function Write-KeyRecord(`$File,`$Text) { if (`$Text -match 'sha256') { throw 'Synthetic full disk' }; & `$write `$File `$Text }
} else {
    `$switch=`${function:Switch-StandingReader}
    `$script:broken=`$false
    function Switch-StandingReader(`$From,`$Aside) { & `$switch `$From `$Aside; if (!`$script:broken) { `$script:broken=`$true; throw 'Synthetic failure' } }
}
if (`$args[0] -eq 'cut') { function Undo-KeyChange { throw 'Synthetic power cut' } }
`$reader=@{token='ops_synthetic';vault='a'*26;item='b'*26;sha256='0'*64}
try { Set-StandingReader `$reader @(Get-TrialSids) `$args[1] } catch { `$_.Exception.Message }
"@
[IO.File]::WriteAllText("$work\direct.ps1",$direct)
$said=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\direct.ps1" failed "$work\failed.json" | Out-String
Assert-True ((Test-Said $said 'The earlier key is still in use') -and [IO.File]::ReadAllText("$work\failed.json") -match 'pending') 'a failed swap is undone and its record stays pending'
Assert-Unchanged 'failed swap'
Start-Sleep -Seconds 1 # Names are by the second.
$said=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\direct.ps1" cut "$work\cut.json" | Out-String
Assert-True ($said -match 'Run RestoreKey') 'an unfinished swap says so'
Rename-Item -LiteralPath $bin -NewName 'reader-0.bin.cut' # As if the power went between the two renames.
Assert-True (Test-Said (Invoke-Service NewKey -Fails -More '-Record',"$work\next.json") 'Run RestoreKey first') 'no new key while a swap is unfinished'
Rename-Item -LiteralPath "$root\cli-v3\op.exe" -NewName 'op.away'
Assert-True (Test-Said (Invoke-Service RestoreKey) 'did not confirm') 'the unfinished swap is undone even without the 1Password program, and says the key is unconfirmed'
Rename-Item -LiteralPath "$root\cli-v3\op.away" -NewName 'op.exe'
Assert-Unchanged 'cut-off swap'
Assert-True ([IO.File]::ReadAllText("$work\cut.json") -match 'pending') 'the record of an undone swap can never be used'
Start-Sleep -Seconds 1
$said=& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\direct.ps1" full "$work\full.json" | Out-String
Assert-True ((Test-Said $said 'The new key is in place') -and (Test-Said $said ('0'*64)) -and (Get-FileHash $bin).Hash -cne $first0) 'an unfinished record gives the fingerprint instead'
Assert-True (Test-Said (Invoke-Service RestoreKey) $sum) 'and the last key can still be put back'
Assert-Unchanged 'unfinished record'
Get-ChildItem "$bin.*" | Remove-Item # So that Undo can be compared with the start.
Assert-ReaderSetup $ids

Step 'New answering files over an earlier release, and back'
$release="$root\release1\vm\switchboard"
function Get-Release { (Get-ChildItem -Recurse -File "$root\release1" | ForEach-Object { "$($_.FullName) $((Get-FileHash -LiteralPath $_.FullName).Hash) $((Get-Acl -LiteralPath $_.FullName).Sddl)" }) -join "`n" }
$wanted=Get-Release
function Set-Earlier([string]$Set) {
    foreach ($file in Get-ChildItem "$work\$Set") { [IO.File]::WriteAllText("$release\$($file.Name)",[IO.File]::ReadAllText($file.FullName)) }
    foreach ($leaf in $added) { if ($Set -ceq 'earlier-release-antigravity' -and $leaf -like 'agy-*') { continue }; if (Test-Path "$release\$leaf") { Remove-Item -LiteralPath "$release\$leaf" } }
}
Set-Earlier 'earlier-release'
$first=Get-Release
Assert-True ($first -cne $wanted) 'an earlier release is in place'
Assert-True ((Invoke-Service Start -Fails) -match 'installed release bytes') 'this version will not start the earlier files'
$null=Invoke-Service Stop
$null=$answering | Enable-ScheduledTask
foreach ($name in 'Update','RestoreUpdate') { Assert-True (Test-Said (Invoke-Service $name -Fails) 'Stop everyday answering first') "$name is refused while answering could start" }
$null=Invoke-Service Stop
Assert-Off
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
foreach ($name in 'Update','RestoreUpdate') { $null=Invoke-Service $name -Fails }
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True (Test-Said (Invoke-Service RestoreUpdate -Fails) 'There is no earlier release') 'nothing to put back yet'
[IO.File]::AppendAllText("$release\agents.mjs",'// unknown')
Assert-True (Test-Said (Invoke-Service Update -Fails) 'Not a known release file') 'an unknown file is never replaced'
[IO.File]::WriteAllText("$release\agents.mjs",[IO.File]::ReadAllText("$work\earlier-release\agents.mjs"))
Assert-True ((Get-Release) -ceq $first) 'every refusal left the earlier release as it was'
# A stop that appears after the first file has been swapped.
$library2="$work\pc\scripts\switchboard-update.ps1"
$whole=[IO.File]::ReadAllText($library2); $main=[IO.File]::ReadAllText($service)
$bad=$whole.Replace('[IO.File]::Move($new,$path)','[IO.File]::Move($new,$path); if ($Check) { [IO.File]::WriteAllText("$env:LOCALAPPDATA\hermes\ESTOP","synthetic stop") }')
function Use-Library([string]$Text) {
    [IO.File]::WriteAllText($library2,$Text)
    [IO.File]::WriteAllText($service,[regex]::Replace($main,"'switchboard-update.ps1'='[0-9A-F]{64}'","'switchboard-update.ps1'='$((Get-FileHash $library2).Hash)'"))
}
Use-Library $bad
Assert-True (Test-Said (Invoke-Service Update -Fails) 'The earlier files are in place') 'a stop part-way undoes the update'
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True ((Get-Release) -ceq $first) 'and leaves the earlier release whole'
Use-Library $whole
# A power cut while the first backup is written, then a clean run.
Remove-Item -Recurse -LiteralPath "$root\earlier-release"
Use-Library ($whole.Replace('            Assert-SessionReleaseObject $part $acl $release[$name]','            [IO.File]::WriteAllText($part,"cut"); [Environment]::Exit(9)'))
$null=Invoke-Service Update -Fails
Assert-True (@(Get-ChildItem "$root\earlier-release\*.part-*").Count -eq 1 -and (Get-Release) -ceq $first) 'a cut-off backup changed nothing'
Use-Library $whole
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'the update gives exactly what a new install gives'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'a second update changes nothing'
# A stop part-way through going back, and one during the very last swap of an update.
Use-Library $bad
Assert-True (Test-Said (Invoke-Service RestoreUpdate -Fails) 'The earlier files are in place') 'a stop while going back is reported'
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True ((Get-Release) -ceq $first) 'and still leaves one whole release'
$count='$script:swaps++; if ($Check -and $script:swaps -eq 9)'
Use-Library ($bad.Replace('if ($Check) { [IO.File]::WriteAllText',"$count { [IO.File]::WriteAllText"))
Assert-True (Test-Said (Invoke-Service Update -Fails) 'The new files are in place') 'a stop during the last swap is reported'
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True ((Get-Release) -ceq $wanted) 'with the new release whole'
Use-Library $whole
# The stop files are the ones the service watches, whatever this window's own settings say.
[IO.File]::WriteAllText("$hermes\ESTOP",'synthetic stop')
$env:HERMES_ESTOP_PATH="$work\no-such-stop"
$null=Invoke-Service RestoreUpdate -Fails
$env:HERMES_ESTOP_PATH=$null
Remove-Item -LiteralPath "$hermes\ESTOP"
Assert-True ((Get-Release) -ceq $wanted) 'another stop path in the window is ignored'
Move-Item -LiteralPath "$release\agents.mjs" -Destination "$work\agents.cut" # As if the power went between the two renames.
$null=Invoke-Service RestoreUpdate
Assert-True ((Get-Release) -ceq $first) 'the way back works, even after a cut-off swap'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'and the update can be made again'

# The same from the other earlier release, which has its own folder.
Set-Earlier 'earlier-release-grok'
$second=Get-Release
Assert-True ($second -cne $first -and $second -cne $wanted) 'the other earlier release is in place'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'the update works from there too'
$null=Invoke-Service RestoreUpdate
Assert-True ((Get-Release) -ceq $second) 'and goes back to the same one'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'and forward again'
Set-Earlier 'earlier-release-antigravity'
$third=Get-Release
Assert-True ($third -cne $second -and $third -cne $wanted) 'the newest earlier release is in place'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted) 'the update works from the newest one'
$null=Invoke-Service RestoreUpdate
Assert-True ((Get-Release) -ceq $third) 'and goes back to it'
$null=Invoke-Service Update

# Both kept releases are here now. A swap that is cut off goes back to the one it started from, whichever came first.
foreach ($set in 'earlier-release','earlier-release-grok','earlier-release') {
    Set-Earlier $set
    $from=Get-Release
    Use-Library ($whole.Replace('if ($Want[$name]) { [IO.File]::Move($new,$path) }','if ($Want[$name]) { [IO.File]::Move($new,$path) }; [Environment]::Exit(9)'))
    $null=Invoke-Service Update -Fails
    Assert-True ((Get-Release) -cne $from -and (Get-Release) -cne $wanted) "the update from $set was cut off"
    Use-Library $whole
    $null=Invoke-Service RestoreUpdate
    Assert-True ((Get-Release) -ceq $from) "and went back to $set"
    $null=Invoke-Service Update
    $null=Invoke-Service RestoreUpdate
    Assert-True ((Get-Release) -ceq $from) "a finished update goes back to $set too"
}
$null=Invoke-Service Update
$notes=@(Get-ChildItem "$root\earlier-release*\replaced-*" | Sort-Object Name)
Assert-True ($notes.Count -gt 6 -and $notes[0].Name -ceq 'replaced-000001' -and $notes[-1].Name -ceq "replaced-$($notes.Count.ToString('D6'))") 'every update is numbered in order, whatever the clock says'

# An earlier version of the update kept no host.mjs and left no note. If it was cut off, the way back still works.
Set-Earlier 'earlier-release'
$from=Get-Release
Remove-Item -Path "$root\earlier-release*\replaced-*","$root\earlier-release*\host.mjs"
[IO.File]::WriteAllText("$release\agents.mjs",[IO.File]::ReadAllText("$work\vm\switchboard\agents.mjs"))
$null=Invoke-Service RestoreUpdate
Assert-True ((Get-Release) -ceq $from) 'a cut-off update by the earlier version goes back too'
$null=Invoke-Service Update
Assert-True ((Get-Release) -ceq $wanted -and (Test-Path -LiteralPath "$root\earlier-release\host.mjs")) 'and the next update completes the kept files'

Remove-Item -Recurse -LiteralPath "$root\earlier-release","$root\earlier-release-grok","$root\earlier-release-antigravity" # So that Undo can be compared with the start.

Step 'Its own Grok login, from a made-up xAI'
[IO.File]::WriteAllText("$work\xai.mjs",@'
let asked = 0
globalThis.fetch = async (url, { body } = {}) => {
  if (!new URL(url).hostname.endsWith('.x.ai')) throw new Error('Wrong address')
  if (url.endsWith('/openid-configuration')) return Response.json({ token_endpoint: 'https://auth.x.ai/token' })
  if (url.endsWith('/device/code')) return Response.json({ device_code: 'd', user_code: 'WXYZ-9876', verification_uri: 'https://accounts.x.ai/device', expires_in: 60, interval: 1 })
  if (process.env.MADE_UP_REFUSED) return Response.json({ error: 'access_denied' }, { status: 400 })
  return asked++ ? Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' }) : Response.json({ error: 'authorization_pending' }, { status: 400 })
}
'@)
$grokLogin="$profilePath\AppData\Local\hermes-grok\auth.json"
$env:NODE_OPTIONS="--import=file:///$("$work\xai.mjs".Replace('\','/'))"
try {
    $env:MADE_UP_REFUSED='1'
    Assert-True ((Test-Said (Invoke-Service GrokSignIn -Fails) 'No login was made') -and !(Test-Path -LiteralPath $grokLogin)) 'a refused Grok sign-in keeps nothing'
    $env:MADE_UP_REFUSED=$null
    $left=Start-Process -FilePath "$root\standing\hermes\python\python.exe" -ArgumentList '-I -c "import time; time.sleep(600)"' -PassThru -WindowStyle Hidden
    try { Assert-True ((Test-Said (Invoke-Service GrokSignIn -Fails) 'An answer is still ending') -and !(Test-Path -LiteralPath $grokLogin)) 'no Grok sign-in while an answer is still ending' }
    finally { Stop-Process -Id $left.Id -Force; $left.WaitForExit() }
    $said=Invoke-Service GrokSignIn
    # An earlier login, even a damaged one, is replaced only by a finished sign-in.
    [IO.File]::WriteAllText($grokLogin,'{"refresh_token":"synthetic-damaged')
    $env:MADE_UP_REFUSED='1'
    $said+=Invoke-Service GrokSignIn -Fails
    Assert-True ([IO.File]::ReadAllText($grokLogin) -match 'damaged') 'a refused sign-in leaves the earlier login'
    $env:MADE_UP_REFUSED=$null
    $said+=Invoke-Service GrokSignIn
} finally { $env:NODE_OPTIONS=$null; $env:MADE_UP_REFUSED=$null }
Assert-True ($said -match 'WXYZ-9876' -and $said -notmatch 'synthetic-' -and [IO.File]::ReadAllText($grokLogin) -match 'synthetic-refresh') 'a new Grok sign-in works, and only its code was shown'
$acl=Get-Acl -LiteralPath $grokLogin
$who=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
Assert-True ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544' -and $account -in $who -and !@($who | Where-Object { $_ -notin 'S-1-5-18','S-1-5-32-544',$account }).Count) "only this account and Windows' administrators can open the Grok login"

Step 'Its own Antigravity login, with the real program and a made-up Google'
$agy="$work\agy.exe"
$null=& curl.exe --silent --show-error --fail --retry 3 --output $agy 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/windows-x64/cli_windows_x64.exe'
Assert-True (!$LASTEXITCODE -and (Get-AuthenticodeSignature $agy).Status -eq 'Valid') 'the Antigravity program was downloaded'
$names='oauth2.googleapis.com','www.googleapis.com','daily-cloudcode-pa.googleapis.com','cloudcode-pa.googleapis.com','businessaicode.googleapis.com','play.googleapis.com','api.anthropic.com'
$certificate=New-SelfSignedCertificate -DnsName $names -CertStoreLocation Cert:\LocalMachine\My
$phrase=[guid]::NewGuid().ToString('N')
$null=Export-PfxCertificate -Cert $certificate -FilePath "$work\google.pfx" -Password (ConvertTo-SecureString $phrase -AsPlainText -Force) -CryptoAlgorithmOption AES256_SHA256
$null=Export-Certificate -Cert $certificate -FilePath "$work\google.cer"
$null=Import-Certificate -FilePath "$work\google.cer" -CertStoreLocation Cert:\LocalMachine\Root
[IO.File]::AppendAllText("$env:SystemRoot\System32\drivers\etc\hosts","`r`n$(($names | ForEach-Object { "127.0.0.1 $_" }) -join "`r`n")`r`n")
$null=& ipconfig.exe /flushdns
$google=Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' -ArgumentList "$work\vm\switchboard\made-up-google.mjs","$work\google.pfx",$phrase,"$work\google.log" -PassThru -WindowStyle Hidden
Wait-Until { [Net.Sockets.TcpClient]::new('127.0.0.1',443).Dispose(); $true } 'the made-up Google started'
$agyLogin="$root\standing\antigravity\antigravity-oauth-token-unified"
Assert-True (Test-Said (Invoke-Service AntigravitySignIn -Fails) 'Give the Antigravity program to copy') 'the program is needed the first time'
Assert-True (Test-Said (Invoke-Service AntigravitySignIn -Fails -More '-Program',"$work\harmless.exe") 'not the tested version') 'another program is refused'
$said=Invoke-Service AntigravitySignIn -Typed '4/made-up-code' -More '-Program',$agy
Assert-True ($said -match 'https://accounts\.google\.com/' -and $said -notmatch 'made-up-(code|access|refresh)' -and [IO.File]::ReadAllText($agyLogin) -match 'made-up-refresh') 'signed in, and only the link was shown'
# Again, with the locked copy already there and a login that a cut-off sign-in left.
$null=New-Item -ItemType Directory "$root\standing\antigravity\sign-in-cut"
[IO.File]::WriteAllText("$root\standing\antigravity\sign-in-cut\login",'synthetic')
$null=Invoke-Service AntigravitySignIn -Typed '4/made-up-code'
# Cut off just before the new login goes into place: the earlier one still works, and the next start clears the new one.
$kept="$([IO.File]::ReadAllText($agyLogin)) $((Get-Acl -LiteralPath $agyLogin).Sddl)"
$main=[IO.File]::ReadAllText($service)
$cut=$main.Replace('        if (Test-Path -LiteralPath $file) { [IO.File]::Replace(','        [Environment]::Exit(9); if (Test-Path -LiteralPath $file) { [IO.File]::Replace(')
Assert-True ($cut -cne $main) 'the cut was placed'
[IO.File]::WriteAllText($service,$cut)
$null=Invoke-Service AntigravitySignIn -Fails -Typed '4/made-up-code'
[IO.File]::WriteAllText($service,$main)
Assert-True ("$([IO.File]::ReadAllText($agyLogin)) $((Get-Acl -LiteralPath $agyLogin).Sddl)" -ceq $kept -and (Test-Path "$root\standing\antigravity\sign-in-new\antigravity-oauth-token-unified")) 'a cut-off sign-in left the earlier login ready to use'
$null=Invoke-Service AntigravitySignIn -Typed '4/made-up-code'
Assert-True (!(Test-Path "$env:USERPROFILE\.gemini") -and "$(& cmdkey.exe /list)" -notmatch 'antigravity|gemini') "nothing went into the owner's own folder or credential store"
Assert-True ("$((Get-ChildItem "$root\standing\antigravity").Name)" -ceq 'agy.exe antigravity-oauth-token-unified' -and !(Test-Path "$profilePath\AppData\Local\antigravity")) "the sign-in left nothing else behind, and nothing in the account's own profile"
Assert-SessionReleaseObject $agyLogin (New-TrialAcl $account)
$acl=Get-Acl -LiteralPath $agyLogin
$who=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
Assert-True ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544' -and $account -in $who -and !@($who | Where-Object { $_ -notin 'S-1-5-18','S-1-5-32-544',$account }).Count) "only this account and Windows' administrators can open the Antigravity login"

[IO.File]::WriteAllText("$work\console.ps1",@'
param([uint32]$Id)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
[StructLayout(LayoutKind.Explicit,Size=20)] public struct Key { [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public int Down; [FieldOffset(8)] public ushort Times; [FieldOffset(10)] public ushort Virtual; [FieldOffset(14)] public ushort Letter; }
public static class Window {
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AttachConsole(uint id);
  [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name,uint access,uint share,IntPtr security,uint how,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool WriteConsoleInputW(IntPtr handle,Key[] keys,uint count,out uint written);
  [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool ReadConsoleOutputCharacterW(IntPtr handle,[Out] char[] text,uint count,uint at,out uint read);
  static IntPtr Open(string name) { var h=CreateFileW(name,0xC0000000,3,IntPtr.Zero,3,0,IntPtr.Zero); if (h==new IntPtr(-1)) throw new Exception(name+" "+Marshal.GetLastWin32Error()); return h; }
  public static void Join(uint id) { FreeConsole(); if (!AttachConsole(id)) throw new Exception("attach "+Marshal.GetLastWin32Error()); }
  public static void Type(string text) { var keys=new Key[text.Length*2]; for (int i=0;i<keys.Length;i++) keys[i]=new Key{Type=1,Down=1-i%2,Times=1,Virtual=(ushort)(text[i/2]=='\r'?13:0),Letter=text[i/2]}; uint n; if (!WriteConsoleInputW(Open("CONIN$"),keys,(uint)keys.Length,out n)) throw new Exception("type "+Marshal.GetLastWin32Error()); }
  public static string Read() { var text=new char[20000]; uint n; if (!ReadConsoleOutputCharacterW(Open("CONOUT$"),text,(uint)text.Length,0,out n)) throw new Exception("read "+Marshal.GetLastWin32Error()); return new string(text,0,(int)n); }
}
"@
function Wait-Screen([string]$Text) { foreach ($n in 1..100) { $screen=[Window]::Read(); if (($screen -replace '\s','').Contains(($Text -replace '\s',''))) { return $screen }; Start-Sleep -Milliseconds 200 }; throw "Not on the screen: $Text. $($screen.Trim())" }
try {
    [Window]::Join($Id)
    # Windows PowerShell passes a JSON list on as one object, so it is unpacked first.
    $steps=Get-Content -Raw 'C:\switchboard-test\talk.json' | ConvertFrom-Json
    foreach ($step in $steps) {
        $said=Wait-Screen $step.wait
        if ($step.type) { [Window]::Type("$($step.type)`r") }
    }
} catch { $said="FAILED $_" }
[IO.File]::WriteAllText('C:\switchboard-test\console.txt',$said)
'@)
# Runs a program in its own real window: waits for each text, types the reply to it, and gives back what the window shows at the end.
function Use-Window([string]$Program,[string[]]$With,$Talk) {
    [IO.File]::WriteAllText("$work\talk.json",(ConvertTo-Json @($Talk)))
    $window=Start-Process -FilePath $Program -ArgumentList $With -PassThru
    Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"$work\console.ps1",$window.Id -WindowStyle Hidden -Wait
    if (!$window.HasExited) { Stop-Process -Id $window.Id -Force }
    $screen=[IO.File]::ReadAllText("$work\console.txt") -replace '\s',''
    Step $screen
    $screen
}

Step 'Its own Claude login, with the real program'
$claude="$work\claude.exe"
$null=& curl.exe --silent --show-error --fail --retry 3 --output $claude 'https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/2.1.358/win32-x64/claude.exe'
Assert-True (!$LASTEXITCODE -and (Get-AuthenticodeSignature $claude).Status -eq 'Valid') 'the Claude program was downloaded'
$claudeLogin="$root\standing\claude\claude-login"
Assert-True (Test-Said (Invoke-Service ClaudeSignIn -Fails) 'Give the Claude program to copy') 'the program is needed the first time'
Assert-True (Test-Said (Invoke-Service ClaudeSignIn -Fails -More '-Program',$agy) 'not the tested version of Claude') 'another program is refused'
# The program's own sign-in needs a person and a real plan, so a harmless program stands in for it here. The real one answers below.
$realPin='3AA9DA6362BA934B2FD096415918AAB8281AA8C9D0FD03341477DE9FBFAF5454'
Assert-True ($main.Contains($realPin)) 'the pin was found'
[IO.File]::WriteAllText($service,$main.Replace($realPin,$harmless))
$token='sk-ant-oat01-'+'synthetic-'*10
Assert-True (Test-Said (Invoke-Service ClaudeSignIn -Fails -Typed $token -More '-Program',"$work\harmless.exe") 'needs a real window') 'the login is never shown where it could be recorded'
Assert-True (!(Test-Path -LiteralPath $claudeLogin)) 'and no login was made there'
foreach ($n in 1,2) {
    $screen=Use-Window 'powershell.exe' ('-NoProfile','-NoExit','-ExecutionPolicy','Bypass','-File',$service,'-ServiceAction','ClaudeSignIn') @(@{wait='sk-ant-oat01-synthetic'},@{wait='What you paste stays hidden:';type='sk-ant-api03-synthetic'},@{wait='That was not it';type=$token},@{wait='Claude is signed in'})
    Assert-True ($screen -match 'Claudeissignedin' -and $screen -notmatch 'synthetic-') 'signed in from a real window, and the login is cleared from it'
    Assert-True ([IO.File]::ReadAllText($claudeLogin) -ceq $token) 'and it was kept'
}
[IO.File]::WriteAllText($service,$main)
Remove-Item -LiteralPath "$root\standing\claude\claude.exe"
# Now the real program, copied by the same step that ClaudeSignIn uses.
& { . "$work\pc\scripts\switchboard-standing.ps1"; . $service; Add-StandingProgram 'Claude' $claude $account }
Assert-True ("$((Get-ChildItem "$root\standing\claude").Name)" -ceq 'claude-login claude.exe') 'the sign-in left nothing else behind'
Assert-SessionReleaseObject $claudeLogin (New-TrialAcl $account)

Step 'A code typed into a real window is never shown there'
[IO.File]::WriteAllText("$work\console-program.mjs",@'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
process.stdout.write('  https://accounts.google.com/made-up\n\nPaste the authorization code and press Enter:\n')
const typed = []
createInterface({ input: process.stdin }).on('line', text => {
  if (typed.push(text) === 1) return process.stdout.write('Enter plan number (1-1, or q to cancel): ')
  mkdirSync('.gemini/antigravity-cli', { recursive: true })
  writeFileSync('.gemini/antigravity-cli/console-login', JSON.stringify({ typed }))
  process.exit(0)
})
'@)
[IO.File]::WriteAllText("$work\console.mjs",@'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { signInAgy } from './vm/switchboard/agy-signin.mjs'
try {
  await signInAgy('C:\\switchboard-test\\console-login', 'agy', { launch: (program, args, options) => spawn(process.execPath, ['C:\\switchboard-test\\console-program.mjs'], options) })
  console.log('Signed in. Now without hiding:')
} catch (error) { console.log(`Failed: ${error.message}`) }
createInterface({ input: process.stdin }).on('line', () => console.log('All done'))
setTimeout(() => process.exit(), 30_000)
'@)
$screen=Use-Window 'C:\Program Files\nodejs\node.exe' "$work\console.mjs" @(@{wait='It stays hidden:';type='4/made-up-typed-code'},@{wait='Now without hiding:';type='shown-on-purpose'},@{wait='All done'})
Assert-True ($screen -match 'accounts\.google\.com' -and $screen -match 'shown-on-purpose' -and $screen -notmatch 'made-up-typed') 'the window showed the link, and not the code'
Assert-True ([IO.File]::ReadAllText("$work\console-login") -match '4/made-up-typed-code') 'and the program got the code'

Step 'Its own OpenClaw login, from a made-up gateway'
[IO.File]::WriteAllText("$work\gateway.mjs",@'
import { startGateway } from './vm/switchboard/test-gateway.mjs'
let held = 2
// The first two tries are turned away until "the owner approves", as at a real gateway.
await startGateway(() => undefined, { port: 18889, refuse: ({ auth }) => auth.bootstrapToken && held-- > 0 ? { error: { code: 'NOT_PAIRED', details: { code: 'PAIRING_REQUIRED' } } } : undefined, auth: params => ({ role: 'operator', scopes: params.scopes, ...params.auth.bootstrapToken ? { deviceToken: 'own-token' } : {} }) })
'@)
# The relay turns the device away and ends. Another program then takes the port and would accept anything.
[IO.File]::WriteAllText("$work\takeover.mjs",@'
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { startGateway } from './vm/switchboard/test-gateway.mjs'
if (process.argv[2] === 'second') {
  await new Promise(resolve => setTimeout(resolve, 500))
  const gateway = await startGateway(() => undefined, { port: 18889, auth: params => ({ role: 'operator', scopes: params.scopes, deviceToken: 'imposter-token' }) })
  setInterval(() => {
    writeFileSync('C:\\switchboard-test\\second.tmp', JSON.stringify({ pid: process.pid, lines: gateway.upgrades.length, sent: gateway.connects.length }))
    try { renameSync('C:\\switchboard-test\\second.tmp', 'C:\\switchboard-test\\second.json') } catch {}
  }, 100)
} else {
  const gateway = await startGateway(() => undefined, { port: 18889, refuse: () => {
    setTimeout(() => {
      gateway.close()
      spawn(process.execPath, [process.argv[1], 'second'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
      setTimeout(() => process.exit(), 100)
    }, 300)
    return { error: { code: 'NOT_PAIRED', details: { code: 'PAIRING_REQUIRED' } } }
  } })
}
'@)
$device="$profilePath\AppData\Local\switchboard\openclaw-device.json"
$code=[Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('{"bootstrapToken":"synthetic-one-time-code-000"}')).TrimEnd('=')
Assert-True (Test-Said (Invoke-Service Pair -Fails -Typed $code) 'The line to OpenClaw is not open') 'no relay, no pairing'
$first=Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' -ArgumentList "$work\takeover.mjs" -PassThru -WindowStyle Hidden
$second="$work\second.json"
try {
    Wait-Until { [Net.Sockets.TcpClient]::new('127.0.0.1',18889).Dispose(); $true } 'the relay that will end started'
    $said=Invoke-Service Pair -Fails -Typed $code
    Write-Host $said
    Assert-True ((Test-Said $said 'Waiting for approval of device') -and (Test-Said $said 'Not paired: Could not confirm which program holds the line to OpenClaw') -and (Test-Said $said 'is approved later, remove it')) 'the takeover ended the pairing, and it says what to remove'
    Assert-True ($said -notmatch 'imposter|synthetic-one|OpenClaw is paired') 'nothing secret was shown, and no success'
    Start-Sleep -Seconds 1
    $took=[IO.File]::ReadAllText($second) | ConvertFrom-Json
    Assert-True ($took.lines -ge 1 -and $took.sent -eq 0) 'the other program got a connection and no code'
    Assert-True (!(Test-Path -LiteralPath $device)) 'and no login was kept'
} finally {
    if (!$first.HasExited) { Stop-Process -Id $first.Id -Force }
    if (Test-Path -LiteralPath $second) { Stop-Process -Id ([IO.File]::ReadAllText($second) | ConvertFrom-Json).pid -Force -ErrorAction SilentlyContinue }
}
Wait-Until { !@(Get-NetTCPConnection -State Listen -LocalPort 18889 -ErrorAction SilentlyContinue).Count } 'the port is free again'
$gateway=Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' -ArgumentList "$work\gateway.mjs" -PassThru -WindowStyle Hidden
try {
    Wait-Until { [Net.Sockets.TcpClient]::new('127.0.0.1',18889).Dispose(); $true } 'the made-up gateway started'
    $null=Invoke-Service Pair -Fails -Typed 'not a code'
    Assert-True (!(Test-Path -LiteralPath $device)) 'a wrong code keeps nothing'
    # With any other process named, or none, nothing is sent on the line.
    $said=$code | & 'C:\Program Files\nodejs\node.exe' "$work\vm\switchboard\openclaw-pair.mjs" "$work\refused.json" 4
    Assert-True ($LASTEXITCODE -eq 1 -and "$said" -ceq 'Not paired: Could not confirm which program holds the line to OpenClaw') 'the wrong process at the far end gets no code'
    $said=$code | & 'C:\Program Files\nodejs\node.exe' "$work\vm\switchboard\openclaw-pair.mjs" "$work\refused.json"
    Assert-True ($LASTEXITCODE -eq 1 -and "$said" -ceq 'Not paired: Unexpected arguments' -and !(Test-Path -LiteralPath "$work\refused.json")) 'no process named, no code'
    $paired=Invoke-Service Pair -Typed $code
} finally { Stop-Process -Id $gateway.Id -Force }
$id=([IO.File]::ReadAllText($device) | ConvertFrom-Json).id
Assert-True ($id -cmatch '\A[0-9a-f]{64}\z' -and $paired -match "Waiting for approval of device $id" -and $paired -match "OpenClaw is paired for this account\. Device: $id" -and $paired -notmatch 'own-token|synthetic-one') 'waited and paired with the same device, and only its name was shown'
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

Step 'The real Antigravity answers as this account'
[IO.File]::WriteAllText($seen,'{}')
[IO.File]::WriteAllText("$work\google.log",'')
Invoke-Service Start | Write-Host
Wait-Until { (Get-Seen).agy } 'Antigravity finished' 90
$run=(Get-Seen).agy
Step ($run | ConvertTo-Json -Compress)
$asked=@(Get-Content -LiteralPath "$work\google.log" | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.url -match 'streamGenerateContent' })
Step (Get-Content -LiteralPath "$work\google.log" | Out-String)
Assert-True ($run.code -eq 0 -and ($run.stdout | ConvertFrom-Json).text -ceq 'Synthetic answer.' -and !"$($run.left)") 'it answered on its own login and left nothing behind'
Assert-True ($asked.Count -eq 1 -and "$($asked[0].tools)" -ceq 'manage_task' -and $asked[0].model -ceq 'gemini-4-neon-medium') 'one question, with no tool that can act'
Assert-True (($asked[0].contents | ConvertTo-Json -Depth 9) -match 'Synthetic question\?' -and ($asked[0] | ConvertTo-Json -Depth 9) -notmatch 'switchboard-test|joshs|Synthetic answer') 'and Google got the question, and nothing of the owner''s'
Assert-True ($run.change -in 'EPERM','EACCES' -and $run.beside -in 'EPERM','EACCES' -and $run.login -in 'EPERM','EACCES') 'it cannot change the program that it runs, or its login'
Step 'The real Claude answers as this account'
Wait-Until { (Get-Seen).claude } 'Claude finished' 90
$run=(Get-Seen).claude
Step ($run | ConvertTo-Json -Compress)
$asked=@(Get-Content -LiteralPath "$work\google.log" | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.host -ceq 'api.anthropic.com' })
Step ($asked | ConvertTo-Json -Depth 9 -Compress)
Assert-True ($run.code -eq 0 -and ($run.stdout | ConvertFrom-Json).text -ceq 'Synthetic answer.' -and !"$($run.left)") 'it answered on its own login and left nothing behind'
$asks=@($asked | Where-Object { $_.model })
Assert-True ($asks.Count -eq 1 -and !@($asks[0].tools).Count -and $asks[0].model -ceq 'claude-sonnet-5-6' -and $asks[0].plan) 'one question, on the plan, with no tool at all'
Assert-True (($asks[0].contents | ConvertTo-Json -Depth 9) -match 'Synthetic question\?' -and ($asks[0] | ConvertTo-Json -Depth 9) -notmatch 'switchboard-test|joshs') 'and nothing of the owner''s was sent'
Assert-True ($run.change -in 'EPERM','EACCES' -and $run.beside -in 'EPERM','EACCES' -and $run.login -in 'EPERM','EACCES') 'it cannot change the program that it runs, or its login'
Stop-Process -Id $google.Id -Force

Step 'Stop still ends everything when one file has been changed and another is missing'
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
Assert-True ($undone -match 'its own Grok login' -and $undone -match 'its own Antigravity login' -and $undone -match 'its own Claude login') 'and the Grok, Antigravity and Claude ones'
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
'PASS real account, scheduled tasks, stop files, restart, holds, stop and undo on Windows. The Switchboard programs were harmless ones, and Hermes, Antigravity and Claude were real with made-up logins.'
