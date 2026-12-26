# Dot-source after switchboard-provision.ps1. Gives the everyday relay a new exchange key and a new way to read it.
# The key is made here, kept in the relay's own 1Password vault, and never shown. Only its fingerprint is written out.
# The earlier reader file is moved aside, so it can be put back until its own login runs out.
$KeyVault='Switchboard - PC Host'
$KeyDays=90

function ConvertFrom-KeyJson([string]$Text,[string]$Start) {
    if ($Text -notmatch "^\s*$([regex]::Escape($Start))") { throw 'Unexpected 1Password answer' }
    ConvertFrom-Json -InputObject $Text
}

# Needs the owner's 1Password app unlocked. Returns the reader record; nothing on the PC has changed yet.
function New-StandingKey([string]$OpPath) {
    $vault=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('vault','get',$KeyVault,'--format=json')) '{'
    if ($vault.name -cne $KeyVault -or $vault.id -cnotmatch '\A[a-z0-9]{26}\z') { throw 'Unexpected vault' }
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
    $bytes=New-Object byte[] 32
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
        $key=[Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
    } finally { [Array]::Clear($bytes,0,$bytes.Length); $rng.Dispose() }
    $digest=Get-SwitchboardProvisionDigest $key
    $title="Switchboard everyday $stamp"
    $body=ConvertTo-Json -Compress -Depth 5 -InputObject @{
        category='PASSWORD'; title=$title
        fields=@(@{ id='password'; label='password'; type='CONCEALED'; purpose='PASSWORD'; value=$key })
    }
    $item=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('item','create','--vault',$vault.id,'--format=json','-') -Payload $body) '{'
    $key=$body=$null
    if ($item.id -cnotmatch '\A[a-z0-9]{26}\z' -or $item.vault.id -cne $vault.id -or $item.title -cne $title) { throw 'Unexpected item' }
    $token=(Invoke-SwitchboardProvisionOp $OpPath @('service-account','create',$title,'--vault',"$($vault.id):read_items","--expires-in=${KeyDays}d",'--raw')).Trim()
    if ($token -cnotmatch '\Aops_[A-Za-z0-9_.=-]+\z') { throw 'Unexpected reader' }
    # The new reader must see this one vault, and read back exactly this key.
    # PowerShell 5.1 gives a JSON list as one object, so it is unrolled by the assignment first.
    $seen=ConvertFrom-KeyJson (Invoke-SwitchboardProvisionOp $OpPath @('vault','list','--format=json') -Reader $token) '['
    $seen=@($seen)
    if ($seen.Count -ne 1 -or $seen[0].id -cne $vault.id) { throw 'The reader sees more than its own vault' }
    if ((Get-SwitchboardProvisionDigest (Invoke-SwitchboardProvisionOp $OpPath @('read',"op://$($vault.id)/$($item.id)/password",'--no-newline') -Reader $token)) -cne $digest) { throw 'The key did not read back' }
    [ordered]@{ token=$token; vault=$vault.id; item=$item.id; sha256=$digest }
}

# Puts one reader file in another's place. Plain renames, so each file keeps exactly the access it was made with.
function Switch-StandingReader([string]$From,[string]$Aside) {
    $path="$TrialRoot\reader-0.bin"
    if (Test-Path -LiteralPath $path) { [IO.File]::Move($path,$Aside) } # Missing only if a swap was cut off here.
    try { [IO.File]::Move($From,$path) }
    catch { if (Test-Path -LiteralPath $Aside) { [IO.File]::Move($Aside,$path) }; throw }
}

# Swaps the relay's reader file. The earlier one is kept beside it and its path returned.
function Set-StandingReader($Record,[string[]]$Ids) {
    Add-Type -AssemblyName System.Security -ErrorAction Stop
    $path="$TrialRoot\reader-0.bin"
    Assert-TrialPath $path
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
    $plain=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject $Record))
    try { New-ReaderFile "$path.new-$stamp" (New-TrialAcl $Ids[0]) ([Security.Cryptography.ProtectedData]::Protect($plain,$null,'LocalMachine')) }
    finally { [Array]::Clear($plain,0,$plain.Length) }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath "$path.new-$stamp") $Ids[0])) { throw 'Unexpected reader access' }
    Switch-StandingReader "$path.new-$stamp" "$path.before-$stamp"
    "$path.before-$stamp"
}

# Puts the newest earlier reader file back. The one in use now is kept beside it.
function Restore-StandingReader([string[]]$Ids) {
    $path="$TrialRoot\reader-0.bin"
    $earlier=Get-ChildItem -LiteralPath $TrialRoot -Filter 'reader-0.bin.before-*' -File | Sort-Object Name | Select-Object -Last 1
    if (!$earlier) { throw 'There is no earlier key to put back' }
    Assert-TrialPath $earlier.FullName
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $earlier.FullName) $Ids[0])) { throw 'Unexpected reader access' }
    Switch-StandingReader $earlier.FullName "$path.after-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))"
}
