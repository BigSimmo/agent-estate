# Export verifier hashes only. Reuses the installed reader identities and restores disabled actions.
# LEGACY TRIAL-ONLY (owner-v3 / install-elevated-v2.ps1 / install-start-v2.ps1).
# Not used or pinned by the everyday host (pc/scripts/switchboard-service.ps1).
# Kept in place until the v2 trial installers and release-files.test.mjs manifest/pin checks are retired together.
[CmdletBinding()]
param([ValidateSet('Preview','Digest','RestoreDigest','Stage','RestoreSession','Preflight','RestorePreflight','Permit','RestorePermit','Pair','RestorePair','TrialStart','TrialStop')][string]$CheckAction='Preview',
      [long]$PairStartMs=0,[long]$TrialStartMs=0,[switch]$Apply)
$ErrorActionPreference='Stop'
function Get-CheckAcl([string]$Sid) {
    $acl=New-TrialAcl $Sid
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($Sid),'Write','Allow'))
    return $acl
}
function Assert-CheckAcl($file,$acl) {
    Assert-TrialPath $file
    if ((Get-Acl -LiteralPath $file).GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI(', 'D:P(') -cne
        $acl.GetSecurityDescriptorSddlForm('Owner,Access')) {throw 'Unexpected check ACL'}
}
function Get-RoleDigest([int]$Number) {
    $file="$TrialRoot\check-$Number.sha256"
    $acl=Get-CheckAcl $ids[$Number]
    if (!(Test-Path -LiteralPath $file)) {
        New-ReaderFile $file $acl ([byte[]]::new(0))
    }
    Assert-CheckAcl $file $acl
    if ((Get-Item -LiteralPath $file).Length -eq 0) { Invoke-OneProof $Number }
    Assert-CheckAcl $file $acl
    $lock=[IO.File]::Open($file,'Open','Read','Read')
    try {
        if ($lock.Length -ne 64) {throw 'Check incomplete'}
        $value=[Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($file))
        if ($value -cnotmatch '\A[0-9a-f]{64}\z') {throw 'Invalid check value'}
        return $value
    } finally { $lock.Dispose() }
}
function Save-Checks {
    $desktop=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($desktop -notmatch '^S-1-5-21-(\d+-){3}\d+$') { throw 'Expected PC owner' }
    if ($ids.Count -notin 3, 10) { throw 'Expected 3 or 10 reader identities' }
    $checks=[ordered]@{}
    $roles=if ($AllTrialRoles) { @($AllTrialRoles[0..($ids.Count - 1)]) } else { @('pc','hermes-local','openclaw-cloud') }
    foreach ($number in 0..($ids.Count - 1)) {
        Assert-OwnerStopClear
        $checks[$roles[$number]]=Get-RoleDigest $number
    }
    if (@($checks.Values | Sort-Object -Unique).Count -ne $ids.Count) {throw 'Repeated verifier'}
    $out="$TrialRoot\trial-verifiers.json"
    $acl=New-TrialAcl $desktop
    $json=ConvertTo-Json -InputObject $checks -Compress
    Assert-ReaderSetup $ids
    Assert-OwnerStopClear
    if (!(Test-Path -LiteralPath $out)) {
        New-ReaderFile $out $acl ([Text.Encoding]::ASCII.GetBytes($json))
    }
    Assert-CheckAcl $out $acl
    if ([IO.File]::ReadAllText($out) -cne $json) {throw 'Mismatched verifier manifest'}
}
if ($MyInvocation.InvocationName -eq '.') {return}
if ($CheckAction -eq 'Preview') { 'Preview only. No task or network operations.';return }
$admin=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
# A stop or restore disables the tasks before a bad argument or pin can fail. This uses no pinned file.
# It also ends running instances, because a disabled task no longer reports that it is running.
if ($admin -and ($CheckAction -eq 'RestorePair' -or ($CheckAction -eq 'TrialStop' -and $Apply))) {
    $taskTool='C:\Windows\System32\schtasks.exe'
    $coreTaskNames='Estate_Switchboard_Reader_OpenClaw','Estate_Switchboard_Reader_Hermes','Estate_Switchboard_Reader_Host'
    $optionalTaskNames='Estate_Switchboard_Reader_Antigravity','Estate_Switchboard_Reader_ClaudeCli','Estate_Switchboard_Reader_Codex','Estate_Switchboard_Reader_Dot','Estate_Switchboard_Reader_GrokBot','Estate_Switchboard_Reader_HermesCloud','Estate_Switchboard_Reader_OpenClawLocal'
    $disableNames=@($coreTaskNames)
    foreach ($optName in $optionalTaskNames) {
        try {
            & $taskTool /query /tn $optName | Out-Null
            if ($LASTEXITCODE -eq 0) { $disableNames+=$optName }
        } catch { }
    }
    foreach ($step in '/change','/end') {
        foreach ($taskName in $disableNames) {
            $options=if ($step -eq '/change') { @('/change','/tn',$taskName,'/disable') } else { @('/end','/tn',$taskName) }
            $code=-1
            try { & $taskTool $options | Out-Null; $code=$LASTEXITCODE } catch { }
            if ($code) { Write-Warning "Early schtasks $step failed for $taskName (exit $code)." }
        }
    }
}
if ($CheckAction -in 'TrialStart','TrialStop') {
    if ($TrialStartMs -le 0 -or $TrialStartMs % 1000) { throw 'Supply -TrialStartMs as whole UTC seconds in milliseconds' }
    if (!$Apply) {
        $opens=[DateTimeOffset]::FromUnixTimeMilliseconds($TrialStartMs)
        if ($CheckAction -eq 'TrialStart') {
            "Preview only. Trial from $($opens.ToString('u')) for 48 hours, 50 slots. Add -Apply to continue."
            'In an administrator window: verify pins and disabled tasks, prepare slots, stop mains standby, register and enable three tasks.'
            'In a normal window, same command: wait until 45 seconds before the start, then run the desktop. Keep that window open.'
        } else {
            'Preview only. Add -Apply to disable the three tasks, stop the trial processes, restore standby and count the slots.'
        }
        return
    }
}
if (!$admin -and $CheckAction -ne 'TrialStart') {exit 40}
$target='C:\Program Files\SwitchboardTrial\owner-v3'
$pins=@{
    'switchboard-permit-install.ps1'='6768B5FBF2E1B3C1F1D0F5495EB3B18812035CD82A802525831223FF9373E041'
    'switchboard-release.ps1'='7B0F495BECC7E41F4E57505A4038BFAFB31DB8ED069AF333BD98852A235C7A37'
    'switchboard-session-task.ps1'='A3390C9D1FB0F252230D9A0B58A25A102648F7BC4C22D2A6DDDB66C523EAB270'
    'switchboard-reader-proof.ps1'='C09EA63B05B9A15046238DFDC646BC648F83AE9137469BCEBB58F9E4F74CE710'
    'switchboard-isolation.ps1'='4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-store.ps1'='2C4930E6399FC9B17C1D287AE385D49B25E7A7C563B9D4B0B13AE7961F04B84A'
    'switchboard-owner.ps1'='548B06129709A10F60AEC81ED5446E8D33574D47E25114C89477A4427A9B6FF1'
    'switchboard-reader-config.ps1'='DBDBBD399061D88680855978CF7EB93B6D27937BDCB6579AEFF4741F6E06532A'
    # Note (B1): live C:\Users\joshs\ai-rules\hardstops.mjs drifted in commit 7a061f33 (C789FC63...).
    # Pinned to ai-rules 7a061f33, approved by the owner on 23 Dec 2026 (scratch-notes carve-out from PR 820).
    'hardstops.mjs'='C789FC63E58C67A9E7FE04726A16A040474D15673863B2FF9DB4F2701B300C7B'
    'protect-ward-flow.mjs'='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
$trialPin='7723246461D21A9730D0391FA61A23A841CB68EBD83A362D01DE375CD14EFF4A'
$pairPins=@{}
if ($CheckAction -in 'Pair','RestorePair','TrialStart','TrialStop') {
    $pairPins=@{
        'switchboard-pair-check.ps1'='1ED16208A9B35A5AED65FB383F5CF00A3933BCAF3AB504308F0CDE155F372F8E'
        'switchboard-desktop-trial.ps1'='D0FEEEF3C88B25AE8D049A03C76E7CBF93EFBC0847BF02678C631D0478F086FC'
        'switchboard-trial-tasks.ps1'='D1DAD0EDA9981A85F804459D4C12D3704260D44EDB268E28EBD22EC122AFE898'
    }
    $pins += $pairPins
}
if (!$admin) {
    # The desktop refuses an elevated user, so its half of TrialStart runs in a normal window.
    $held=@()
    try {
        foreach ($fileName in 'switchboard-isolation.ps1','switchboard-release.ps1','switchboard-desktop-trial.ps1') {
            $file=Join-Path $PSScriptRoot $fileName
            $held+=[IO.File]::Open($file,'Open','Read','Read')
            if ((Get-FileHash -LiteralPath $file).Hash -cne $pins[$fileName]) {throw 'Dependency mismatch'}
            . $file
        }
    } finally { foreach ($holder in $held) { $holder.Dispose() } }
    # The desktop waits only 100 seconds for the relay, which starts at the trial start.
    $launch=[DateTimeOffset]::FromUnixTimeMilliseconds($TrialStartMs).AddSeconds(-45)
    if ([DateTimeOffset]::UtcNow -gt $launch) { throw 'Too late to start the desktop. Run TrialStop and choose a new start.' }
    while ([DateTimeOffset]::UtcNow -lt $launch) { Start-Sleep -Milliseconds 500 }
    "Desktop exit code: $(Invoke-TrialDesktop)"
    return
}
$held=@()
$phase=41
try {
    foreach ($fileName in $pins.Keys) {
        $location=if ($fileName -in 'switchboard-reader-config.ps1','switchboard-reader-proof.ps1','switchboard-release.ps1','switchboard-session-task.ps1','switchboard-permit-install.ps1') { $PSScriptRoot } else { $target }
        if ($pairPins.ContainsKey($fileName)) { $location=$PSScriptRoot }
        $file=Join-Path $location $fileName
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $pins[$fileName]) {throw 'Dependency mismatch'}
        if ($fileName -like '*.ps1') { . $file }
    }
    # Confirm the early disable with the verified helper before any other check can fail.
    if ($CheckAction -in 'RestorePair','TrialStop') { try { Disable-TrialNamedTasks } catch { Write-Warning 'A trial task may still be enabled.' } }
    $ids=@(Get-TrialSids)
    $proofExe="$TrialRoot\reader-digest-v3.exe"
    Assert-TrialFiles $ids
    if ($CheckAction -eq 'RestorePair') {
        $phase=59
        Restore-TrialPairCheck $ids $PairStartMs
        Save-TrialPairFailure $ids $PairStartMs
    } elseif ($CheckAction -eq 'TrialStop') {
        $phase=48
        $problems=@()
        try { Restore-TrialTasks $ids $TrialStartMs } catch { $problems+='tasks not restored' }
        try { Stop-TrialDesktop $ids } catch { $problems+='desktop stop: '+$_.Exception.Message }
        try { Restore-TrialStandby } catch { $problems+='standby setting not restored' }
        if ($problems.Count) { Write-Warning ($problems -join '; ') }
        $trial="$TrialRoot\release1\vm\switchboard\trial.mjs"
        [Environment]::SetEnvironmentVariable('NODE_OPTIONS',$null)
        # B3 + CS-4: Hold read-share handle on $ProbeNode while verifying reparse point and digest before execution.
        Assert-TrialPath $ProbeNode
        $held+=[IO.File]::Open($ProbeNode,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $ProbeNode).Hash -cne '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237') { throw 'Unexpected Node runtime' }
        # Hold the file open so that the verified bytes are the bytes that run.
        $held+=[IO.File]::Open($trial,'Open','Read','Read')
        Assert-SessionReleaseObject $trial (New-SessionReleaseAcl ($ids + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) $trialPin
        & $ProbeNode $trial --reconcile $TrialRoot --start-ms $TrialStartMs
        $reconciled=$LASTEXITCODE
        "Reconcile exit code: $reconciled"
        if ($problems.Count) { throw 'Trial stop incomplete' }
        if ($reconciled) { exit $reconciled }
    } elseif ($CheckAction -eq 'RestorePermit') {
        $proofExe="$TrialRoot\SwitchboardGuard.exe"
        foreach ($number in 1..($ids.Count - 1)) { Restore-Probe $number }
    } elseif ($CheckAction -eq 'RestorePreflight') {
        $proofExe="$TrialRoot\sender-preflight.exe"
        foreach ($number in 1..($ids.Count - 1)) { Restore-Probe $number }
    } elseif ($CheckAction -eq 'RestoreSession') {
        Restore-SessionCheck $ids
    } elseif ($CheckAction -eq 'RestoreDigest') {
        foreach ($number in 0..($ids.Count - 1)) { Restore-Probe $number }
    } else {
        $phase=45
        Assert-ReaderSetup $ids
        Assert-OwnerStopClear
        if ($CheckAction -notin 'Preflight','Permit','Pair','TrialStart') {
            $phase=46
            # Note (CS-5): legacy helper binaries v3-digest.exe, sender-preflight.exe, and reader-diagnostic-v2.exe
            # intentionally remain on their reviewed 3-role pins until a 10-role provisioning cutover.
            Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\v3-digest.exe' $proofExe '4013EEB1B8DF821783823D79C0FE2EC63834A977C9EE91F6AAE84C3488EE5752'
            $phase=49
            Save-Checks
        }
        if ($CheckAction -in 'Stage','Preflight','Permit','Pair','TrialStart') {
            $phase=50
            Assert-OwnerStopClear
            $release=@{
    'SwitchboardSession.exe'=@{Source='D:\Worktrees\switchboard-host-7d630568\build\switchboard-host-fixes\SwitchboardSession.exe';Hash='0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C'}
    'SwitchboardSend.exe'=@{Source='D:\Worktrees\switchboard-host-7d630568\build\switchboard-host-fixes\SwitchboardSend.exe';Hash='AADC85DDC2F37B5BC0A7E533E4B65D00E10A5C741E79E144364B566A5FF01E07'}
    'release1\guards\sender-paths.txt'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\sender-paths.txt';Hash='52499605337213D7AC870A9845B9A74FEEA6602B5F64953ED90CC1B7AB5C729D'}
    'release1\pc\worker\vendor\light-filter.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\pc\worker\vendor\light-filter.mjs';Hash='3685BA8C027D511C760CDD6D5A500C4997D76390B638E3ADAE83F8B03DA219AF'}
    'release1\pc\worker\vendor\light-finder.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\pc\worker\vendor\light-finder.mjs';Hash='C0A73D48E230D6B6009DF472FA9828327322CFC25B1383BCA28BCFDFD3DB6FBE'}
    'release1\pc\worker\vendor\patient-filter.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\pc\worker\vendor\patient-filter.mjs';Hash='7CA833C313E552EEFCBDF718FCC312E097789E2C6DB96F2272A305FC1623AB04'}
    'release1\pc\worker\vendor\sensitive-patterns.json'=@{Source='D:\Worktrees\switchboard-host-7d630568\pc\worker\vendor\sensitive-patterns.json';Hash='239560081FA3505E54B12ED05B603EE0D8E4618177E355D00F5FCD8538ECB6AA'}
    'release1\guards\hardstops.mjs'=@{Source='C:\Users\joshs\ai-rules\hardstops.mjs';Hash='C789FC63E58C67A9E7FE04726A16A040474D15673863B2FF9DB4F2701B300C7B'}
    'release1\guards\protect-ward-flow.mjs'=@{Source='C:\Users\joshs\ai-rules\protect-ward-flow.mjs';Hash='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'}
    'release1\guards\save-before-delete.mjs'=@{Source='C:\Users\joshs\ai-rules\save-before-delete.mjs';Hash='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'}
    'release1\vm\switchboard\pc-session.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\pc-session.mjs';Hash='06BA1F6A1A3B12BC9C077531A12A174FE482DBD0AF3AC777D8D31EDD2FA8ABD2'}
    'release1\vm\switchboard\agents.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\agents.mjs';Hash='FA6C058CA6E0B9C8E83787F92BADEAA213DB04C9B75566BD42995CD4C9F6F00B'}
    'release1\vm\switchboard\pc-line.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\pc-line.mjs';Hash='72F0AB1E6DCFC02A3910AA0348BF68AEDBC231EF599CFE9D8994B1776B0E8A6D'}
    'release1\vm\switchboard\pc-pipe.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\pc-pipe.mjs';Hash='907C0468DB4CEF33B60D93077FA9561548E79BE98ED998072B94CF8F0D0F1A24'}
    'release1\vm\switchboard\host.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\host.mjs';Hash='7861778A25055A70B87EF5C7B42FF040EE4E00CCEA47E1ECD92D4B5A6666AC55'}
    'release1\vm\switchboard\openclaw-answer.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\openclaw-answer.mjs';Hash='CDE6DC471A07F33BEF566F9E1F1CF052C374D5E9CBE34DB15FEF4AEA34D7C98D'}
    'release1\vm\switchboard\hermes-answer.py'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\hermes-answer.py';Hash='2566AFCB4D5E73E5D5D46D49921A3AC439098A32F509D8F8283ACF944DAADD2C'}
    'release1\vm\switchboard\hermes-cloud-ssh.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\hermes-cloud-ssh.mjs';Hash='C5EF0146E1EF8693D6F2DC6A5D0EC9504CB1CAEC3BEA284E1E519BE6A3E25C3F'}
    'release1\vm\switchboard\hermes-cloud-answer.py'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\hermes-cloud-answer.py';Hash='0739BF4CBD0FB9262CA9CECF79AACDCFB5A45CDBED916D6426F64253724E8241'}
    'release1\vm\switchboard\api-answer.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\api-answer.mjs';Hash='07099F7C8AD55418B1C9BE3E56478041FCA3FE2593B7D34A5064F3991044A742'}
    'release1\vm\switchboard\pc-send.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\pc-send.mjs';Hash='C8E9AB00535F3709289F37D930DC97F64C9B162364C3CA06ECB9E6CE265E3205'}
    'release1\vm\switchboard\trial-sender.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\trial-sender.mjs';Hash='2555934C25ED1F04556A5145227FE952AB561F9FD7E76D6C8CBB2AEB5E3DBE4B'}
    'release1\vm\switchboard\trial.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\trial.mjs';Hash=$trialPin}
            }
            Install-SessionRelease $ids ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $release
            $phase=51
            Assert-OwnerStopClear
            if ($CheckAction -in 'Permit','Pair','TrialStart') {
                $phase=54
                $desktopSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                $manifest=@{
                    'SwitchboardGuard.exe'=@{Source='D:\Worktrees\switchboard-host-7d630568\build\switchboard-host-fixes\SwitchboardGuard.exe';Hash='01E55DA06BC76832F01625059FBBC2682B38B608CEB9C6C828E67C82A1439FFB'}
                    'SwitchboardSendV2.exe'=@{Source='D:\Worktrees\switchboard-host-7d630568\build\switchboard-host-fixes\SwitchboardSendV2.exe';Hash='6A15833C72B26B078326D45BC9B297B82A0F9E51493BAE40406583F4D0560C47'}
                    'pc-send-checked.mjs'=@{Source='D:\Worktrees\switchboard-host-7d630568\vm\switchboard\pc-send-checked.mjs';Hash='33FF261983589140B941FD75A607B2A90788EAA61F0F07D826AEF178EF65FB15'}
                }
                Install-PermitRelease $ids $desktopSid $manifest
                Assert-OwnerStopClear
                $phase=56
                if ($CheckAction -eq 'Pair') {
                    if ($PairStartMs -le 0) { throw 'Expected a coordinated preflight epoch' }
                    $phase=57
                    Prepare-TrialSlots $ids
                    Invoke-TrialPairCheck $ids $PairStartMs
                } elseif ($CheckAction -eq 'TrialStart') {
                    $phase=47
                    Assert-TrialPairRelease $ids
                    if ($TrialStartMs -lt [DateTimeOffset]::UtcNow.AddMinutes(3).ToUnixTimeMilliseconds()) { throw 'Trial start is too soon' }
                    Prepare-TrialSlots $ids
                    $phase=43
                    try {
                        Suspend-TrialStandby (New-TrialPairEvidenceAcl)
                        $phase=47
                        Register-TrialTasks $ids $TrialStartMs
                    } catch {
                        # Register-TrialTasks has already restored the disabled diagnostics.
                        if ($_.Exception.Message -ne 'An earlier standby setting has not been restored') {
                            try { Restore-TrialStandby } catch { Write-Warning 'Standby setting not restored. Run TrialStop.' }
                        }
                        throw
                    }
                    'Tasks registered. Now run the same command in a normal window and keep it open.'
                    exit 0
                } else {
                    Test-PermitTasks $ids $desktopSid $manifest['SwitchboardGuard.exe'].Hash
                }
            } elseif ($CheckAction -eq 'Preflight') {
                $proofExe="$TrialRoot\sender-preflight.exe"
                Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\sender-preflight.exe' $proofExe '6D5CC1AB669821593D9A781C1E75B91EA6E598C38F02B6BB39B896DC2F0E8707'
                foreach ($number in 1..($ids.Count - 1)) {
                    $phase=51+$number
                    Invoke-OneProof $number
                }
            } else { Invoke-SessionCheck $ids }
        }
    }
    $phase=55
    Assert-ReaderSetup $ids
    exit 0
} catch {
    if ($_.Exception.Message -in 'Rollback not verified','Session rollback not verified','Pair preflight rollback not verified','Trial rollback not verified') {exit 58}
    if ($_.Exception.Message -match '^Proof status (6[0-9]|7[0-9]|8[0-8])$') {
        if ($CheckAction -eq 'Preflight') {exit (100*$number+[int]$Matches[1])}
        if ($CheckAction -eq 'Permit') {exit (100*$script:permitNumber+[int]$Matches[1])}
        exit ([int]$Matches[1])
    }
    exit $phase
} finally {
    foreach ($holder in $held) { $holder.Dispose() }
}
