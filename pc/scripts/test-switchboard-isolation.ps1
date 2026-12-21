# Local test only. No task registration, token access or elevation.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
function Assert-TrialTest($test, $message) { if (!$test) { throw $message } }
$ids = @(Get-TrialSids)
Assert-TrialTest ($ids.Count -eq 3 -and (@($ids | Sort-Object -Unique).Count -eq 3)) 'SID collision'
foreach ($id in $ids) {
    $acl = New-TrialAcl -Reader $id
    Assert-TrialTest $acl.AreAccessRulesProtected 'Unprotected DACL'
    $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    Assert-TrialTest ($rules.Count -eq 3) 'Unexpected grant'
    Assert-TrialTest ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544') 'Owner'
    foreach ($rule in $rules) {
        $who = $rule.IdentityReference.Value
        Assert-TrialTest ($who -in @('S-1-5-18','S-1-5-32-544',$id)) 'Unexpected reader'
        if ($who -eq $id) {
            Assert-TrialTest (($rule.FileSystemRights -band 0xD0156) -eq 0) 'Reader may alter marker'
        }
    }
}
Assert-TrialTest (Test-TrialIdentity $ids[0] @('S-1-5-11',$ids[0])) 'Assigned SID denied'
Assert-TrialTest (!(Test-TrialIdentity $ids[1] @($ids[0]))) 'Wrong SID accepted'
Assert-TrialTest (!(Test-TrialIdentity $ids[1] @($ids[0],$ids[1]))) 'Multiple task SIDs accepted'
Assert-TrialTest (!(Test-TrialIdentity $ids[0] @('S-1-5-19'))) 'Shared service identity accepted'
foreach ($i in 0..2) {
    $s = New-TrialAction $i $ids
    Assert-TrialTest ($s -match 'powershell.exe' -and $s -match "-Index $i " -and $s -notmatch 'EncodedCommand|Bypass|OP_SERVICE_ACCOUNT_TOKEN|op://') 'Unexpected launch action'
}
Write-Output 'PASS: 3 unique task SIDs, protected ACLs, read-only grants, identity checks and pinned actions. Synthetic only.'
