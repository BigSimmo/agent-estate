# Synthetic command stubs only. Keep task names and roots out of the real namespace.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-reader-proof.ps1"
$TrialNames='fake-reader-0','fake-reader-1','fake-reader-2'
$TrialRoot='C:\fake-switchboard'
$ProbePath="$TrialRoot\old.exe"
$proofExe="$TrialRoot\new.exe"
$ids=@('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
function New-ScheduledTaskAction($Execute,$Argument,$WorkingDirectory) {
    [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}
}
function Get-ScheduledTask($TaskPath,$TaskName) { if ($TaskName -and $TaskName -ne $jobState.TaskName){throw 'peer task'}; $jobState }
function Get-ScheduledTaskInfo { [pscustomobject]@{LastRunTime=$script:runs;LastTaskResult=$result} }
function Set-ScheduledTask($TaskPath,$TaskName,$Action) {
    if ($jobState.State -ne 'Disabled' -or $TaskName -ne $jobState.TaskName) { throw 'unsafe update' }
    $jobState.Actions=@($Action)
}
function Start-ScheduledTask($InputObject) {
    if ($jobState.Actions[0].Execute -cne $proofExe -or $jobState.State -ne 'Ready') { throw 'wrong action' }
    $script:runs++
}
function Stop-ScheduledTask($InputObject) { throw 'unexpected forced stop' }
function Disable-ScheduledTask($InputObject) { $InputObject.State='Disabled' }
function Enable-ScheduledTask($InputObject) { $InputObject.State='Ready' }
function Assert-OwnerStopClear { $script:checks++; if ($checks -eq $stopAt) {throw 'stopped'} }
foreach ($n in 0..2) {
    $jobState=[pscustomobject]@{
        TaskName=$TrialNames[$n];Description=$TrialTag;Triggers=$null;State='Disabled'
        Actions=@(Get-TrialExec $n $ids)
        Principal=@{UserId='S-1-5-19';ProcessTokenSidType='Unrestricted'}
    }
    foreach ($case in 'pass','read-error','stop-before','stop-enabled') {
        $result=if ($case -eq 'read-error'){68}else{0}
        $stopAt=if ($case -eq 'stop-before'){1}elseif ($case -eq 'stop-enabled'){2}else{0}
        $runs=$checks=0
        $reason=''
        try { Invoke-OneProof $n } catch { $reason=$_.Exception.Message }
        $expected=if ($stopAt) {'stopped'}elseif ($result) {'Proof status 68'}else {''}
        if ($expected -cne $reason -or $runs -ne [int](!$stopAt) -or $jobState.State -ne 'Disabled' -or
            !(Test-CurrentAction $jobState $n $ids)) { throw "Failed $case / $n / $reason" }
    }
    $jobState.Actions=@(Get-ProofAction $n $proofExe)
    $jobState.State='Ready'
    Restore-Probe $n
    if ($jobState.State -ne 'Disabled' -or !(Test-CurrentAction $jobState $n $ids)) { throw 'restore incomplete' }
    $jobState.Actions[0].Execute='foreign.exe'
    $rejected=$false
    try {Restore-Probe $n} catch {$rejected=$true}
    if (!$rejected -or $jobState.Actions[0].Execute -cne 'foreign.exe') {throw 'foreign action changed'}
}
'PASS three identities, stop before and after enabling, success, reader failure, manual restore, foreign action refusal.'
