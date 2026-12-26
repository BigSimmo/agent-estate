# Dot-source after switchboard-provision.ps1. Gives the everyday relay a new exchange key and a new way to read it.
# The key is made here, kept in the relay's own 1Password vault, and never shown. Only its fingerprint is written out.
# The earlier reader file is moved aside, so it can be put back until its own login runs out.
# Keys and logins never go into a cmdlet's parameters, which Windows can be set to log. .NET calls aren't logged.
$KeyVault='Switchboard - PC Host'
$KeyDays=90

function ConvertFrom-KeyJson([string]$Text,[Type]$Shape) {
    try {
        $value=[Web.Script.Serialization.JavaScriptSerializer]::new().DeserializeObject($Text)
        if ($value -isnot $Shape) { throw 'shape' }
    } catch { throw 'Unexpected 1Password answer' } # Never the parser's own words: they can quote the answer.
    ,$value
}

# Before every step that writes. Nothing may be changed during a stop, or while answering is on or could start.
function Assert-KeyStep([string[]]$Ids) {
    Assert-OwnerStopClear
    Assert-StandingIdle
    Assert-ReaderSetup $Ids
}

function Test-StandingKey([string]$OpPath,$Reader) {
    try {
        $digest=Get-SwitchboardProvisionDigest (Invoke-SwitchboardProvisionOp $OpPath @('read',"op://$($Reader['vault'])/$($Reader['item'])/password",'--no-newline') -Reader $Reader['token'])
        $digest -ceq $Reader['sha256']
    } catch { $false }
}

# Needs the owner's 1Password app unlocked. Returns the reader record; nothing on the PC has changed yet.
function New-StandingKey([string]$OpPath,[string[]]$Ids) {
    $object=[Collections.Generic.Dictionary[string,object]]
    $title="Switchboard everyday $([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))"
    $made='nothing'
    try {
        $vault=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('vault','get',$KeyVault,'--format=json')) $object
        if ($vault['name'] -cne $KeyVault -or $vault['id'] -cnotmatch '\A[a-z0-9]{26}\z') { throw 'Unexpected vault' }
        $id=$vault['id']
        $bytes=New-Object byte[] 32
        $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $rng.GetBytes($bytes)
            $key=[Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
        } finally { [Array]::Clear($bytes,0,$bytes.Length); $rng.Dispose() }
        $digest=Get-SwitchboardProvisionDigest $key
        # Both values hold only letters, digits, spaces, - and _, so they need no escaping.
        $body='{"category":"PASSWORD","title":"'+$title+'","fields":[{"id":"password","label":"password","type":"CONCEALED","purpose":"PASSWORD","value":"'+$key+'"}]}'
        Assert-KeyStep $Ids
        $made='perhaps an unused item'
        $item=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('item','create','--vault',$id,'--format=json','-') -Payload $body) $object
        $key=$body=$null
        if ($item['id'] -cnotmatch '\A[a-z0-9]{26}\z' -or $item['vault']['id'] -cne $id -or $item['title'] -cne $title) { throw 'Unexpected item' }
        $made='an unused item'
        Assert-KeyStep $Ids
        $made='an unused item and perhaps an unused service account'
        $token=(Invoke-SwitchboardProvisionOp $OpPath @('service-account','create',$title,'--vault',"${id}:read_items","--expires-in=${KeyDays}d",'--raw')).Trim()
        if ($token -cnotmatch '\Aops_[A-Za-z0-9_.=-]+\z') { throw 'Unexpected reader' }
        $made='an unused item and an unused service account'
        # The new reader must see this one vault, and read back exactly this key.
        $seen=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('vault','list','--format=json') -Reader $token) ([object[]])
        if ($seen.Count -ne 1 -or $seen[0]['id'] -cne $id) { throw 'The reader sees more than its own vault' }
        $reader=@{ token=$token; vault=$id; item=$item['id']; sha256=$digest }
        if (!(Test-StandingKey $OpPath $reader)) { throw 'The key did not read back' }
        $reader
    } catch { throw "$($_.Exception.Message). The key in use has not changed. 1Password holds $made named: $title" }
}

function Read-StandingReader([string]$Path,[string[]]$Ids) {
    Assert-TrialPath $Path
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $Path) $Ids[0])) { throw 'Unexpected reader access' }
    try { $plain=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path),$null,'LocalMachine') } catch { throw 'A damaged reader file' }
    try { $reader=ConvertFrom-KeyJson ([Text.Encoding]::UTF8.GetString($plain)) ([Collections.Generic.Dictionary[string,object]]) }
    finally { [Array]::Clear($plain,0,$plain.Length) }
    if ($reader['token'] -cnotmatch '\Aops_[A-Za-z0-9_.=-]+\z' -or $reader['vault'] -cnotmatch '\A[a-z0-9]{26}\z' -or
        $reader['item'] -cnotmatch '\A[a-z0-9]{26}\z' -or $reader['sha256'] -cnotmatch '\A[0-9a-f]{64}\z') { throw 'A damaged reader file' }
    $reader
}

# Puts one reader file in another's place. Plain renames, so each file keeps exactly the access it was made with.
function Switch-StandingReader([string]$From,[string]$Aside) {
    $path="$TrialRoot\reader-0.bin"
    if (Test-Path -LiteralPath $path) { [IO.File]::Move($path,$Aside) } # Missing only if a swap was cut off here.
    try { [IO.File]::Move($From,$path) }
    catch { if (Test-Path -LiteralPath $Aside) { [IO.File]::Move($Aside,$path) }; throw }
}

# The change note exists from before the first step of a swap until the new key is settled. While it exists, no new key
# can be made, and RestoreKey knows which swap to undo. The record is made final only after that, so a swap that is
# undone never leaves a usable record.
function Get-KeyNote { "$TrialRoot\reader-0.bin.changing" }

# The record is the same length throughout, so making it final needs no more disk space. The key tools refuse a pending one.
function Write-KeyRecord([IO.FileStream]$File,[string]$Text) {
    $bytes=[Text.Encoding]::UTF8.GetBytes($Text.PadRight(120))
    $File.Position=0
    $File.Write($bytes,0,$bytes.Length)
    $File.Flush($true)
}

# Swaps the relay's reader file, then makes the record final. A failed swap puts the earlier file back.
function Set-StandingReader($Reader,[string[]]$Ids,[string]$RecordPath) {
    $path="$TrialRoot\reader-0.bin"
    Assert-KeyStep $Ids
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
    $file=[IO.FileStream]::new($RecordPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    try {
        Write-KeyRecord $file '{"pending":"This record was not finished. Do not give it to the exchange."}'
        New-ReaderFile (Get-KeyNote) (New-TrialAcl $Ids[0]) ([Text.Encoding]::ASCII.GetBytes($stamp))
        try {
            $text='{"token":"'+$Reader['token']+'","vault":"'+$Reader['vault']+'","item":"'+$Reader['item']+'","sha256":"'+$Reader['sha256']+'"}'
            $plain=[Text.Encoding]::UTF8.GetBytes($text)
            try { New-ReaderFile "$path.new-$stamp" (New-TrialAcl $Ids[0]) ([Security.Cryptography.ProtectedData]::Protect($plain,$null,'LocalMachine')) }
            finally { [Array]::Clear($plain,0,$plain.Length) }
            $check=Read-StandingReader "$path.new-$stamp" $Ids
            foreach ($name in 'token','vault','item','sha256') { if ($check[$name] -cne $Reader[$name]) { throw 'The new reader file did not read back' } }
            Assert-KeyStep $Ids
            Switch-StandingReader "$path.new-$stamp" "$path.before-$stamp"
            [IO.File]::Move((Get-KeyNote),"$path.changed-$stamp")
        } catch {
            $reason=$_.Exception.Message
            try { $null=Undo-KeyChange $Ids } catch { throw "$reason. The swap was not undone. Run RestoreKey. Do not use the record." }
            throw "$reason. The earlier key is still in use. Do not use the record."
        }
        try { Write-KeyRecord $file ('{"agent":"pc","sha256":"'+$Reader['sha256']+'"}') }
        catch { throw "The new key is in place, but its record was not finished. The exchange needs this fingerprint: $($Reader['sha256'])" }
    } finally { $file.Dispose() }
    "$path.before-$stamp"
}

# After a swap that was cut off or failed. Uses only renames, so it works without 1Password and with a full disk.
function Undo-KeyChange([string[]]$Ids) {
    $path="$TrialRoot\reader-0.bin"
    $note=Get-KeyNote
    Assert-TrialPath $note
    $stamp=[IO.File]::ReadAllText($note)
    # An unreadable note was cut off while being written, before any swap.
    if ($stamp -cmatch '\A\d{14}\z' -and (Test-Path -LiteralPath "$path.before-$stamp")) {
        $null=Read-StandingReader "$path.before-$stamp" $Ids
        Switch-StandingReader "$path.before-$stamp" "$path.after-$stamp"
    }
    $reader=Read-StandingReader $path $Ids
    [IO.File]::Move($note,"$path.undone-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))")
    $reader
}

# Puts the last reader file back. The one in use now is kept beside it. Returns what to tell the owner.
# After a cut-off swap the file goes back first, because that must not depend on the 1Password program.
function Restore-StandingReader([scriptblock]$OpenOp,[string[]]$Ids) {
    $path="$TrialRoot\reader-0.bin"
    if (Test-Path -LiteralPath (Get-KeyNote)) {
        $reader=Undo-KeyChange $Ids
        $works=try { Test-StandingKey (& $OpenOp) $reader } catch { $false }
        $state=if ($works) { '1Password confirms that it works.' } else { '1Password did not confirm that it still works, so make a new key.' }
        return "An unfinished change was undone. $state The exchange needs this fingerprint: $($reader['sha256'])"
    }
    $earlier=Get-ChildItem -LiteralPath $TrialRoot -Filter 'reader-0.bin.before-*' -File | Sort-Object Name | Select-Object -Last 1
    if (!$earlier) { throw 'There is no earlier key to put back' }
    $reader=Read-StandingReader $earlier.FullName $Ids
    if (!(Test-StandingKey (& $OpenOp) $reader)) { throw '1Password did not confirm that the earlier key still works. Nothing was changed' }
    Assert-KeyStep $Ids
    Switch-StandingReader $earlier.FullName "$path.after-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))"
    "The last key is back and works. The exchange needs this fingerprint: $($reader['sha256'])"
}
