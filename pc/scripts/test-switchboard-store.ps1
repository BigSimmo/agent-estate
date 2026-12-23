# Windows PowerShell 5.1. Synthetic memory store, no task or installed path access.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-store.ps1"
# Load providers before installing test doubles so module autoload cannot replace them.
Import-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management, Microsoft.PowerShell.Security
$TrialRoot = 'X:\synthetic'
$ProbePath = "$TrialRoot\probe"
$ProbeNode = "$TrialRoot\node"
$expectedSids = @(1..3 | ForEach-Object { "S-1-5-87-1-2-3-4-$_" })
$files = @{}
$acls = @{}
$state = 'Disabled'
$probeHash = $ProbeDigest
$admin = $true
function Assert-ReaderAdmin { if (!$admin) { throw 'Not admin' } }
function Get-TrialSids { $expectedSids }
function Assert-TrialFiles($Ids) {}
function Assert-TrialPath($Path) {}
function Get-TrialTask($Number,$Ids) {
    $cmd = New-TrialAction $Number $Ids
    @{ State=$state; Actions=@(@{ Execute=$ProbePath; Arguments=$cmd.Substring($ProbePath.Length + 3) }) }
}
function Get-FileHash($LiteralPath) {
    if ($LiteralPath -eq $ProbePath) { return @{Hash=$probeHash} }
    @{Hash='3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237'}
}
function Get-Acl($LiteralPath) {
    if ($LiteralPath -eq $ProbePath) { return New-TrialAcl 'S-1-5-19' }
    $acls[$LiteralPath]
}
function Test-Path($LiteralPath) { $files.ContainsKey($LiteralPath) }
function New-ReaderFile($Path,$Acl,[byte[]]$Bytes) {
    $files.Add($Path,$Bytes)
    $acls.Add($Path,$Acl)
}
function Read-ReaderBytes($Path) { ,$files[$Path] }
function MustFail([scriptblock]$Action) {
    try { & $Action } catch { return }
    throw 'Expected refusal'
}
$demo = @{
    Ids=$expectedSids; Token=('ops_' + ('T'*48)); VaultId=('v'*26); ItemId=('i'*26); Digest=('a'*64)
}
MustFail { Save-ReaderToken -Index 0 @demo }
$admin = $false
MustFail { Assert-ReaderStore $expectedSids }
$admin = $true
MustFail { Assert-ReaderStore @($expectedSids[0],$expectedSids[0],$expectedSids[2]) }
MustFail { Assert-ReaderStore @($expectedSids[1],$expectedSids[0],$expectedSids[2]) }
$state = 'Ready'
MustFail { Start-ReaderStore $expectedSids }
$state = 'Disabled'
$probeHash = 'changed'
MustFail { Start-ReaderStore $expectedSids }
$probeHash = $ProbeDigest
$files["$TrialRoot\reader-2.bin"] = @()
MustFail { Start-ReaderStore $expectedSids }
$files.Clear()
if (@(Start-ReaderStore $expectedSids).Count) { throw 'Unexpected output' }
$marker = $acls["$TrialRoot\reader-provisioning.marker"]
if (!$marker.AreAccessRulesProtected -or $marker.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]).Count -ne 2) { throw 'Marker permissions' }
MustFail { Start-ReaderStore $expectedSids }
foreach ($key in 'Digest','Token','VaultId','ItemId') {
    $bad = $demo.Clone()
    $bad[$key] = 'invalid'
    MustFail { Save-ReaderToken -Index 0 @bad }
}
MustFail { Save-ReaderToken -Index 3 @demo }
$acls["$TrialRoot\reader-provisioning.marker"] = New-TrialAcl 'S-1-5-19'
MustFail { Save-ReaderToken -Index 0 @demo }
$acls["$TrialRoot\reader-provisioning.marker"] = $marker
foreach ($n in 0..2) {
    if (@(Save-ReaderToken -Index $n @demo).Count) { throw 'Unexpected output' }
    $file = "$TrialRoot\reader-$n.bin"
    if (!(Test-TrialAcl $acls[$file] $expectedSids[$n])) { throw 'Incorrect reader ACL' }
    if ([Text.Encoding]::UTF8.GetString($files[$file]).Contains($demo.Token)) { throw 'Plaintext' }
    MustFail { Save-ReaderToken -Index $n @demo }
}
if ($files.Count -ne 4) { throw 'Unexpected file count' }
. "$PSScriptRoot\switchboard-store.ps1"
MustFail { Start-ReaderStore $expectedSids }
MustFail { Save-ReaderToken -Index 0 @demo }
'PASS: synthetic reader provisioning, guards, marker, exact ACLs, DPAPI and duplicate refusals.'
