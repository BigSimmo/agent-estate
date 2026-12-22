# Export verifier hashes only. Reuses the installed reader identities and restores disabled actions.
[CmdletBinding()]
param([ValidateSet('Preview','Digest','RestoreDigest','Stage','RestoreSession','Preflight','RestorePreflight','Permit','RestorePermit','Pair','RestorePair')][string]$CheckAction='Preview',
      [long]$PairStartMs=0)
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
if (![Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) {exit 40}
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
$pairPins=@{}
if ($CheckAction -in 'Pair','RestorePair') {
    $pairPins=@{
        'switchboard-pair-check.ps1'='DDB1AECE42E1F1DCFF8382A7181BC08C6FCC20858760200CDAB07DBE6CC77405'
        'switchboard-desktop-trial.ps1'='08995E5E9199785506C559367B94B5CC2281589CBCA67CAEB25E748FAA6BEA16'
        'switchboard-trial-tasks.ps1'='ACCECC4FA5BC01A719AF506D12CF4757E2D1850F958114BF7D9EE8353459BFA7'
    }
    $pins += $pairPins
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
    $ids=@(Get-TrialSids)
    $proofExe="$TrialRoot\reader-digest-v3.exe"
    Assert-TrialFiles $ids
    if ($CheckAction -eq 'RestorePair') {
        $phase=59
        Restore-TrialPairCheck $ids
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
        if ($CheckAction -notin 'Preflight','Permit','Pair') {
            $phase=46
            Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\v3-digest.exe' $proofExe '4013EEB1B8DF821783823D79C0FE2EC63834A977C9EE91F6AAE84C3488EE5752'
            $phase=49
            Save-Checks
        }
        if ($CheckAction -in 'Stage','Preflight','Permit','Pair') {
            $phase=50
            Assert-OwnerStopClear
            $release=@{
    'SwitchboardSession.exe'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\v3-runtime.exe';Hash='E9F9F54721268825D2D87CC6B069ED1AD758E66EB0EA38B0BFDA449A85C5A8AD'}
    'SwitchboardSend.exe'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\v3-send.exe';Hash='A91804BBF1C0F059D785C94ADA7A546353BA38A82ADC0DCB7F6EDA3970E05899'}
    'release1\guards\sender-paths.txt'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\sender-paths.txt';Hash='52499605337213D7AC870A9845B9A74FEEA6602B5F64953ED90CC1B7AB5C729D'}
    'release1\pc\worker\vendor\patient-filter.mjs'=@{Source='D:\Worktrees\switchboard-host\pc\worker\vendor\patient-filter.mjs';Hash='02BEE0F6D8C095EAC7FBA3C9366E92106F544AEE0F1099A778EE46BB4AB60412'}
    'release1\guards\hardstops.mjs'=@{Source='C:\Users\joshs\ai-rules\hardstops.mjs';Hash='AEB8B75F4FE1390D433DCB44CE6FE583F13977899EE29EC5C8A7A70DC7D73C1C'}
    'release1\guards\protect-ward-flow.mjs'=@{Source='C:\Users\joshs\ai-rules\protect-ward-flow.mjs';Hash='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'}
    'release1\guards\save-before-delete.mjs'=@{Source='C:\Users\joshs\ai-rules\save-before-delete.mjs';Hash='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'}
    'release1\vm\switchboard\pc-session.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-session.mjs';Hash='D147F487B8491CEE6478B38164FBF7B2EB02312A5D8259EE503DD5AAAB14FFAE'}
    'release1\vm\switchboard\pc-line.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-line.mjs';Hash='A2C1828E01B5324DCF2DFFF068C8F9B573E2760789322954595B63A8290AD67D'}
    'release1\vm\switchboard\pc-pipe.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-pipe.mjs';Hash='BC2062EAA2BD2BB93FDA6E447306CC627C7A545ED015A3E76403985E93B39BA6'}
    'release1\vm\switchboard\host.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\host.mjs';Hash='3265FFCF522D4DAFDF678ECDA0121DC6303A44B446BAD77C8CCA471460F8E823'}
    'release1\vm\switchboard\openclaw-answer.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\openclaw-answer.mjs';Hash='C709AFA7E65F1D774408B6548D87F69DFD0751B256E846DC1464689401B4EC20'}
    'release1\vm\switchboard\hermes-answer.py'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\hermes-answer.py';Hash='2566AFCB4D5E73E5D5D46D49921A3AC439098A32F509D8F8283ACF944DAADD2C'}
    'release1\vm\switchboard\pc-send.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-send.mjs';Hash='6405AF6AA32B1FAA10B42DD0C457A52D092DF40980AD4DBBA89C9370DA2FCAF0'}
    'release1\vm\switchboard\trial-sender.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\trial-sender.mjs';Hash='18D5008B610B875900A91C3F85A4CE491C0012830515AC16D952EAF65649FE64'}
    'release1\vm\switchboard\trial.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\trial.mjs';Hash='C29E1AE764DE0D9D2A49FF160BC840E2FAA3D5D60366048BEC0B81F1E8ED6F51'}
            }
            Install-SessionRelease $ids ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $release
            $phase=51
            Assert-OwnerStopClear
            if ($CheckAction -in 'Permit','Pair') {
                $phase=54
                $desktopSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                $manifest=@{
                    'SwitchboardGuard.exe'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\permit.exe';Hash='641AAA6DBF0BDEC9D1BF0EB6F43E72142347A5AD1F2BDCA202747B6CCDF34812'}
                    'SwitchboardSendV2.exe'=@{Source='C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\sendv2.exe';Hash='97EC63A6EAADFCE8DC083DFD921C12EA603BDE7393819567F2BD0BE0187957DE'}
                    'pc-send-checked.mjs'=@{Source='D:\Worktrees\switchboard-host\vm\switchboard\pc-send-checked.mjs';Hash='D1040796B4ACBE35E6BA37D8B985BB278D582F184C3B9C0C6C91467CA55875B7'}
                }
                Install-PermitRelease $ids $desktopSid $manifest
                Assert-OwnerStopClear
                $phase=56
                if ($CheckAction -eq 'Pair') {
                    if ($PairStartMs -le 0) { throw 'Expected a coordinated preflight epoch' }
                    $phase=57
                    Prepare-TrialSlots $ids
                    Invoke-TrialPairCheck $ids $PairStartMs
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
    if ($_.Exception.Message -in 'Rollback not verified','Session rollback not verified','Pair preflight rollback not verified') {exit 58}
    if ($_.Exception.Message -match '^Proof status (6[0-9]|7[0-9]|8[0-8])$') {
        if ($CheckAction -eq 'Preflight') {exit (100*$number+[int]$Matches[1])}
        if ($CheckAction -eq 'Permit') {exit (100*$script:permitNumber+[int]$Matches[1])}
        exit ([int]$Matches[1])
    }
    exit $phase
} finally {
    foreach ($holder in $held) { $holder.Dispose() }
}
