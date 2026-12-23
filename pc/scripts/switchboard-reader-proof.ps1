# Run one short read-only diagnostic per existing identity. No messages, schedules or token output.
[CmdletBinding()]
param([ValidateSet('Preview','Check','Restore','Pipe','RestorePipe')][string]$Operation='Preview')
$ErrorActionPreference='Stop'
$pipeHash='8776BAF94B8870112394CABE4BB8A781C772647E22BFD29D993AAB32A4F15AFA'
function Install-PipeProof {
    $desktop=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($desktop -notmatch '^S-1-5-21-(\d+-){3}\d+$') { throw 'Expected PC owner' }
    $acl=New-TrialAcl $ids[0]
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($desktop),'ReadAndExecute','Allow'))
    $source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\desktop-proof.exe'
    if (!(Test-Path -LiteralPath $proofExe)) {
        Assert-TrialPath $source
        $locked=[IO.File]::Open($source,'Open','Read','Read')
        try {
            if ((Get-FileHash -LiteralPath $source).Hash -cne $pipeHash) {throw 'Unreviewed pipe binary'}
            New-ReaderFile $proofExe $acl ([IO.File]::ReadAllBytes($source))
        } finally { $locked.Dispose() }
    }
    Assert-TrialPath $proofExe
    if ((Get-FileHash -LiteralPath $proofExe).Hash -cne $pipeHash -or
        (Get-Acl -LiteralPath $proofExe).GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI(', 'D:P(') -cne
        $acl.GetSecurityDescriptorSddlForm('Owner,Access')) {throw 'Invalid pipe executable'}
}
function Install-VerifiedFile($Source,$Destination,$Digest) {
    if (!(Test-Path -LiteralPath $Destination)) {
        Assert-TrialPath $Source
        $stream=[IO.File]::Open($Source,'Open','Read','Read')
        try {
            if ((Get-FileHash -LiteralPath $Source).Hash -cne $Digest) { throw 'Wrong source' }
            New-ReaderFile $Destination (New-TrialAcl 'S-1-5-19') ([IO.File]::ReadAllBytes($Source))
        } finally { $stream.Dispose() }
    }
    Assert-TrialPath $Destination
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $Destination) 'S-1-5-19') -or
        (Get-FileHash -LiteralPath $Destination).Hash -cne $Digest) { throw 'Unexpected binary' }
}
function Get-ProofTask([int]$Number,[string]$ProbePath) {
    $job=Get-TrialTask $Number $ids
    if (!$job -or !(Test-CurrentAction $job $Number $ids)) {throw 'Unexpected task'}
    return $job
}
function Get-ProofAction([int]$Number,[string]$ProbePath) {
    Get-TrialExec $Number $ids
}
function Get-RoleTaskName([int]$Number) {
    if ($Number -lt $TrialNames.Count) { return $TrialNames[$Number] }
    return $AllTrialNames[$Number]
}
function Restore-Probe([int]$Number) {
    $taskName=Get-RoleTaskName $Number
    $job=Get-ScheduledTask -TaskPath '\' -TaskName $taskName
    if ($job.Actions[0].Execute -ceq $ProbePath) {
        $original=Get-ProofTask $Number $ProbePath
        if ($original.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $original | Out-Null }
        if ((Get-ProofTask $Number $ProbePath).State -ne 'Disabled') { throw 'Original task was not disabled' }
        return
    }
    $owned=Get-ProofTask $Number $proofExe
    try {
        if ($owned.State -in 'Running','Queued') { Stop-ScheduledTask -InputObject $owned }
    } finally {
        Disable-ScheduledTask -InputObject $owned | Out-Null
    }
    if ((Get-ProofTask $Number $proofExe).State -ne 'Disabled') { throw 'Unverified reader stop' }
    Set-ScheduledTask -TaskPath '\' -TaskName $taskName -Action (Get-ProofAction $Number $ProbePath) | Out-Null
    Disable-ScheduledTask -InputObject (Get-ProofTask $Number $ProbePath) | Out-Null
    if ((Get-ProofTask $Number $ProbePath).State -ne 'Disabled') { throw 'Rollback not verified' }
}
function Invoke-OneProof([int]$Number) {
    $taskName=Get-RoleTaskName $Number
    Assert-OwnerStopClear
    if ((Get-ProofTask $Number $ProbePath).State -ne 'Disabled') {throw 'Not idle'}
    try {
        Set-ScheduledTask -TaskPath '\' -TaskName $taskName -Action (Get-ProofAction $Number $proofExe) | Out-Null
        $job=Get-ProofTask $Number $proofExe
        $before=($job | Get-ScheduledTaskInfo).LastRunTime
        Enable-ScheduledTask -InputObject $job | Out-Null
        $job=Get-ProofTask $Number $proofExe
        if ($job.State -ne 'Ready') {throw 'Not ready'}
        Assert-OwnerStopClear
        Start-ScheduledTask -InputObject $job
        $end=[DateTime]::UtcNow.AddSeconds(75)
        do {
            Start-Sleep -Milliseconds 550
            Assert-OwnerStopClear
            $now=Get-ScheduledTask -TaskPath '\' -TaskName $taskName
            $info=$now | Get-ScheduledTaskInfo
            if ([DateTime]::UtcNow -gt $end) {throw 'Diagnostic timeout'}
        } until ($info.LastRunTime -gt $before -and $now.State -eq 'Ready' -and $info.LastTaskResult -ne 267009)
        if ($info.LastTaskResult -ne 0) {
            if ($info.LastTaskResult -in (60..88)) {throw ('Proof status '+$info.LastTaskResult)}
            throw 'Reader did not complete'
        }
    } finally {
        try { Restore-Probe $Number } catch { throw 'Rollback not verified' }
    }
}
if ($MyInvocation.InvocationName -eq '.') {return}
if ($Operation -eq 'Preview') { 'Preview only. No task or network operations.';return }
if (![Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) {exit 40}
$target='C:\Program Files\SwitchboardTrial\owner-v3'
$pins=@{
    'switchboard-isolation.ps1'='4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-store.ps1'='2C4930E6399FC9B17C1D287AE385D49B25E7A7C563B9D4B0B13AE7961F04B84A'
    'switchboard-owner.ps1'='9832C30F138C01DF655FE8C06AB0C8F26ECC09F250BB664DB170DBE1BC6D711D'
    'switchboard-reader-config.ps1'='DBDBBD399061D88680855978CF7EB93B6D27937BDCB6579AEFF4741F6E06532A'
    'hardstops.mjs'='C789FC63E58C67A9E7FE04726A16A040474D15673863B2FF9DB4F2701B300C7B'
    'protect-ward-flow.mjs'='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
$held=@()
$phase=41
try {
    foreach ($fileName in $pins.Keys) {
        $location=if ($fileName -eq 'switchboard-reader-config.ps1') { $PSScriptRoot } else { $target }
        $file=Join-Path $location $fileName
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $pins[$fileName]) {throw 'Dependency mismatch'}
        if ($fileName -like '*.ps1') { . $file }
    }
    $ids=@(Get-TrialSids)
    $proofExe="$TrialRoot\reader-diagnostic-v2.exe"
    Assert-TrialFiles $ids
    if ($Operation -in 'Pipe','RestorePipe') {
        $proofExe="$TrialRoot\SwitchboardDesktop.exe"
        if ($Operation -eq 'RestorePipe') {
            Restore-Probe 0
        } else {
            $phase=45
            Assert-ReaderSetup $ids
            Assert-OwnerStopClear
            $phase=46
            Install-PipeProof
            $phase=47
            Invoke-OneProof 0
        }
        $phase=55
        Assert-ReaderSetup $ids
        exit 0
    }
    if ($Operation -eq 'Restore') {
        foreach ($number in 0..($ids.Count - 1)) { Restore-Probe $number }
        Assert-ReaderSetup $ids
        exit 0
    }
    $phase=42
    Assert-ReaderSetup $ids
    Assert-OwnerStopClear
    foreach ($number in 0..($ids.Count - 1)) {
        $record="$TrialRoot\reader-$number.bin"
        Assert-TrialPath $record
        if (!(Test-TrialAcl (Get-Acl -LiteralPath $record) $ids[$number])) {throw 'Record ACL'}
    }
    $phase=43
    Install-VerifiedFile "$TrialRoot\cli-v3\op.exe" "$TrialRoot\op.exe" '09626037AF4AAA71703185447E111DC69761AA863E52EAAFC3E0B6238F9FD1F0'
    Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\reader-diagnostic-v2.exe' $proofExe '43FE0E3FD9E1B7D85DE9476A27D249B3D52A29EE70876B5D5F694711D44CC194'
    $phase=44
    foreach ($number in 0..($ids.Count - 1)) {
        $config="$TrialRoot\op-$number"
        $acl=New-ReaderConfigAcl $ids[$number]
        if (!(Test-Path -LiteralPath $config)) { $null=[IO.Directory]::CreateDirectory($config,$acl) }
        Assert-TrialPath $config
        if ((Get-Acl -LiteralPath $config).GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI(', 'D:P(') -cne
            $acl.GetSecurityDescriptorSddlForm('Owner,Access')) {throw 'Config ACL'}
    }
    foreach ($number in 0..($ids.Count - 1)) {
        $phase=50+$number
        Invoke-OneProof $number
    }
    $phase=55
    Assert-ReaderSetup $ids
    exit 0
} catch {
    if ($_.Exception.Message -eq 'Rollback not verified') {exit 58}
    if ($_.Exception.Message -match '^Proof status (6[0-9]|7[0-9]|8[0-8])$') {
        if ($Operation -eq 'Pipe') {exit ([int]$Matches[1])}
        exit (100*($number+1)+[int]$Matches[1])
    }
    exit $phase
} finally {
    foreach ($holder in $held) { $holder.Dispose() }
}
