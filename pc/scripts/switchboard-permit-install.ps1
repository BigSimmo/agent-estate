# Dot-source after the pinned isolation, store, release and reader-proof libraries.
function Assert-PermitScope([string[]]$Ids) {
    Assert-ReaderAdmin
    $expected = if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($Ids.Count -notin 3, 10 -or $expected.Count -ne $Ids.Count -or @($Ids | Sort-Object -Unique).Count -ne $Ids.Count -or
        ($Ids -join ',') -cne ($expected -join ',')) { throw 'Unexpected permit identities' }
    if ($TrialRoot -cne 'C:\Program Files\SwitchboardTrial') { throw 'Unexpected permit root' }
    foreach ($path in 'C:\','C:\Program Files',$TrialRoot) { Assert-TrialPath $path }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $TrialRoot) 'S-1-5-19' -Directory)) { throw 'Unexpected permit root ACL' }
}

function Install-PermitRelease([string[]]$Ids,[string]$DesktopSid,[hashtable]$Manifest) {
    $ErrorActionPreference = 'Stop'
    Assert-PermitScope $Ids
    if ($DesktopSid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') { throw 'Unexpected desktop identity' }

    $files = @('pc-send-checked.mjs','SwitchboardSendV2.exe','SwitchboardGuard.exe')
    if ($Manifest.Count -ne $files.Count) { throw 'Unexpected permit manifest' }
    foreach ($name in $files) {
        if ($name -cnotin $Manifest.Keys) { throw 'Unexpected permit release destination' }
        $pin = $Manifest[$name]
        if ($pin -isnot [hashtable] -or $pin.Count -ne 2 -or $pin.Source -isnot [string] -or
            $pin.Hash -isnot [string] -or $pin.Hash -notmatch '\A[0-9a-f]{64}\z' -or
            $pin.Source -notmatch '\A[A-Z]:\\[^:*?"<>|]+\z' -or
            [IO.Path]::GetFullPath($pin.Source) -cne $pin.Source) { throw 'Invalid permit pin' }
    }

    $senderIds = @($Ids[1..($Ids.Count - 1)])
    $senderAcl = New-SessionReleaseAcl $senderIds
    $guardAcl = New-SessionReleaseAcl ($senderIds + $DesktopSid)
    $plan = @{}
    foreach ($name in $files) {
        $target = "$TrialRoot\$name"
        $pin = $Manifest[$name]
        $acl = if ($name -ceq 'SwitchboardGuard.exe') { $guardAcl } else { $senderAcl }
        if (Test-Path -LiteralPath $target) {
            Assert-SessionReleaseObject $target $acl $pin.Hash
            continue
        }
        $plan[$name] = @{Acl=$acl; Bytes=(Read-SessionReleasePin $pin.Source $pin.Hash)}
    }

    # Validate all existing objects and source pins before adding any file.
    foreach ($name in $files) {
        if (!$plan.ContainsKey($name)) { continue }
        $target = "$TrialRoot\$name"
        $entry = $plan[$name]
        New-ReaderFile $target $entry.Acl $entry.Bytes
        Assert-SessionReleaseObject $target $entry.Acl $Manifest[$name].Hash
    }
}

function Test-PermitTasks([string[]]$Ids,[string]$DesktopSid,[string]$GuardHash) {
    $ErrorActionPreference = 'Stop'
    Assert-PermitScope $Ids
    $proofExe = "$TrialRoot\SwitchboardGuard.exe"
    Assert-TrialPath $proofExe
    if (!(Test-Path -LiteralPath $proofExe -PathType Leaf)) { throw 'Expected installed permit proof executable' }
    foreach ($n in 1..($Ids.Count - 1)) {
        if ((Get-ProofTask $n $ProbePath).State -ne 'Disabled') { throw 'Expected disabled permit reader' }
    }
    # Invoke-OneProof validates task identity, checks the real exit code, and
    # calls Restore-Probe in finally. Its helpers use this scope's ids and proofExe.
    $guardAcl = New-SessionReleaseAcl (@($Ids[1..($Ids.Count - 1)]) + $DesktopSid)
    foreach ($n in 1..($Ids.Count - 1)) {
        Assert-SessionReleaseObject $proofExe $guardAcl $GuardHash
        $script:permitNumber = $n
        Invoke-OneProof $n
    }
}
