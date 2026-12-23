# Dot-source after switchboard-isolation.ps1 in an elevated Windows PowerShell 5.1 session.
# LocalMachine DPAPI relies on file ACLs to separate the three readers.
$script:ReaderStoreSession = $null

function Assert-ReaderAdmin {
    $me = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevation required' }
}

function Assert-ReaderSetup([string[]]$Ids) {
    Assert-ReaderAdmin
    if ($Ids.Count -notin 3, 10 -or @($Ids | Sort-Object -Unique).Count -ne $Ids.Count) {
        throw 'Expected three or ten reader identities'
    }
    $expected = if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($expected.Count -ne $Ids.Count) { throw 'Expected matching reader identities' }
    foreach ($n in 0..($Ids.Count - 1)) {
        if ($Ids[$n] -cne $expected[$n] -or $Ids[$n] -cnotmatch '\AS-1-5-87(?:-\d+){5}\z') {
            throw 'Incorrect reader identity'
        }
    }
    Assert-TrialFiles $Ids
    Assert-TrialPath $ProbePath
    Assert-TrialPath $ProbeNode
    if ((Get-FileHash -LiteralPath $ProbePath).Hash -ne $ProbeDigest -or
        (Get-FileHash -LiteralPath $ProbeNode).Hash -ne '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237' -or
        !(Test-TrialAcl (Get-Acl -LiteralPath $ProbePath) 'S-1-5-19')) { throw 'Probe validation failed' }
    foreach ($n in 0..($Ids.Count - 1)) {
        $task = Get-TrialTask $n $Ids
        if (!$task -or $task.State -ne 'Disabled' -or !(Test-CurrentAction $task $n $Ids)) {
            throw 'Expected disabled current reader tasks'
        }
    }
}

function Assert-ReaderStore([string[]]$Ids) {
    Assert-ReaderSetup $Ids
    $markers = @('reader-provisioning.marker') + @(foreach ($n in 0..($Ids.Count - 1)) { "reader-$n.bin" })
    foreach ($name in $markers) {
        if (Test-Path -LiteralPath "$TrialRoot\$name" -ErrorAction Stop) { throw 'Reader provisioning already attempted' }
    }
}

function New-ReaderFile([string]$Path,[Security.AccessControl.FileSecurity]$Acl,[byte[]]$Bytes) {
    # The protected security descriptor applies at creation, before the first byte.
    $stream = [IO.FileStream]::new($Path,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,
        [IO.FileShare]::None,4096,[IO.FileOptions]::None,$Acl)
    try {
        $stream.Write($Bytes,0,$Bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
}

function Read-ReaderBytes([string]$Path) { ,([IO.File]::ReadAllBytes($Path)) }

function Assert-ReaderMarker {
    $path = "$TrialRoot\reader-provisioning.marker"
    Assert-TrialPath $path
    $actual = Get-Acl -LiteralPath $path
    if (!$actual.AreAccessRulesProtected -or
        $actual.GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI(', 'D:P(') -cne
        $script:ReaderStoreSession) { throw 'Incorrect provisioning marker ACL' }
}

function Start-ReaderStore([string[]]$Ids) {
    Assert-ReaderStore $Ids
    Add-Type -AssemblyName System.Security -ErrorAction Stop
    $acl = New-TrialAcl 'S-1-5-19'
    $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new('S-1-5-19'))
    New-ReaderFile "$TrialRoot\reader-provisioning.marker" $acl ([byte[]]@(1))
    $script:ReaderStoreSession = $acl.GetSecurityDescriptorSddlForm('Owner,Access')
    try { Assert-ReaderMarker } catch { $script:ReaderStoreSession = $null; throw }
}

function Save-ReaderToken([int]$Index,[string]$Token,[string]$VaultId,[string]$ItemId,[string]$Digest,[string[]]$Ids) {
    if (!$script:ReaderStoreSession -or !$PSBoundParameters.ContainsKey('Index') -or $Index -notin 0..($Ids.Count - 1) -or
        $Token -cnotmatch '\Aops_[A-Za-z0-9_.=-]+\z' -or $VaultId -cnotmatch '\A[a-z0-9]{26}\z' -or
        $ItemId -cnotmatch '\A[a-z0-9]{26}\z' -or $Digest -cnotmatch '\A[0-9a-f]{64}\z') {
        throw 'Invalid reader provisioning input'
    }
    Assert-ReaderSetup $Ids
    Assert-ReaderMarker
    $path = "$TrialRoot\reader-$Index.bin"
    if (Test-Path -LiteralPath $path -ErrorAction Stop) { throw 'Reader already provisioned' }
    $plain = $check = $null
    try {
        $json = ConvertTo-Json -Compress -InputObject ([ordered]@{token=$Token;vault=$VaultId;item=$ItemId;sha256=$Digest})
        $plain = [Text.Encoding]::UTF8.GetBytes($json)
        $bytes = [Security.Cryptography.ProtectedData]::Protect($plain,$null,'LocalMachine')
        New-ReaderFile $path (New-TrialAcl $Ids[$Index]) $bytes
        Assert-TrialPath $path
        if (!(Test-TrialAcl (Get-Acl -LiteralPath $path) $Ids[$Index])) { throw 'Unexpected reader ACL' }
        $check = [Security.Cryptography.ProtectedData]::Unprotect((Read-ReaderBytes $path),$null,'LocalMachine')
        if (![string]::Equals([Text.Encoding]::UTF8.GetString($check),$json,[StringComparison]::Ordinal)) {
            throw 'Reader verification failed'
        }
    } catch {
        throw 'Reader storage failed. Leave marker intact and reconcile before proceeding.'
    } finally {
        if ($plain) { [Array]::Clear($plain,0,$plain.Length) }
        if ($check) { [Array]::Clear($check,0,$check.Length) }
    }
}
