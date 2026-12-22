# Synthetic scheduler stubs only. No access to installed tasks or files.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-trial-tasks.ps1"
$TrialRoot='C:\fixture-switchboard'
$ProbePath="$TrialRoot\probe.exe"
$TrialNames='fixture-host','fixture-hermes','fixture-openclaw'
$Ids=@('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
$StartMs=1000 * [DateTimeOffset]::UtcNow.AddMinutes(15).ToUnixTimeSeconds()
function Assert-ReaderAdmin {}
function Assert-OwnerStopClear {}
function Assert-TrialPath($Path) {
    if ($Path -cnotin "$TrialRoot\SwitchboardSession.exe","$TrialRoot\SwitchboardSendV2.exe") { throw 'Unexpected fixture path' }
}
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
function New-ScheduledTaskTrigger([switch]$Once,$At) {
    if (!$Once -or !$At) { throw 'Unexpected fixture trigger' }
    [pscustomobject]@{
        CimClass=@{CimClassName='MSFT_TaskTimeTrigger'};StartBoundary=$null;EndBoundary=$null;Enabled=$null
        Repetition=@{Interval=$null};RandomDelay='PT0S'
    }
}
function Copy-FixtureTask($Source) {
    [pscustomobject]@{
        TaskName=$Source.TaskName;TaskPath=$Source.TaskPath;Description=$Source.Description;State=$Source.State
        Actions=@($Source.Actions);Triggers=$Source.Triggers;Principal=$Source.Principal;Settings=$Source.Settings.Clone()
    }
}
function Get-ScheduledTask($TaskPath,$TaskName,$ErrorAction) {
    if ($TaskPath -ne '\') { throw 'Unexpected task folder' }
    if ($TaskName) { Copy-FixtureTask $script:tasks[$TaskName] }
    else { foreach ($fixture in $script:tasks.Values) { Copy-FixtureTask $fixture } }
}
function Set-ScheduledTask($InputObject,$ErrorAction) {
    if ($script:tasks[$InputObject.TaskName].State -ne 'Disabled') { throw 'Fixture update attempted while enabled' }
    if ($script:failSet -and $InputObject.TaskName -eq $TrialNames[1] -and $InputObject.Triggers) { throw 'Fixture set failure' }
    $script:tasks[$InputObject.TaskName]=Copy-FixtureTask $InputObject
}
function Enable-ScheduledTask($InputObject,$ErrorAction) {
    if ($script:failEnable -and $InputObject.TaskName -eq $TrialNames[2]) { throw 'Fixture enable failure' }
    $script:tasks[$InputObject.TaskName].State='Ready'
}
function Disable-ScheduledTask($InputObject,$ErrorAction) { $script:tasks[$InputObject.TaskName].State='Disabled' }
function Stop-ScheduledTask($InputObject,$ErrorAction) {
    if ($script:tasks[$InputObject.TaskName].State -ne 'Disabled') { $script:tasks[$InputObject.TaskName].State='Ready' }
}
function Start-ScheduledTask { throw 'Explicit start forbidden' }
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
function Assert-FixtureRestored {
    Assert-ReaderSetup $Ids
    foreach ($task in $script:tasks.Values) {
        if ($task.Triggers -or $task.Settings.ExecutionTimeLimit -ne 'PT1M' -or
            $task.Settings.AllowDemandStart -ne $true -or $task.Settings.Priority -ne 6) { throw 'Fixture settings not restored' }
    }
}

Reset-FixtureTasks
Register-TrialTasks $Ids $StartMs
$plannedStart=[DateTimeOffset]::FromUnixTimeMilliseconds($StartMs)
foreach ($n in 0..2) {
    $task=$tasks[$TrialNames[$n]]
    $count=if ($n -eq 0) {1} else {25}
    $limit=if ($n -eq 0) {'PT48H'} else {'PT4M'}
    if ($task.State -ne 'Ready' -or $task.Triggers.Count -ne $count -or $task.Settings.ExecutionTimeLimit -ne $limit -or
        $task.Settings.AllowDemandStart -or $task.Settings.StartWhenAvailable -or $task.Settings.RestartCount) { throw 'Unexpected trial plan' }
    for ($i=0; $i -lt $count; $i++) {
        $slot=2*$i + $n%2
        $opens=$plannedStart.AddSeconds(3456*$slot)
        $closes=if ($n -eq 0) {$plannedStart.AddHours(48)} else {$opens.AddMinutes(5)}
        if ($n -eq 2 -and $i -eq 0) { $opens=$plannedStart.AddSeconds(90) }
        if ([DateTimeOffset]::Parse($task.Triggers[$i].StartBoundary) -ne $opens -or
            [DateTimeOffset]::Parse($task.Triggers[$i].EndBoundary) -ne $closes) { throw 'Unexpected UTC boundary' }
    }
}
$tasks[$TrialNames[0]].State='Running'
Restore-TrialTasks $Ids $StartMs
Restore-TrialTasks $Ids $StartMs
Assert-FixtureRestored

foreach ($failure in 'set','enable') {
    Reset-FixtureTasks
    $failSet=$failure -eq 'set'
    $failEnable=$failure -eq 'enable'
    $reason=''
    try { Register-TrialTasks $Ids $StartMs } catch { $reason=$_.Exception.Message }
    if ($reason -cne "Fixture $failure failure") { throw "Unexpected registration failure: $reason" }
    Assert-FixtureRestored
}
$failSet=$failEnable=$false
Register-TrialTasks $Ids $StartMs
$tasks[$TrialNames[1]].Actions[0].Arguments='foreign'
$rejected=$false
try { Restore-TrialTasks $Ids $StartMs } catch { $rejected=$true }
if (!$rejected -or $tasks[$TrialNames[1]].Actions[0].Arguments -cne 'foreign' -or
    $tasks[$TrialNames[0]].State -ne 'Disabled' -or $tasks[$TrialNames[2]].State -ne 'Disabled') { throw 'Foreign task recovery failed' }
$tasks[$TrialNames[0]].State='Running'
$tasks[$TrialNames[2]].State='Ready'
Disable-TrialNamedTasks
if (@($tasks.Values | Where-Object { $_.State -ne 'Disabled' }).Count) { throw 'Named disable must not depend on the task action' }
'PASS exact UTC slots, hard timeouts, idempotent recovery, partial failures and foreign task refusal.'
