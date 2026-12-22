# Export verifier hashes only. Reuses the installed reader identities and restores disabled actions.
[CmdletBinding()]
param([ValidateSet('Preview','Digest','RestoreDigest')][string]$CheckAction='Preview')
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
    'switchboard-reader-proof.ps1'='1A5677CEDD2C0CB9169F7C67C2DE6BCDB1FAC90CA8F87562D476C1C1B7968BCB'
    'switchboard-isolation.ps1'='01E4D6EA4151356E36D55F19BF2354A8B6923A0C064A6016E0323602F8F2AEC2'
    'switchboard-store.ps1'='3278FABF317C90D6D1786B64124A34140713730800293F60BCF78B2975243A05'
    'switchboard-owner.ps1'='25EAB82C33F13ABBD8AF89D8B442D0B599FC2960057850B6B7CDC283BD077B0E'
    'switchboard-reader-config.ps1'='DBDBBD399061D88680855978CF7EB93B6D27937BDCB6579AEFF4741F6E06532A'
    'hardstops.mjs'='AEB8B75F4FE1390D433DCB44CE6FE583F13977899EE29EC5C8A7A70DC7D73C1C'
    'protect-ward-flow.mjs'='E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
$held=@()
$phase=41
try {
    foreach ($fileName in $pins.Keys) {
        $location=if ($fileName -in 'switchboard-reader-config.ps1','switchboard-reader-proof.ps1') { $PSScriptRoot } else { $target }
        $file=Join-Path $location $fileName
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $pins[$fileName]) {throw 'Dependency mismatch'}
        if ($fileName -like '*.ps1') { . $file }
    }
    $ids=@(Get-TrialSids)
    $proofExe="$TrialRoot\reader-digest-v1.exe"
    Assert-TrialFiles $ids
    if ($CheckAction -eq 'RestoreDigest') {
        foreach ($number in 0..2) { Restore-Probe $number }
    } else {
        $phase=45
        Assert-ReaderSetup $ids
        Assert-OwnerStopClear
        $phase=46
        Install-VerifiedFile 'C:\Users\joshs\Documents\Codex\2026-12-21\build-job-the-switchboard-direct-agent\work\digest.exe' $proofExe 'BAB1F5E87C3EEE89311B9D7925E5E2FACDBAA9A2D71E5649587985E6F4B9ACC7'
        $phase=49
        Save-Checks
    }
    $phase=55
    Assert-ReaderSetup $ids
    exit 0
} catch {
    if ($_.Exception.Message -eq 'Rollback not verified') {exit 58}
    if ($_.Exception.Message -match '^Proof status (6[0-9]|7[0-9]|8[0-8])$') {exit ([int]$Matches[1])}
    exit $phase
} finally {
    foreach ($holder in $held) { $holder.Dispose() }
}
