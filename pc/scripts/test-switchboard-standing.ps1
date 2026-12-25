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
}
function Disable-ScheduledTask($InputObject,$ErrorAction) { $script:tasks[$InputObject.TaskName].State='Disabled' }
function Stop-ScheduledTask($InputObject,$ErrorAction) {}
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
Register-StandingRelay $Ids
$tasks[$TrialNames[0]].Triggers[0].Repetition.Interval='PT5M'
Assert-Refused { Restore-StandingRelay $Ids } 'Unexpected standing relay action or schedule'
if ($tasks[$TrialNames[0]].State -ne 'Disabled' -or $tasks[$TrialNames[0]].Triggers[0].Repetition.Interval -ne 'PT5M') { throw 'Foreign schedule recovery failed' }

$waits=@(1..8 | ForEach-Object { Get-StandingWait $_ 1 })
if (($waits -join ',') -cne '15,30,60,120,240,480,900,900' -or (Get-StandingWait 1 78) -ne 120) { throw "Unexpected waits: $($waits -join ',')" }

$own='S-1-5-21-1-2-3-1001';$other='S-1-5-21-1-2-3-1002'
Assert-StandingAccount $other $own $other $false
Assert-Refused { Assert-StandingAccount $own $own $own $false } 'The standing host needs its own account'
Assert-Refused { Assert-StandingAccount $other $own $own $false } 'Run the standing host as its own standard account'
Assert-Refused { Assert-StandingAccount $other $own $other $true } 'Run the standing host as its own standard account'
Assert-Refused { Assert-StandingAccount 'S-1-5-19' $own 'S-1-5-19' $false } 'Invalid standing account'

$slept=New-Object Collections.ArrayList
$starts=0
function Assert-StandingAccount {}
function Start-Sleep($Seconds) { [void]$slept.Add($Seconds) }
function Start-TrialDesktop([switch]$SuperviseGuard) {
    if (!$SuperviseGuard) { throw 'Started without its guard' }
    if (Get-Variable -Name TrialDesktopLaunchAttempted -Scope Script -ErrorAction SilentlyContinue) { throw 'Launch flag not cleared' }
    $script:TrialDesktopLaunchAttempted=$true
    $script:starts++
    if ($script:starts -eq 2) { throw 'Trial guard exited before desktop shutdown' }
    if ($script:starts -eq 4) { throw 'Forced desktop stop. Remote cancellation unconfirmed. Do not retry.' }
    if ($script:starts -eq 3) { return 78 }
    0
}
Assert-Refused { Invoke-StandingDesktop $other $own } 'Forced desktop stop. Remote cancellation unconfirmed. Do not retry.'
if ($starts -ne 4 -or ($slept -join ',') -cne '15,30,120') { throw "Unexpected restarts: $starts, $($slept -join ',')" }
'PASS standing relay start, stop, refusal and rollback, account rule, and restart waits.'
