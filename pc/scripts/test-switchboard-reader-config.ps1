$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-reader-config.ps1"

$task = 'S-1-5-87-1-2-3-4-4294967295'
$acl = New-ReaderConfigAcl $task
if ($acl -isnot [Security.AccessControl.DirectorySecurity] -or !$acl.AreAccessRulesProtected) {
    throw 'Expected a protected directory ACL'
}
$sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
if ($sd.Owner.Value -cne 'S-1-5-32-544' -or $sd.DiscretionaryAcl.Count -ne 4) { throw 'Unexpected owner or ACE count' }
$expected = @{ 'S-1-5-18'=0x1f01ff; 'S-1-5-32-544'=0x1f01ff; 'S-1-3-4'=0x20000; $task=0x1301bf }
foreach ($ace in $sd.DiscretionaryAcl) {
    $id = $ace.SecurityIdentifier.Value
    if ($ace.AceType -ne 'AccessAllowed' -or [int]$ace.AceFlags -ne 3 -or
        !$expected.ContainsKey($id) -or $ace.AccessMask -ne $expected[$id]) { throw 'Unexpected ACE' }
    $expected.Remove($id)
}
foreach ($bad in @('', 'S-1-5-19', 'S-1-5-87-1-2-3-4', 'S-1-5-87-01-2-3-4-5',
    'S-1-5-87-1-2-3-4-4294967296', $task.ToLowerInvariant(), "$task-1", "$task ", "$task`n")) {
    try { $null = New-ReaderConfigAcl $bad } catch { continue }
    throw 'Malformed task SID accepted'
}
'PASS synthetic reader config ACL and SID checks'
