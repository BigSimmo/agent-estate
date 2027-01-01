# Dot-source after the approved isolation and store libraries in Windows PowerShell 5.1.
function Get-SessionReleasePaths([hashtable]$Manifest) {
    $required = @('SwitchboardSession.exe','SwitchboardSend.exe',
        'release1\vm\switchboard\agents.mjs',
        'release1\vm\switchboard\pc-session.mjs','release1\vm\switchboard\pc-line.mjs',
        'release1\vm\switchboard\pc-pipe.mjs','release1\vm\switchboard\host.mjs',
        'release1\vm\switchboard\openclaw-answer.mjs','release1\vm\switchboard\hermes-answer.py',
        'release1\vm\switchboard\hermes-cloud-ssh.mjs','release1\vm\switchboard\hermes-cloud-answer.py',
        'release1\vm\switchboard\api-answer.mjs',
        'release1\vm\switchboard\pc-send.mjs','release1\vm\switchboard\trial-sender.mjs',
        'release1\vm\switchboard\trial.mjs','release1\guards\hardstops.mjs',
        'release1\guards\protect-ward-flow.mjs','release1\guards\save-before-delete.mjs',
        'release1\pc\worker\vendor\light-filter.mjs','release1\pc\worker\vendor\light-finder.mjs','release1\pc\worker\vendor\patient-filter.mjs',
        # The filter reads its rules from beside itself. Without them the host refuses every question.
        'release1\pc\worker\vendor\sensitive-patterns.json')
    # All but the first are only for everyday answering, which has its own logins.
    $optional = @('release1\guards\sender-paths.txt','release1\vm\switchboard\openclaw-line.mjs',
        'release1\vm\switchboard\openclaw-pair.mjs','release1\vm\switchboard\hermes-signin.mjs',
        'release1\vm\switchboard\agy-answer.mjs','release1\vm\switchboard\agy-signin.mjs',
        'release1\vm\switchboard\claude-answer.mjs','release1\vm\switchboard\claude-signin.mjs')
    foreach ($name in $required) {
        if ($name -cnotin $Manifest.Keys) { throw 'Incomplete release manifest' }
    }
    foreach ($name in $Manifest.Keys) {
        if ($name -cnotin $required -and $name -cnotin $optional) { throw 'Unexpected release destination' }
        $entry = $Manifest[$name]
        if ($entry -isnot [hashtable] -or $entry.Count -ne 2 -or $entry.Source -isnot [string] -or
            $entry.Hash -isnot [string] -or $entry.Hash -notmatch '\A[0-9a-f]{64}\z' -or
            $entry.Source -notmatch '\A[A-Z]:\\[^:*?"<>|]+\z' -or
            [IO.Path]::GetFullPath($entry.Source) -cne $entry.Source) { throw 'Invalid release pin' }
    }
    $required
    $optional | Where-Object { $_ -cin $Manifest.Keys }
}

function New-SessionReleaseAcl([string[]]$Readers,[switch]$Directory) {
    $acl = New-TrialAcl -Reader $Readers[0] -Directory:$Directory
    foreach ($sid in @($Readers | Select-Object -Skip 1)) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid),'ReadAndExecute','Allow'))
    }
    $acl
}

function Test-SessionReleaseAcl($Actual,$Expected) {
    $sid = [Security.Principal.SecurityIdentifier]
    if (!$Actual.AreAccessRulesProtected -or $Actual.GetOwner($sid).Value -ne 'S-1-5-32-544') { return $false }
    $a = [Security.AccessControl.RawSecurityDescriptor]::new($Actual.GetSecurityDescriptorBinaryForm(),0).DiscretionaryAcl
    $b = [Security.AccessControl.RawSecurityDescriptor]::new($Expected.GetSecurityDescriptorBinaryForm(),0).DiscretionaryAcl
    if ($null -eq $a -or $a.Count -ne $b.Count) { return $false }
    foreach ($rule in $b) {
        if (@($a | Where-Object { $_.Equals($rule) }).Count -ne 1) { return $false }
    }
    return $true
}

function Test-SessionReleaseHash([byte[]]$Bytes,[string]$Hash) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-','') -ieq $Hash }
    finally { $sha.Dispose() }
}

function Read-SessionReleasePin([string]$Source,[string]$Hash) {
    for ($path = $Source; $path; $path = [IO.Path]::GetDirectoryName($path)) { Assert-TrialPath $path }
    $stream = [IO.File]::Open($Source,'Open','Read','Read')
    try {
        if ($stream.Length -lt 1 -or $stream.Length -gt 16MB) { throw 'Unexpected release source size' }
        $bytes = [byte[]]::new([int]$stream.Length)
        for ($offset = 0; $offset -lt $bytes.Length; $offset += $read) {
            $read = $stream.Read($bytes,$offset,$bytes.Length-$offset)
            if ($read -eq 0) { throw 'Truncated release source' }
        }
        if (!(Test-SessionReleaseHash $bytes $Hash)) { throw 'Release source does not match its pin' }
        return ,$bytes
    } finally { $stream.Dispose() }
}

function Assert-SessionReleaseObject([string]$Path,$Acl,[string]$Hash,[switch]$Directory) {
    Assert-TrialPath $Path
    $kind = if ($Directory) { 'Container' } else { 'Leaf' }
    if (!(Test-Path -LiteralPath $Path -PathType $kind) -or !(Test-SessionReleaseAcl (Get-Acl -LiteralPath $Path) $Acl)) {
        throw 'Unexpected release object or ACL'
    }
    if ($Hash -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Hash) { throw 'Unexpected installed release bytes' }
}

function Install-SessionRelease([string[]]$Ids,[string]$DesktopSid,[hashtable]$Manifest) {
    $ErrorActionPreference = 'Stop'
    Assert-ReaderAdmin
    $expected = if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($Ids.Count -notin 3, 10 -or $expected.Count -ne $Ids.Count -or @($Ids | Sort-Object -Unique).Count -ne $Ids.Count -or
        ($Ids -join ',') -cne ($expected -join ',') -or $DesktopSid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') {
        throw 'Unexpected release identities'
    }
    $root = 'C:\Program Files\SwitchboardTrial'
    foreach ($path in 'C:\','C:\Program Files',$root) { Assert-TrialPath $path }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $root) 'S-1-5-19' -Directory)) { throw 'Unexpected release root ACL' }
    $sessionAcl = New-SessionReleaseAcl @($Ids[0],$DesktopSid)
    Assert-SessionReleaseObject "$root\SwitchboardDesktop.exe" $sessionAcl

    $files = @(Get-SessionReleasePaths $Manifest)
    $directories = @('release1','release1\vm','release1\vm\switchboard','release1\guards',
        'release1\pc','release1\pc\worker','release1\pc\worker\vendor')
    $packageAcl = New-SessionReleaseAcl ($Ids + $DesktopSid)
    $directoryAcl = New-SessionReleaseAcl ($Ids + $DesktopSid) -Directory
    $senderAcl = New-SessionReleaseAcl @($Ids[1..($Ids.Count - 1)])
    $plan = @{}
    $existing = @{}

    # Reconcile existing directories and their immediate children before creating anything.
    foreach ($name in $directories) {
        $target = "$root\$name"
        if (!(Test-Path -LiteralPath $target)) { continue }
        Assert-SessionReleaseObject $target $directoryAcl -Directory
        foreach ($item in Get-ChildItem -Force -LiteralPath $target) {
            $child = "$name\$($item.Name)"
            if ($child -cnotin $directories -and $child -cnotin $files) { throw 'Unexpected release layout' }
        }
        $existing[$name] = $true
    }
    foreach ($name in $files) {
        $target = "$root\$name"
        $pin = $Manifest[$name]
        $acl = switch -CaseSensitive ($name) {
            'SwitchboardSession.exe' { $sessionAcl }
            'SwitchboardSend.exe' { $senderAcl }
            default { $packageAcl }
        }
        if (Test-Path -LiteralPath $target) { Assert-SessionReleaseObject $target $acl $pin.Hash; continue }
        $plan[$name] = @{Acl=$acl; Bytes=(Read-SessionReleasePin $pin.Source $pin.Hash)}
    }

    foreach ($name in $directories) {
        if ($existing[$name]) { continue }
        $target = "$root\$name"
        $null = [IO.Directory]::CreateDirectory($target,$directoryAcl)
        Assert-SessionReleaseObject $target $directoryAcl -Directory
    }
    # Publish both entry executables only after the pinned module tree is complete.
    foreach ($name in @($files | Sort-Object { !($_.StartsWith('release1\')) })) {
        if (!$plan.ContainsKey($name)) { continue }
        $target = "$root\$name"
        $entry = $plan[$name]
        New-ReaderFile $target $entry.Acl $entry.Bytes
        Assert-SessionReleaseObject $target $entry.Acl $Manifest[$name].Hash
    }
}
