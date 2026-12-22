# Synthetic scheduler functions only. No machine state or network access.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-reader-proof.ps1"
. "$PSScriptRoot\switchboard-session-task.ps1"
$TrialRoot='C:\fixture-switchboard'
$ProbePath="$TrialRoot\probe.exe"
$image="$TrialRoot\SwitchboardSession.exe"
$TrialNames='fixture-host','fixture-hermes','fixture-openclaw'
$Ids=@('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
function Assert-ReaderAdmin {}
function Assert-TrialPath($Path) { if ($Path -cne $image) { throw 'Unexpected fixture image' } }
function Get-TrialSids { $script:Ids }
function Assert-ReaderSetup([string[]]$Ids) {
    if (($Ids -join ',') -cne ($script:Ids -join ',') -or (Get-ProofTask 0 $ProbePath).State -ne 'Disabled') {
        throw 'Unexpected fixture baseline'
    }
}
function New-ScheduledTaskAction($Execute,$Argument,$WorkingDirectory) {
    [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}
}
function Get-ScheduledTask($TaskPath,$TaskName,$ErrorAction) {
    if ($TaskPath -ne '\' -or ($TaskName -and $TaskName -cne $job.TaskName)) { throw 'Unexpected fixture task' }
    $job
}
function Export-ScheduledTask($TaskPath,$TaskName,$ErrorAction) {
    if ($TaskPath -ne '\' -or $TaskName -cne $job.TaskName) { throw 'Unexpected fixture export' }
    "<Task><Settings><Priority>$($job.Settings.Priority)</Priority></Settings></Task>"
}
function Set-ScheduledTask($TaskPath,$TaskName,$Action,$ErrorAction) {
    if ($TaskPath -ne '\' -or $TaskName -cne $job.TaskName -or $job.State -ne 'Disabled') { throw 'Unsafe fixture update' }
    $job.Actions=@($Action)
    if ($scenario -eq 'settings-drift' -and $Action.Execute -ceq $ProbePath) { $job.Settings.Priority=7 }
}
function Enable-ScheduledTask($InputObject,$ErrorAction) { $InputObject.State='Ready' }
function Disable-ScheduledTask($InputObject,$ErrorAction) { $InputObject.State='Disabled' }
function Start-ScheduledTask($InputObject,$ErrorAction) {
    if ($InputObject.State -ne 'Ready' -or $InputObject.Actions[0].Execute -cne $image -or
        $InputObject.Actions[0].Arguments -cne ('0 ' + ($Ids -join ','))) { throw 'Wrong fixture start' }
    $script:runs++
    if ($scenario -eq 'stop-running') { $InputObject.State='Running' }
}
function Stop-ScheduledTask($InputObject,$ErrorAction) {
    if ($InputObject.State -ne 'Running') { throw 'Unexpected fixture stop' }
    $script:stops++
    $InputObject.State='Ready'
}
function Get-ScheduledTaskInfo($InputObject,$ErrorAction) {
    $script:reads++
    if ($scenario -eq 'stale' -and $reads -eq 2) {
        return [pscustomobject]@{LastRunTime=0;LastTaskResult=79}
    }
    [pscustomobject]@{LastRunTime=$runs;LastTaskResult=$status}
}
function Start-Sleep($Milliseconds) {}
function Assert-OwnerStopClear {
    $script:checks++
    if ($checks -eq $stopAt) { throw 'Stopped by fixture' }
}
function New-FixtureTask {
    [pscustomobject]@{
        TaskName=$TrialNames[0];TaskPath='\';Description=$TrialTag;Triggers=$null;State='Disabled'
        Actions=@(Get-TrialExec 0 $Ids)
        Principal=@{UserId='S-1-5-19';ProcessTokenSidType='Unrestricted';LogonType='ServiceAccount';RunLevel='Limited'}
        Settings=@{ExecutionTimeLimit='PT1M';Priority=6}
    }
}
foreach ($case in @(
    @{Name='disabled';Status=79;Failure='';StopAt=0;Runs=1;Stops=0},
    @{Name='enabled';Status=0;Failure='Session check did not confirm the disabled exchange';StopAt=0;Runs=1;Stops=0},
    @{Name='network';Status=1;Failure='Session check did not confirm the disabled exchange';StopAt=0;Runs=1;Stops=0},
    @{Name='stale';Status=1;Failure='Session check did not confirm the disabled exchange';StopAt=0;Runs=1;Stops=0},
    @{Name='stop-ready';Status=79;Failure='Stopped by fixture';StopAt=2;Runs=0;Stops=0},
    @{Name='stop-running';Status=79;Failure='Stopped by fixture';StopAt=3;Runs=1;Stops=1},
    @{Name='settings-drift';Status=79;Failure='Session rollback not verified';StopAt=0;Runs=1;Stops=0}
)) {
    $scenario=$case.Name
    $status=$case.Status
    $stopAt=$case.StopAt
    $runs=$stops=$reads=$checks=0
    $job=New-FixtureTask
    $reason=''
    try { Invoke-SessionCheck $Ids } catch { $reason=$_.Exception.Message }
    if ($reason -cne $case.Failure -or $runs -ne $case.Runs -or $stops -ne $case.Stops -or
        $job.State -ne 'Disabled' -or !(Test-CurrentAction $job 0 $Ids) -or
        ($scenario -ne 'settings-drift' -and $job.Settings.Priority -ne 6)) { throw "Failed $scenario / $reason" }
}
$scenario='restore'
$job=New-FixtureTask
$job.State='Running'
$job.Actions=@(New-ScheduledTaskAction $image ('0 ' + ($Ids -join ',')) $TrialRoot)
$stops=0
Restore-SessionCheck $Ids
Restore-SessionCheck $Ids
if ($stops -ne 1 -or $job.State -ne 'Disabled' -or !(Test-CurrentAction $job 0 $Ids)) { throw 'Recovery failed' }
$job.Actions=@(New-ScheduledTaskAction $image 'foreign' $TrialRoot)
$rejected=$false
try { Restore-SessionCheck $Ids } catch { $rejected=$true }
if (!$rejected -or $job.Actions[0].Arguments -cne 'foreign') { throw 'Foreign action changed' }
'PASS disabled response, failure, freshness, stops, settings and interrupted recovery.'
