# Local test only. No task registration, token access or elevation.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
function Assert-TrialTest($test, $message) { if (!$test) { throw $message } }
$ids = @(Get-TrialSids)
foreach ($priority in 7,6) {
    $s = @{Priority=$priority;ExecutionTimeLimit='PT1M'}
    Set-ProbePriority $s
    Assert-TrialTest ($s.Priority -eq 6 -and $s.ExecutionTimeLimit -eq 'PT1M') 'Unexpected diagnostic settings'
}
$rejected = $false
try { Set-ProbePriority @{Priority=2} } catch { $rejected = $true }
Assert-TrialTest $rejected 'Unexpected elevated priority accepted'
Assert-TrialTest ((Get-FileHash -LiteralPath "$PSScriptRoot\switchboard-probe.cs").Hash -ceq 'E1BD648900E03DFC2076208FEBD006E15B2006C24B7B56BC3AFC2BB9EB8EA69B') 'Unpinned source'
$good = New-TrialAcl -Reader $ids[0]
$expected = $good.GetSecurityDescriptorSddlForm('Owner,Access')
$good.SetSecurityDescriptorSddlForm($expected.Replace('D:P(', 'D:PAI('))
Assert-TrialTest (Test-TrialAcl $good $ids[0]) 'Equivalent protected ACL rejected'
Assert-TrialTest (!(Test-TrialAcl $good $ids[1])) 'Wrong reader accepted'
$good.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new('S-1-5-19'),'Read','Allow'))
Assert-TrialTest (!(Test-TrialAcl $good $ids[0])) 'Shared user grant accepted'
$bad = New-TrialAcl -Reader $ids[0]
$bad.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-19'))
Assert-TrialTest (!(Test-TrialAcl $bad $ids[0])) 'Wrong owner accepted'
Assert-TrialTest (Test-TrialAcl (New-TrialAcl -Directory -Reader 'S-1-5-19') 'S-1-5-19' -Directory) 'Root ACL mismatch'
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
    Assert-TrialTest ($s -match 'switchboard-probe-v4.exe' -and $s -match " $i " -and $s -notmatch 'EncodedCommand|Bypass|OP_SERVICE_ACCOUNT_TOKEN|op://') 'Unexpected launch action'
    $exec = Get-TrialExec $i $ids
    $mock = @{Actions=@(@{Execute=$exec.Execute;Arguments=$exec.Arguments})}
    Assert-TrialTest (Test-CurrentAction $mock $i $ids) 'Diagnostic mismatch'
    $legacy = @(Get-LegacyActions $i $ids)
    Assert-TrialTest ($legacy.Count -eq 4 -and $legacy[3].Contains('switchboard-probe-v3.mjs')) 'Invalid migration'
    $mock.Actions[0].Execute = $ProbeNode
    Assert-TrialTest (!(Test-CurrentAction $mock $i $ids)) 'Outdated probe runnable'
    Assert-TrialTest (('"{0}" {1}' -f $exec.Execute,$exec.Arguments) -ceq $s) 'Action changed during registration'
    Assert-TrialTest ((Get-OldTrialAction $i $ids) -match "-Index $i ") 'Legacy ownership lost'
}
Write-Output 'PASS: 3 unique task SIDs, protected ACLs, read-only grants, identity checks and pinned actions. Synthetic only.'
