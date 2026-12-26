# One Windows Yes, for one job: this service's own OpenClaw login, then Start.
# The installed pairing step gave up before the gateway approved the device. This runs the corrected step (below, checked
# by fingerprint) with the installed service's own reviewed functions, and changes no installed file.
# Run by an administrator Windows PowerShell 5.1 that has checked this script's fingerprint first.
$ErrorActionPreference='Stop'
$env:PSModulePath="$env:ProgramFiles\WindowsPowerShell\Modules;$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
$env:Path="$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\Wbem;$env:SystemRoot\System32\WindowsPowerShell\v1.0;$env:SystemRoot\System32\OpenSSH;$env:ProgramFiles\nodejs"
$Service='D:\Worktrees\switchboard-standing-cc17dda5\pc\scripts\switchboard-service.ps1'
$ServiceHash='3DE91DBD74312A363D43F70ABC2EC09E31E184C770AB5505B2206D00EE0C200C'
$Run='D:\Temp\handover-run\one-yes'
$PairHash='80BD916781BAC8166FB246FC29B255110AFDE7E38ED14C10C3494C743AFB4869'
$PairText=@'
// Pairs this service's own OpenClaw device, once, from a one-time code. Run by the service script's Pair.
// The code comes from the gateway's owner ("openclaw qr --limited --setup-code-only") and lasts ten minutes.
// The gateway may hold the device until its owner approves it. This keeps the same key and asks again until then.
// The gateway then knows a device that may read and send only, and that can be removed without touching any other.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SCOPES, connectGateway, publicPart } from './openclaw-line.mjs';

export const RELAY = 'ws://127.0.0.1:18889';

export async function pair(code, file, { url = RELAY, connect = connectGateway, tell = () => {}, waitMs = 240_000, everyMs = 3_000 } = {}) {
  if (existsSync(file)) throw new Error('Already paired');
  let bootstrapToken;
  // Node's own message would quote the code.
  try { ({ bootstrapToken } = JSON.parse(Buffer.from(String(code).trim(), 'base64url').toString('utf8'))); } catch { throw new Error('Invalid code'); }
  if (typeof bootstrapToken !== 'string' || !/^[\w-]{20,200}$/.test(bootstrapToken)) throw new Error('Invalid code');
  const { privateKey } = generateKeyPairSync('ed25519');
  const { id } = publicPart(privateKey);
  const end = Date.now() + waitMs;
  let first;
  let waiting = false;
  while (!first) {
    try { first = await connect({ url, privateKey, bootstrapToken }); } catch (error) {
      const code = error?.details?.code;
      // Only a wait for approval is worth another try, or a dropped line during one. Any other refusal is final.
      if (code ? code !== 'PAIRING_REQUIRED' : !waiting) throw error;
      if (!waiting) tell(`Waiting for approval of device ${id}`);
      waiting = true;
      if (Date.now() + everyMs > end) throw new Error(`device ${id} was not approved in time. If it is approved later, remove it`);
      await sleep(everyMs);
    }
  }
  const { deviceToken: token, scopes } = first.hello.auth;
  await first.stop();
  if (typeof token !== 'string' || !token || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
  // Prove the new login works by itself before it is kept.
  await (await connect({ url, privateKey, token })).stop();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    let code = '';
    for await (const chunk of process.stdin) code += chunk;
    process.stdout.write(`${await pair(code, process.argv[2], { tell: text => process.stdout.write(`${text}\n`) })}\n`);
  } catch (error) {
    // The gateway's own reason code only. Never the code, the key or the token.
    process.stdout.write(`Not paired: ${error?.details?.code ?? error?.message ?? 'unknown'}\n`);
    process.exitCode = 1;
  }
}

'@
$Status="$Run\pair-status.txt"
$Began=Get-Date

function Note([string]$Text) { $line="$(Get-Date -Format HH:mm:ss) $Text"; Write-Host $line; [IO.File]::AppendAllText($Status,"$line`r`n") }
# A signal left from an earlier run doesn't count.
function Test-Signal([string]$Name) { (Test-Path -LiteralPath "$Run\$Name") -and (Get-Item -LiteralPath "$Run\$Name").LastWriteTime -gt $Began }
# The code comes through memory, never a file. Only this Windows account can open the pipe.
function Read-PairingCode([int]$Minutes) {
    $security=New-Object IO.Pipes.PipeSecurity
    $security.AddAccessRule((New-Object IO.Pipes.PipeAccessRule([Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','Allow')))
    $pipe=New-Object IO.Pipes.NamedPipeServerStream('ai-system-pairing-20261226','In',1,'Byte','Asynchronous',8192,8192,$security)
    try {
        Note 'WAITING pairing'
        $wait=$pipe.BeginWaitForConnection($null,$null)
        if (!$wait.AsyncWaitHandle.WaitOne($Minutes*60000)) { throw 'No pairing code came' }
        $pipe.EndWaitForConnection($wait)
        $line="$((New-Object IO.StreamReader($pipe)).ReadLine())".Trim()
    } finally { $pipe.Dispose() }
    if ($line -cnotmatch '\A[A-Za-z0-9_-]{40,4000}\z') { throw 'That is not a pairing code' }
    $line
}

$held=@()
$lock=$null
$mine=$false
$paired=$false
[IO.File]::WriteAllText($Status,'')
try {
    # Held open until this ends, so nothing can be swapped after its check.
    $held+=[IO.File]::Open($Service,'Open','Read','Read')
    if ((Get-FileHash -LiteralPath $Service).Hash -cne $ServiceHash) { throw 'The messaging installer is not the approved version' }
    . $Service
    $scripts=[IO.Path]::GetDirectoryName($Service)
    foreach ($name in $LibraryPins.Keys) {
        $held+=[IO.File]::Open("$scripts\$name",'Open','Read','Read')
        if ((Get-FileHash -LiteralPath "$scripts\$name").Hash -cne $LibraryPins[$name]) { throw 'Unreviewed dependency' }
        . "$scripts\$name"
    }
    Assert-ReaderAdmin
    $lock=[Threading.Mutex]::new($false,'Global\SwitchboardStandingChange')
    try { $mine=$lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine=$true }
    if (!$mine) { throw 'Another change to everyday answering is running' }

    $config=Read-StandingConfig
    if (Test-Path -LiteralPath "$(Get-StandingProfile $config.account)\AppData\Local\switchboard\openclaw-device.json") { throw 'There is already an OpenClaw login. Nothing was changed' }
    # The corrected step and the installed connection file it uses, in a new folder that only an administrator can change.
    $installed="$TrialRoot\release1\vm\switchboard\openclaw-line.mjs"
    Assert-SessionReleaseObject $installed (New-SessionReleaseAcl (@(Get-TrialSids) + $config.account)) $SourcePins['release1\vm\switchboard\openclaw-line.mjs']
    $name="SwitchboardTrial-pair-$(Get-Date -Format yyyyMMddHHmmss)"
    $folder="$([IO.Path]::GetDirectoryName($TrialRoot))\$name"
    if (Test-Path -LiteralPath $folder) { throw 'The folder already exists' }
    $null=[IO.Directory]::CreateDirectory($folder,(New-TrialAcl 'S-1-5-19' -Directory))
    New-ReaderFile "$folder\openclaw-pair.mjs" (New-TrialAcl 'S-1-5-19') ([Text.Encoding]::UTF8.GetBytes($PairText))
    New-ReaderFile "$folder\openclaw-line.mjs" (New-TrialAcl 'S-1-5-19') ([IO.File]::ReadAllBytes($installed))
    Assert-SessionReleaseObject "$folder\openclaw-pair.mjs" (New-TrialAcl 'S-1-5-19') $PairHash
    Assert-SessionReleaseObject "$folder\openclaw-line.mjs" (New-TrialAcl 'S-1-5-19') $SourcePins['release1\vm\switchboard\openclaw-line.mjs']

    $code=Read-PairingCode 10
    # The emergency stop, read with the locked copies of the shared rules, as Start does.
    $target=$StandingRoot
    if (!@($laterPins.Keys | Where-Object { (Get-FileHash -LiteralPath "$RulesRoot\$_").Hash -cne $laterPins[$_] }).Count) {
        foreach ($name2 in $laterPins.Keys) { $pins[$name2]=$laterPins[$name2] }
    }
    Assert-OwnerStopClear
    Note 'START pairing'
    # The installed function makes the login file with its usual owner and access. It shows the device's name, never the login.
    Add-StandingLogin "..\..\..\..\$name\openclaw-pair.mjs" 'switchboard\openclaw-device.json' $code | ForEach-Object { Note "$_" }
    $code=$null
    $paired=$true
    Note 'PAIRED'
} catch { Note "FAILED pairing: $($_.Exception.Message)" }
finally {
    $code=$null
    if ($mine) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
}

try {
    if ($paired) {
        Note 'WAITING start'
        $end=(Get-Date).AddMinutes(25)
        while (!(Test-Signal 'start.go') -and !(Test-Signal 'start.skip') -and (Get-Date) -lt $end) { Start-Sleep -Seconds 2 }
        if (Test-Signal 'start.skip') { Note 'SKIPPED start' }
        elseif (!(Test-Signal 'start.go')) { Note 'TIMEOUT start' }
        else {
            Note 'START Start'
            $ErrorActionPreference='Continue'
            $said=@(& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $Service -ServiceAction Start 2>&1 | ForEach-Object { "$_" })
            $exit=$LASTEXITCODE
            $ErrorActionPreference='Stop'
            $said | Write-Host
            Note "END Start exit $exit"
            if ($exit) { Note "REASON $($said | Where-Object { $_.Trim() } | Select-Object -First 1)" } else { Note 'RUNNING messaging' }
        }
    }
} catch { Note "FAILED start: $($_.Exception.Message)" }
finally { foreach ($holder in $held) { $holder.Dispose() } }
Note 'FINISHED'
Write-Host 'All done. You can close this window.'
