# Test only ACL objects, handling of synthetic digests and task stubs.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-checks.ps1"
$TrialRoot='C:\empty-test-root'
$ids='S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7'
$rules=(Get-CheckAcl $ids[0]).GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])
if ($rules.Count -ne 3 -or @($rules | Where-Object {
    $_.IdentityReference.Value -eq $ids[0] -and [int]$_.FileSystemRights -eq 0x1201bf
}).Count -ne 1) {throw 'Unexpected task access'}
function Get-RoleDigest([int]$Number) {
    if ($reuse) {return 'a'*64}
    return ([string]$Number)*64
}
function Assert-ReaderSetup { $script:verified=$true }
function Assert-OwnerStopClear { if ($blocked) {throw 'Synthetic block'} }
function Test-Path { return $false }
function New-ReaderFile($File,$Acl,$Bytes) {
    if (!$verified) { throw 'Not verified' }
    $data=[Text.Encoding]::ASCII.GetString($Bytes) | ConvertFrom-Json
    if ($data.pc -cne '0'*64 -or $data.'hermes-local' -cne '1'*64 -or $data.'openclaw-cloud' -cne '2'*64) {throw 'Mapping'}
    throw 'Synthetic capture'
}
foreach ($case in 'blocked','duplicate','success') {
    $verified=$false
    $blocked=$case -eq 'blocked'
    $reuse=$case -eq 'duplicate'
    $expected=@{blocked='Synthetic block';duplicate='Repeated verifier';success='Synthetic capture'}[$case]
    try {Save-Checks;throw 'Expected test interception'} catch {if ($_.Exception.Message -cne $expected) {throw}}
}
'PASS check ACL, role mapping, blocked operation and duplicate rejection'
