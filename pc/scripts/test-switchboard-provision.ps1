# Windows PowerShell 5.1. Synthetic process boundary only. No 1Password executable.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'switchboard-provision.ps1')
$names = @('Switchboard - PC Host', 'Switchboard - Hermes Local', 'Switchboard - OpenClaw Cloud')
$vaults = @(('a' * 26), ('b' * 26), ('c' * 26))
$items = @(('d' * 26), ('e' * 26), ('f' * 26))
$aclIds = @('synthetic-owner', 'synthetic-hermes', 'synthetic-openclaw')

function Assert-Condition($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}

function Assert-OwnerStopClear {
    $script:checks++
    if ($script:scenario -eq 'stopped' -and $script:checks -eq 3) { throw 'stop received' }
}

function Start-ReaderStore($Ids) {
    Assert-Condition (($Ids -join ',') -ceq ($aclIds -join ',')) 'store identity mismatch'
    Assert-Condition ($script:checked -eq 3 -and $script:markers -eq 0) 'partial marker out of order'
    $script:markers++
    if ($script:scenario -eq 'previous-run') { throw 'synthetic-private-error' }
}

function Save-ReaderToken($Index, $Token, $VaultId, $ItemId, $Digest, $Ids) {
    Assert-Condition ($Index -eq $script:saves -and $script:created -eq $Index+1) 'save order'
    Assert-Condition ($Token -ceq "ops_synthetic_$Index" -and $VaultId -ceq $vaults[$Index] -and $ItemId -ceq $items[$Index]) 'reader mismatch'
    Assert-Condition (($Ids -join ',') -ceq ($aclIds -join ',')) 'save identity mismatch'
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $expected = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:keys[$Index]))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    Assert-Condition ($Digest -ceq $expected) 'digest mismatch'
    $script:saves++
    if ($script:scenario -eq 'save-failed') { throw 'synthetic-private-error' }
}

# Replace the only code that can start a process. Arguments are quoted by the production helper.
function Invoke-SwitchboardProvisionProcess($Info, $Payload) {
    $command = $Info.Arguments.Replace('"','')
    $child = $Info.EnvironmentVariables
    Assert-Condition ($Info.FileName -ceq 'C:\synthetic-op-does-not-exist.exe') 'unexpected executable'
    Assert-Condition ($Info.RedirectStandardError -and $Info.RedirectStandardOutput -and $Info.RedirectStandardInput -and !$Info.UseShellExecute) 'unprotected process streams'
    Assert-Condition ($command -notmatch 'ops_synthetic|synthetic-private|--debug|--reveal|--template|--out-file|signin|password=') 'unsafe argument'
    Assert-Condition (!$child.ContainsKey('OP_CONNECT_TOKEN') -and !$child.ContainsKey('OP_SESSION') -and !$child.ContainsKey('OP_DEBUG')) 'inherited authentication'
    $index = $script:created
    if ($child.ContainsKey('OP_SERVICE_ACCOUNT_TOKEN')) {
        Assert-Condition ($Info.CreateNoWindow -and $child['OP_BIOMETRIC_UNLOCK_ENABLED'] -ceq 'false') 'reader desktop integration'
        $index--
        Assert-Condition ($script:saves -eq $index -and $child['OP_SERVICE_ACCOUNT_TOKEN'] -ceq "ops_synthetic_$index") 'unverified reader persisted'
        Assert-Condition ($child['OP_LOAD_DESKTOP_APP_SETTINGS'] -ceq 'false' -and !$child.ContainsKey('OP_ACCOUNT')) 'reader can fall back to owner'
        if ($command -ceq 'vault list --format=json') {
            $rows = @(@{id=$vaults[$index]; name=$names[$index]})
            if ($script:scenario -eq 'object-reader') { return ConvertTo-Json -InputObject $rows[0] -Compress }
            if ($script:scenario -eq 'empty-reader') { return '[]' }
            if ($script:scenario -eq 'broad-reader') { $rows += @{id=$vaults[1];name=$names[1]} }
            if ($script:scenario -eq 'repeated-reader') { $rows += $rows[0] }
            if ($script:scenario -eq 'nested-reader') { return '['+(ConvertTo-Json -InputObject $rows -Compress)+']' }
            if ($script:scenario -eq 'wrong-reader') { $rows[0].id = $vaults[1] }
            return ConvertTo-Json -InputObject $rows -Compress
        }
        Assert-Condition ($command -ceq "read op://$($vaults[$index])/$($items[$index])/password --no-newline") 'wrong secret reference'
        $script:reads++
        if ($script:scenario -eq 'bad-read') { return 'synthetic-private-error' }
        return $script:keys[$index]
    }
    Assert-Condition ($child['OP_ACCOUNT'] -ceq 'my.1password.com' -and $child['OP_LOAD_DESKTOP_APP_SETTINGS'] -ceq 'true') 'owner authentication mismatch'
    Assert-Condition (!$Info.CreateNoWindow -and $child['OP_BIOMETRIC_UNLOCK_ENABLED'] -ceq 'true') 'missing owner console'
    if ($command -like 'vault get *') {
        $n = $script:checked
        if ($script:scenario -eq 'desktop-refused') { throw 'synthetic-private-error' }
        Assert-Condition ($command -ceq "vault get $($names[$n]) --format=json") 'incorrect vault order'
        $row = @{id=$vaults[$n]; name=$names[$n]}
        if ($n -eq 2 -and $script:scenario -eq 'array-vault') { return ConvertTo-Json -InputObject @($row) -Compress }
        if ($n -eq 2 -and $script:scenario -eq 'duplicate') { $row.id = $vaults[0] }
        if ($n -eq 2 -and $script:scenario -eq 'wrong-name') { $row.name = 'wrong' }
        return ConvertTo-Json $row -Compress
    }
    if ($command -like 'item list *') {
        Assert-Condition ($command -ceq "item list --vault $($vaults[$script:checked]) --include-archive --format=json") 'wrong vault scope'
        $script:checked++
        if ($script:checked -eq 3 -and $script:scenario -eq 'occupied') { return '[{}]' }
        if ($script:checked -eq 3 -and $script:scenario -eq 'malformed') { return 'null' }
        return '[]'
    }
    Assert-Condition ($script:markers -eq 1 -and $script:reads -eq $index) 'mutation before marker or previous verification'
    if ($command -like 'item create *') {
        Assert-Condition ($command -ceq "item create --vault $($vaults[$index]) --format=json -") 'sensitive assignment on command line'
        $body = ConvertFrom-Json -InputObject $Payload
        $field = $body.fields[0]
        Assert-Condition ($body.category -ceq 'PASSWORD' -and $body.title -ceq 'Switchboard Trial') 'bad item category'
        Assert-Condition ($field.id -ceq 'password' -and $field.type -ceq 'CONCEALED' -and $field.purpose -ceq 'PASSWORD') 'field not concealed'
        Assert-Condition ($field.value -cmatch '^[A-Za-z0-9_-]{43}$' -and $script:keys -cnotcontains $field.value) 'bad key format or reuse'
        $script:keys += $field.value
        if ($script:scenario -eq 'create-unknown') { throw 'synthetic-private-error' }
        return ConvertTo-Json @{id=$items[$index];vault=@{id=$vaults[$index]};category='PASSWORD';title=$body.title} -Compress
    }
    $role = $names[$index].Substring('Switchboard - '.Length)
    Assert-Condition ($command -ceq "service-account create Switchboard trial $role --vault $($vaults[$index]):read_items --expires-in=168h --raw") 'excess privilege or duration'
    $script:created++
    if ($script:scenario -eq 'token-unknown') { throw 'synthetic-private-error' }
    return "ops_synthetic_$index`r`n"
}

foreach ($scenario in 'success','repeated-reader','nested-reader','desktop-refused','stopped','wrong-name','duplicate','occupied','malformed','array-vault','previous-run','create-unknown','token-unknown','save-failed','broad-reader','wrong-reader','object-reader','empty-reader','bad-read') {
    $checks = 0
    $checked = $markers = $created = $saves = $reads = 0
    $keys = @()
    $failed = $false
    $transcript = ''
    try {
        $transcript = Invoke-TrialProvision -OpPath 'C:\synthetic-op-does-not-exist.exe' -Ids $aclIds *>&1 | Out-String
    } catch {
        $failed = $true
        $transcript += $_.Exception.Message
    }
    Assert-Condition ($transcript -notmatch 'ops_synthetic|synthetic-private') 'secret diagnostic escaped'
    foreach ($key in $keys) { Assert-Condition (!$transcript.Contains($key)) 'key escaped' }
    if ($scenario -eq 'success') {
        Assert-Condition ($checks -ge 7) 'missing stop checks'
        Assert-Condition (!$failed -and $reads -eq 3 -and $saves -eq 3 -and $keys.Count -eq 3) "successful provision failed at preflight=$checked marker=$markers create=$created save=$saves read=$reads"
    } else {
        Assert-Condition $failed "unexpected success in $scenario"
        if ($scenario -in 'wrong-name','duplicate','occupied','malformed','array-vault') { Assert-Condition ($markers -eq 0) 'preflight wrote marker' }
        if ($scenario -eq 'previous-run') { Assert-Condition ($keys.Count -eq 0) 'replayed partial run' }
        if ($scenario -eq 'stopped') { Assert-Condition ($keys.Count -eq 1 -and !$created) 'stop ignored' }
        if ($scenario -in 'broad-reader','wrong-reader','object-reader','empty-reader','bad-read') { Assert-Condition ($saves -eq 0) 'reader verification order' }
        if ($scenario -in 'broad-reader','wrong-reader','object-reader','empty-reader','repeated-reader','nested-reader') { Assert-Condition ($reads -eq 0 -and $saves -eq 0) 'read attempted with unproven scope' }
        if ($scenario -eq 'desktop-refused') { Assert-Condition ($markers -eq 0 -and $transcript -match 'Vault check 111$') 'unexpected desktop diagnostic' }
        if ($scenario -eq 'occupied') { Assert-Condition ($transcript -match 'Vault check 137$') 'unexpected occupied diagnostic' }
        Assert-Condition ($keys.Count -le 1 -and $created -le 1) 'duplicate retry'
    }
    Write-Output "PASS $scenario"
}
