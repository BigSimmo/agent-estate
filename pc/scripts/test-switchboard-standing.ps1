# Synthetic scheduler and process stubs only. No access to installed tasks, files or programs.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-trial-tasks.ps1"
. "$PSScriptRoot\switchboard-standing.ps1"
$TrialRoot='C:\fixture-switchboard'
$ProbePath="$TrialRoot\probe.exe"
$TrialNames='fixture-host','fixture-hermes','fixture-openclaw'
$AllTrialNames=$TrialNames
$Ids=@('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
function Assert-ReaderAdmin {}
function Assert-OwnerStopClear { if ($script:stopped) { throw 'Fixture stop' } }
function Assert-TrialPath($Path) { if ($Path -cne "$TrialRoot\SwitchboardSession.exe") { throw 'Unexpected fixture path' } }
function Get-TrialSids { $script:Ids }
function Assert-ReaderSetup([string[]]$Ids) {
    foreach ($n in 0..2) {
        $diagnostic=Get-TrialTask $n $Ids
        if ($diagnostic.State -ne 'Disabled' -or !(Test-CurrentAction $diagnostic $n $Ids)) { throw 'Unexpected fixture baseline' }
    }
}
function New-ScheduledTaskAction($Execute,$Argument,$WorkingDirectory) {
    [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}
}
function New-ScheduledTaskTrigger([switch]$Once,$At,$RepetitionInterval) {
    if (!$Once -or !$At -or $RepetitionInterval.TotalSeconds -ne 60) { throw 'Unexpected fixture trigger' }
    [pscustomobject]@{
        CimClass=@{CimClassName='MSFT_TaskTimeTrigger'};StartBoundary=$null;EndBoundary=$null;Enabled=$null
        Repetition=@{Interval='PT1M';Duration=$null};RandomDelay='PT0S'
    }
}
function Copy-FixtureTask($Source) {
    [pscustomobject]@{
        TaskName=$Source.TaskName;TaskPath=$Source.TaskPath;Description=$Source.Description;State=$Source.State
        Actions=@($Source.Actions);Triggers=$Source.Triggers;Principal=$Source.Principal;Settings=$Source.Settings.Clone()
    }
}
function Get-ScheduledTask($TaskPath,$TaskName,$ErrorAction) {
    if ($TaskName) { Copy-FixtureTask $script:tasks[$TaskName] }
    else { foreach ($fixture in $script:tasks.Values) { Copy-FixtureTask $fixture } }
}
function Set-ScheduledTask($InputObject,$ErrorAction) {
    if ($script:tasks[$InputObject.TaskName].State -ne 'Disabled') { throw 'Fixture update attempted while enabled' }
    $script:tasks[$InputObject.TaskName]=Copy-FixtureTask $InputObject
}
function Enable-ScheduledTask($InputObject,$ErrorAction) {
    if ($script:failEnable) { throw 'Fixture enable failure' }
    $script:tasks[$InputObject.TaskName].State='Ready'
    if ($script:onEnable) { & $script:onEnable }
}
function Disable-ScheduledTask($InputObject,$TaskPath,$TaskName,$ErrorAction) {
    $name=if ($TaskName) { $TaskName } else { $InputObject.TaskName }
    $script:tasks[$name].State='Disabled'
}
function Stop-ScheduledTask($InputObject,$TaskPath,$TaskName,$ErrorAction) {}
function Reset-FixtureTasks {
    $script:tasks=@{}
    foreach ($n in 0..2) {
        $script:tasks[$TrialNames[$n]]=[pscustomobject]@{
            TaskName=$TrialNames[$n];TaskPath='\';Description=$TrialTag;Triggers=$null;State='Disabled'
            Actions=@(Get-TrialExec $n $Ids)
            Principal=@{UserId='S-1-5-19';ProcessTokenSidType='Unrestricted';LogonType='ServiceAccount';RunLevel='Limited'}
            Settings=@{ExecutionTimeLimit='PT1M';AllowDemandStart=$true;StartWhenAvailable=$false;RestartCount=0;MultipleInstances='IgnoreNew';Priority=6}
        }
    }
}
function Assert-Refused([scriptblock]$Action,[string]$Message) {
    try { & $Action } catch { if ($_.Exception.Message -ceq $Message) { return }; throw }
    throw "Expected refusal: $Message"
}

Reset-FixtureTasks
Register-StandingRelay $Ids
$relay=$tasks[$TrialNames[0]]
if ($relay.State -ne 'Ready' -or $relay.Settings.ExecutionTimeLimit -ne 'PT0S' -or $relay.Settings.AllowDemandStart -or
    $relay.Actions[0].Arguments -cne "0 $($Ids -join ',') trial" -or $relay.Triggers[0].StartBoundary -cnotmatch 'Z\z') { throw 'Unexpected standing relay' }
if ($tasks[$TrialNames[1]].State -ne 'Disabled' -or $tasks[$TrialNames[2]].State -ne 'Disabled') { throw 'A sender was enabled' }
# A second start must refuse, because the first one is still registered.
Assert-Refused { Register-StandingRelay $Ids } 'Existing task does not match the approved action'
$relay.State='Running'
Restore-StandingRelay $Ids
Restore-StandingRelay $Ids
Assert-ReaderSetup $Ids

Reset-FixtureTasks
$failEnable=$true
Assert-Refused { Register-StandingRelay $Ids } 'Fixture enable failure'
Assert-ReaderSetup $Ids
$failEnable=$false
$stopped=$true
Assert-Refused { Register-StandingRelay $Ids } 'Fixture stop'
Assert-ReaderSetup $Ids
$stopped=$false
Assert-Refused { Register-StandingRelay @($Ids[1],$Ids[0],$Ids[2]) } 'Incorrect reader identity'

# A changed schedule is disabled and reported, never overwritten.
foreach ($change in { $args[0].Repetition.Interval='PT5M' },{ $args[0].Enabled=$false },{ $args[0].EndBoundary='2027-01-01T00:00:00Z' },
    { $args[0].StartBoundary='2099-01-01T00:00:00Z' },{ $args[0].StartBoundary='2026-12-26T00:00:00' },{ $args[0].RandomDelay='PT10M' }) {
    Reset-FixtureTasks
    Register-StandingRelay $Ids
    & $change $tasks[$TrialNames[0]].Triggers[0]
    Assert-Refused { Restore-StandingRelay $Ids } 'Unexpected standing relay action or schedule'
    if ($tasks[$TrialNames[0]].State -ne 'Disabled') { throw 'Foreign schedule recovery failed' }
}
# Something else changes a task while it is being turned on. The whole start is undone.
Reset-FixtureTasks
$onEnable={ $script:tasks[$TrialNames[1]].State='Ready' }
Assert-Refused { Register-StandingRelay $Ids } 'A sender task is not disabled'
Assert-ReaderSetup $Ids
$onEnable={ $script:tasks[$TrialNames[0]].Actions=@(Get-TrialExec 0 $Ids);$script:tasks[$TrialNames[0]].Triggers=$null }
Assert-Refused { Register-StandingRelay $Ids } 'The standing relay was replaced'
if ($tasks[$TrialNames[0]].State -ne 'Disabled') { throw 'Replaced relay left on' }
$onEnable=$null

$waits=@(1..13 | ForEach-Object { Get-StandingWait $_ })
if (($waits -join ',') -cne '15,30,60,120,240,480,900,900,900,900,900,900,3600') { throw "Unexpected waits: $($waits -join ',')" }

$own='S-1-5-21-1-2-3-1001';$other='S-1-5-21-1-2-3-1002'
$config=New-StandingConfig $own $other 'C:\Users\sample\AppData\Local\hermes\ESTOP' 'C:\Users\sample\AppData\Local\hermes\agent-pauses' | ConvertFrom-Json
Assert-StandingAccount $config $other @('S-1-5-32-545')
Assert-Refused { Assert-StandingAccount $config $own @() } 'Run the standing host as its own account'
Assert-Refused { Assert-StandingAccount $config $other @('S-1-1-0','S-1-5-32-544') } 'The standing account must not be an administrator'
Assert-Refused { New-StandingConfig $own $own $config.estop $config.pauses } 'The standing host needs its own account'
Assert-Refused { New-StandingConfig $own 'S-1-5-19' $config.estop $config.pauses } 'Invalid standing account'
foreach ($bad in '','ESTOP','C:ESTOP','\\server\share\ESTOP','C:\x\','C:\a:b') {
    Assert-Refused { New-StandingConfig $own $other $bad $config.pauses } 'Invalid standing stop path'
}

# The restart loop. Each round uses the next scripted condition.
$env:LOCALAPPDATA=Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid())
$slept=New-Object Collections.ArrayList
$starts=0
function Assert-StandingAccount {}
function Start-Sleep($Seconds) { [void]$slept.Add($Seconds);$script:round++ }
function Get-TrialDesktopProcess { if ($script:rounds[$script:round] -eq 'leftover') { 1 } }
function Test-StandingHoldClear { $script:rounds[$script:round] -ne 'held' }
function Start-TrialDesktop([switch]$SuperviseGuard) {
    if ($SuperviseGuard) { throw 'Started with the trial guard' }
    if (Get-Variable -Name TrialDesktopLaunchAttempted -Scope Script -ErrorAction SilentlyContinue) { throw 'Launch flag not cleared' }
    if ($env:HERMES_ESTOP_PATH -cne $config.estop -or $env:HERMES_AGENT_PAUSE_DIR -cne $config.pauses) { throw 'Stop files not bound' }
    $script:TrialDesktopLaunchAttempted=$true
    $script:starts++
    if ($script:rounds[$script:round] -eq 'throw') { throw 'Fixture launch failure' }
    $session=[pscustomobject]@{Handle=1;ExitCode=$script:rounds[$script:round]}
    $session | Add-Member ScriptMethod WaitForExit {}
    $session | Add-Member ScriptMethod Dispose {} -PassThru
}
$rounds=0,'throw',78,'held','leftover',1,0
$round=0
Invoke-StandingDesktop $config $rounds.Count
$log=@(Get-Content -LiteralPath "$env:LOCALAPPDATA/switchboard/standing.log")
if ($starts -ne 5 -or ($slept -join ',') -cne '15,30,60,120,240,480,900' -or
    @($log -match 'not confirmed ended').Count -ne 1 -or @($log -match 'still running').Count -ne 1) { throw "Unexpected restarts: $starts, $($slept -join ',')" }
Remove-Item -Recurse -LiteralPath $env:LOCALAPPDATA
'PASS standing relay start, stop, refusal and rollback, account and stop file rules, and restart holds.'
