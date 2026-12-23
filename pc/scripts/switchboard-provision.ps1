# Dot-source only from the interactive owner utility after its executable, identity and stop checks.
function Invoke-SwitchboardProvisionProcess {
    param([Diagnostics.ProcessStartInfo]$Info, [string]$Payload)
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $Info
    try {
        if (!$process.Start()) { throw 'CLI unavailable' }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if ($Payload) {
            $buffer = [Text.Encoding]::UTF8.GetBytes($Payload)
            try { $process.StandardInput.BaseStream.Write($buffer, 0, $buffer.Length) }
            finally { [Array]::Clear($buffer, 0, $buffer.Length) }
        }
        $process.StandardInput.BaseStream.Close()
        if (!$process.WaitForExit(120000)) { throw 'CLI timeout' }
        if (!$stdout.Wait(5000) -or !$stderr.Wait(5000)) { throw 'CLI output incomplete' }
        if ($process.ExitCode -ne 0) {
            # Only classify failures from the two read-only preflight commands. Never relay CLI text.
            if ($Info.Arguments -match '^"(vault" "get|item" "list)" ') {
                $detail = $stderr.Result
                if ($detail -match 'desktop app|biometric|Windows Hello|app integration') { throw 'CLI desktop' }
                if ($detail -match 'account|sign in|signed in|signin|authentication') { throw 'CLI account' }
                if ($detail -match 'not found|isn.t a vault|not a vault|permission|access denied') { throw 'CLI access' }
            }
            throw 'CLI failed'
        }
        return $stdout.Result
    } finally {
        try { if (!$process.HasExited) { $process.Kill() } } catch {}
        $process.Dispose()
    }
}

function Invoke-SwitchboardProvisionOp {
    param([string]$OpPath, [string[]]$Arguments, [string]$Payload, [string]$Reader)
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $OpPath
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    # PowerShell 5.1 has no ProcessStartInfo.ArgumentList. Only fixed words, names and validated IDs.
    foreach ($argument in $Arguments) {
        if ($argument -cnotmatch '^[A-Za-z0-9 :_=/.-]+$') { throw 'invalid argument' }
    }
    $info.Arguments = '"' + ($Arguments -join '" "') + '"'
    $childEnv = $info.EnvironmentVariables
    $childEnv.Clear()
    $childEnv['OP_CACHE'] = 'false'
    foreach ($name in 'USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','WINDIR','TEMP','TMP','ProgramData','ProgramFiles','USERNAME') {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { $childEnv[$name] = $value }
    }
    if ($PSBoundParameters.ContainsKey('Reader')) {
        if (!$Reader) { throw 'missing reader' }
        $childEnv['OP_LOAD_DESKTOP_APP_SETTINGS'] = 'false'
        $childEnv['OP_BIOMETRIC_UNLOCK_ENABLED'] = 'false'
        $childEnv['OP_SERVICE_ACCOUNT_TOKEN'] = $Reader
    } else {
        # Keep the interactive owner's console identity. All three streams stay redirected.
        $info.CreateNoWindow = $false
        $childEnv['OP_LOAD_DESKTOP_APP_SETTINGS'] = 'true'
        $childEnv['OP_BIOMETRIC_UNLOCK_ENABLED'] = 'true'
        $childEnv['OP_ACCOUNT'] = 'my.1password.com'
    }
    try { Invoke-SwitchboardProvisionProcess -Info $info -Payload $Payload }
    finally { $childEnv.Clear() }
}

function Get-SwitchboardProvisionDigest([string]$Value) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $buffer = [Text.Encoding]::UTF8.GetBytes($Value)
    try { [BitConverter]::ToString($sha.ComputeHash($buffer)).Replace('-','').ToLowerInvariant() }
    finally { [Array]::Clear($buffer, 0, $buffer.Length); $sha.Dispose() }
}

function Invoke-TrialProvision {
    param([string]$OpPath, [string[]]$Ids)
    $ErrorActionPreference = 'Stop'
    $allRoles = @('PC Host','Hermes Local','OpenClaw Cloud','Antigravity','Claude CLI','Codex','Dot','Grok Bot','Hermes Cloud','OpenClaw Local')
    if (!$OpPath -or !$Ids -or $Ids.Count -notin 3, 10) { throw 'missing inputs' }
    $roles = @($allRoles[0..($Ids.Count - 1)])
    $vaultIds = @()
    $stage = 'vault preflight'
    $code = 110
    try {
        foreach ($role in $roles) {
            $code = 110 + 10 * $vaultIds.Count
            $vaultName = "Switchboard - $role"
            $raw = Invoke-SwitchboardProvisionOp $OpPath @('vault','get',$vaultName,'--format=json')
            $code += 2
            if ($raw -notmatch '^\s*\{') { throw 'invalid response' }
            $vault = ConvertFrom-Json -InputObject $raw
            if ($vault.name -isnot [string] -or $vault.id -isnot [string] -or
                $vault.name -cne $vaultName -or $vault.id -cnotmatch '^[a-z0-9]{26}$' -or $vaultIds -contains $vault.id) {
                throw 'unexpected vault'
            }
            $vaultIds += $vault.id
            $code += 2
            $list = Invoke-SwitchboardProvisionOp $OpPath @('item','list','--vault',$vault.id,'--include-archive','--format=json')
            $code += 2
            if ($list -notmatch '^\s*\[') { throw 'invalid response' }
            if ($list -notmatch '^\s*\[\s*\]\s*$') { throw 'vault not empty' }
        }

        $stage = 'reader store initialization'
        Write-Host "All $($roles.Count) trial vaults are distinct and empty."
        Assert-OwnerStopClear
        $null = Start-ReaderStore -Ids $Ids
        for ($i = 0; $i -lt $roles.Count; $i++) {
            $role = $roles[$i]
            $vaultName = "Switchboard - $role"
            $vaultId = $vaultIds[$i]
            $stage = "$role item creation"
            $bytes = New-Object byte[] 32
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try {
                $rng.GetBytes($bytes)
                $key = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
            } finally { [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose() }
            $digest = Get-SwitchboardProvisionDigest $key
            $body = @{
                category = 'PASSWORD'
                title = 'Switchboard Trial'
                fields = @(@{ id='password'; label='password'; type='CONCEALED'; purpose='PASSWORD'; value=$key })
            }
            $payload = ConvertTo-Json -InputObject $body -Depth 5 -Compress
            Assert-OwnerStopClear
            $raw = Invoke-SwitchboardProvisionOp $OpPath @('item','create','--vault',$vaultId,'--format=json','-') -Payload $payload
            if ($raw -notmatch '^\s*\{') { throw 'invalid response' }
            $item = ConvertFrom-Json -InputObject $raw
            if ($item.id -cnotmatch '^[a-z0-9]{26}$' -or $item.vault.id -cne $vaultId -or
                $item.category -cne 'PASSWORD' -or $item.title -cne 'Switchboard Trial') { throw 'unexpected item' }
            $itemId = $item.id
            $raw = $item = $body = $payload = $key = $null

            $stage = "$role reader creation"
            Assert-OwnerStopClear
            $token = Invoke-SwitchboardProvisionOp $OpPath @('service-account','create',"Switchboard trial $role",
                '--vault',"${vaultId}:read_items",'--expires-in=168h','--raw')
            $token = $token.TrimEnd([char[]](13,10))
            if (![regex]::IsMatch($token, '^ops_[^\s]+$')) { throw 'invalid reader' }

            $stage = "$role reader verification"
            $raw = Invoke-SwitchboardProvisionOp $OpPath @('vault','list','--format=json') -Reader $token
            if ($raw -notmatch '^\s*\[') { throw 'invalid response' }
            # PowerShell 5.1 emits one array object. Wrapping the pipeline counts arrays, not vaults.
            $parsed = ConvertFrom-Json -InputObject $raw
            $visible = @($parsed)
            if ($visible.Count -ne 1 -or $visible[0] -isnot [pscustomobject] -or
                $visible[0].id -isnot [string] -or $visible[0].name -isnot [string] -or
                $visible[0].id -cne $vaultId -or $visible[0].name -cne $vaultName) {
                throw 'unexpected visibility'
            }
            $readback = Invoke-SwitchboardProvisionOp $OpPath @('read',"op://$vaultId/$itemId/password",'--no-newline') -Reader $token
            if ((Get-SwitchboardProvisionDigest $readback) -cne $digest) { throw 'digest mismatch' }
            $stage = "$role reader storage"
            Assert-OwnerStopClear
            $null = Save-ReaderToken -Index $i -Token $token -VaultId $vaultId -ItemId $itemId -Digest $digest -Ids $Ids
            $token = $readback = $null
            Write-Host "$role reader verified."
        }
    } catch {
        if ($stage -eq 'vault preflight') {
            # 11x/12x/13x identify the role. Never use exception text in a diagnostic.
            $result = switch ($_.Exception.Message) {
                'CLI desktop' { 41 }
                'CLI account' { 42 }
                'CLI access' { 43 }
                'CLI timeout' { 44 }
                default { $code + 1 }
            }
            throw "Vault check $result"
        }
        throw "Trial provisioning stopped during $stage. Reconcile existing records before another attempt."
    } finally {
        $token = $readback = $raw = $item = $body = $payload = $key = $null
    }
}
