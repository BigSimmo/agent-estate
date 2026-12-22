# Export verifier hashes only. Reuses the installed reader identities and restores disabled actions.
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
    $checks=[ordered]@{}
    $roles='pc','hermes-local','openclaw-cloud'
    foreach ($number in 0..2) {
        Assert-OwnerStopClear
        $checks[$roles[$number]]=Get-RoleDigest $number
    }
    if (@($checks.Values | Sort-Object -Unique).Count -ne 3) {throw 'Repeated verifier'}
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
    $taskNames='Estate_Switchboard_Reader_OpenClaw','Estate_Switchboard_Reader_Hermes','Estate_Switchboard_Reader_Host'
    foreach ($step in '/change','/end') {
        foreach ($taskName in $taskNames) {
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
    'switchboard-permit-install.ps1'='0B701F635043445023685CAF468F375FA055A7029774F1D69027DE497BB2695F'
    'switchboard-release.ps1'='FB93CDBC0D282BDB6CC361CFB4FE763B4FED9086F908FE32990C8D2EDAB7A286'
    'switchboard-session-task.ps1'='E4A96716854D3DDA07E0B39217428786974BCB2E28772FE90D61D814D17DE43D'
    'switchboard-reader-proof.ps1'='1A5677CEDD2C0CB9169F7C67C2DE6BCDB1FAC90CA8F87562D476C1C1B7968BCB'
    'switchboard-isolation.ps1'='01E4D6EA4151356E36D55F19BF2354A8B6923A0C064A6016E0323602F8F2AEC2'
    'switchboard-store.ps1'='3278FABF317C90D6D1786B64124A34140713730800293F60BCF78B2975243A05'
    'switchboard-owner.ps1'='25EAB82C33F13ABBD8AF89D8B442D0B599FC2960057850B6B7CDC283BD077B0E'
    'switchboard-reader-config.ps1'='DBDBBD399061D88680855978CF7EB93B6D27937BDCB6579AEFF4741F6E06532A'
    'hardstops.mjs'='AEB8B75F4FE1390D433DCB44CE6FE583F13977899EE29EC5C8A7A70DC7D73C1C'
    'protect-ward-flow.mjs'='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
$trialPin='B5B45073047283F0CB012D444F7DD9C5BD7BC6E9B490DCB05549B73C47A95F1C'
$pairPins=@{}
if ($CheckAction -in 'Pair','RestorePair','TrialStart','TrialStop') {
    $pairPins=@{
        'switchboard-pair-check.ps1'='3DFDD8A9D53357C6391FCD604F2288465B66B04A5C3D21A9C94FA5DAFB9CB1F4'
        'switchboard-desktop-trial.ps1'='3A8CA5B445C0DA2EA46201028FE7F6BCEFA166F55841144F0FA5F2CB95AEA6EA'
        'switchboard-trial-tasks.ps1'='A450082C036450C952BFCC19975593D8EAD7C7223E20530D443CD322CA632AD2'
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
        foreach ($number in 1..2) { Restore-Probe $number }
    } elseif ($CheckAction -eq 'RestorePreflight') {
        $proofExe="$TrialRoot\sender-preflight.exe"
        foreach ($number in 1..2) { Restore-Probe $number }
    } elseif ($CheckAction -eq 'RestoreSession') {
        Restore-SessionCheck $ids
    } elseif ($CheckAction -eq 'RestoreDigest') {
        foreach ($number in 0..2) { Restore-Probe $number }
    } else {
        $phase=45
        Assert-ReaderSetup $ids
        Assert-OwnerStopClear
        if ($CheckAction -notin 'Preflight','Permit','Pair','TrialStart') {
            $phase=46
            Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\v3-digest.exe' $proofExe '4013EEB1B8DF821783823D79C0FE2EC63834A977C9EE91F6AAE84C3488EE5752'
            $phase=49
            Save-Checks
        }
        if ($CheckAction -in 'Stage','Preflight','Permit','Pair','TrialStart') {
            $phase=50
            Assert-OwnerStopClear
            $release=@{
    'SwitchboardSession.exe'=@{Source='D:\Worktrees\switchboard-host\build\switchboard-host-fixes\SwitchboardSession.exe';Hash='C09E1A11EABE3773CB018F48BD7652A3BCC8818457A66741D53CD921CE5138B0'}
    'SwitchboardSend.exe'=@{Source='D:\Worktrees\switchboard-host\build\switchboard-host-fixes\SwitchboardSend.exe';Hash='12DD929CF689059E514BBFF4876D712C9AB7CA3DD89B494F4899AA0CC85F4FC7'}
    'release1\guards\sender-paths.txt'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\sender-paths.txt';Hash='52499605337213D7AC870A9845B9A74FEEA6602B5F64953ED90CC1B7AB5C729D'}
    'release1\pc\worker\vendor\patient-filter.mjs'=@{Source='D:\Worktrees\switchboard-host\pc\worker\vendor\patient-filter.mjs';Hash='02BEE0F6D8C095EAC7FBA3C9366E92106F544AEE0F1099A778EE46BB4AB60412'}
    'release1\guards\hardstops.mjs'=@{Source='C:\Users\joshs\ai-rules\hardstops.mjs';Hash='AEB8B75F4FE1390D433DCB44CE6FE583F13977899EE29EC5C8A7A70DC7D73C1C'}
    'release1\guards\protect-ward-flow.mjs'=@{Source='C:\Users\joshs\ai-rules\protect-ward-flow.mjs';Hash='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'}
    'release1\guards\save-before-delete.mjs'=@{Source='C:\Users\joshs\ai-rules\save-before-delete.mjs';Hash='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'}
    'release1\vm\switchboard\pc-session.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-session.mjs';Hash='06BA1F6A1A3B12BC9C077531A12A174FE482DBD0AF3AC777D8D31EDD2FA8ABD2'}
    'release1\vm\switchboard\pc-line.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-line.mjs';Hash='E013247BAFE82B3AEBA581B0D082F75472EB9AC4000E036CC26B5CF041B2F033'}
    'release1\vm\switchboard\pc-pipe.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-pipe.mjs';Hash='907C0468DB4CEF33B60D93077FA9561548E79BE98ED998072B94CF8F0D0F1A24'}
    'release1\vm\switchboard\host.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\host.mjs';Hash='D62CAD06F5770E103259EE34B9D783B6D9C2DAC1492A4E24EF32E4C258837E24'}
    'release1\vm\switchboard\openclaw-answer.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\openclaw-answer.mjs';Hash='CDE6DC471A07F33BEF566F9E1F1CF052C374D5E9CBE34DB15FEF4AEA34D7C98D'}
    'release1\vm\switchboard\hermes-answer.py'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\hermes-answer.py';Hash='2566AFCB4D5E73E5D5D46D49921A3AC439098A32F509D8F8283ACF944DAADD2C'}
    'release1\vm\switchboard\pc-send.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-send.mjs';Hash='4770D9B3572C40661C6CACC6D9DFD93B9A4E96BA84292F111C92D64C981D8DFE'}
    'release1\vm\switchboard\trial-sender.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\trial-sender.mjs';Hash='C6D8F8694F523638A21CCF4D2D57D527C8D0B5AE9BB343D494E853D0855A45B0'}
    'release1\vm\switchboard\trial.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\trial.mjs';Hash=$trialPin}
            }
            Install-SessionRelease $ids ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $release
            $phase=51
            Assert-OwnerStopClear
            if ($CheckAction -in 'Permit','Pair','TrialStart') {
                $phase=54
                $desktopSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                $manifest=@{
                    'SwitchboardGuard.exe'=@{Source='D:\Worktrees\switchboard-host\build\switchboard-host-fixes\SwitchboardGuard.exe';Hash='FCA08242B049932A73269A73F4699EB44DE8B08B918EB6817C8EF8D90FEF292E'}
                    'SwitchboardSendV2.exe'=@{Source='D:\Worktrees\switchboard-host\build\switchboard-host-fixes\SwitchboardSendV2.exe';Hash='1F4890C9164B0236C42BC348FBB0C83451B84F8E91D4DC60BE137784F6195498'}
                    'pc-send-checked.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-send-checked.mjs';Hash='A95CA815DB6D35FAD90FACF1B86B4BC221FF1C05AA0F6D27C2B005115B939546'}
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
                foreach ($number in 1..2) {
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
