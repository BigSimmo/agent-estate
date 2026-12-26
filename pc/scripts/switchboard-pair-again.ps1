# One Windows Yes, for one job: this service's own OpenClaw login, then Start.
# The installed pairing step gave up before the gateway approved the device. This runs the corrected step (below, checked
# by fingerprint) with the installed service's own reviewed functions, and changes no installed file.
# Run by an administrator Windows PowerShell 5.1 that has checked this script's fingerprint first.
$ErrorActionPreference='Stop'
# Start from a short list of Windows' own settings. The rest, such as Node's start-up options, can be set by any program of
# the owner's and would otherwise reach the programs run here.
$windows=[Environment]::GetFolderPath('Windows')
$programs=[Environment]::GetFolderPath('ProgramFiles')
$set=@{
    SystemRoot=$windows; windir=$windows; SystemDrive=$windows.Substring(0,2); ComSpec="$windows\System32\cmd.exe"; OS='Windows_NT'; PATHEXT='.COM;.EXE;.BAT;.CMD'
    ProgramFiles=$programs; ProgramW6432=$programs; ProgramData=[Environment]::GetFolderPath('CommonApplicationData')
    USERPROFILE=[Environment]::GetFolderPath('UserProfile'); LOCALAPPDATA=[Environment]::GetFolderPath('LocalApplicationData'); APPDATA=[Environment]::GetFolderPath('ApplicationData')
    TEMP="$windows\Temp"; TMP="$windows\Temp"
    PSModulePath="$programs\WindowsPowerShell\Modules;$windows\System32\WindowsPowerShell\v1.0\Modules"
    Path="$windows\System32;$windows;$windows\System32\Wbem;$windows\System32\WindowsPowerShell\v1.0;$windows\System32\OpenSSH;$programs\nodejs"
}
$keep='USERNAME','USERDOMAIN','COMPUTERNAME','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','ESTOP_EDGE_REQUIRED','HARDSTOPS_STRICT' # The last two can only make the stop stricter.
foreach ($name in @([Environment]::GetEnvironmentVariables().Keys)) { if ($name -notin $keep) { [Environment]::SetEnvironmentVariable($name,$null) } }
foreach ($name in $set.Keys) { [Environment]::SetEnvironmentVariable($name,$set[$name]) }
$Service='D:\Worktrees\switchboard-standing-cc17dda5\pc\scripts\switchboard-service.ps1'
$ServiceHash='3DE91DBD74312A363D43F70ABC2EC09E31E184C770AB5505B2206D00EE0C200C'
$Run='D:\Temp\handover-run\one-yes'
$PairHash='8C3CB69857E5F9FBB376BA646E3BDDEFD1B77D089CEBCCA91B5F116CF8089B7C'
$PairText=@'
// Pairs this service's own OpenClaw device, once, from a one-time code. Run by the service script's Pair.
// The code comes from the gateway's owner ("openclaw qr --limited --setup-code-only") and lasts ten minutes.
// The gateway may hold the device until its owner approves it. This keeps the same key and asks again until then.
// The gateway then knows a device that may read and send only, and that can be removed without touching any other.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SCOPES, connectGateway, publicPart } from './openclaw-line.mjs';

export const RELAY = 'ws://127.0.0.1:18889';
const DROPPED = ['Gateway closed', 'Gateway timeout', 'Gateway unavailable'];
const KNOWN = ['Already paired', 'Invalid code', 'Not paired', 'Unexpected arguments', 'Unexpected gateway access', 'Gateway refused', 'Invalid challenge', 'Not approved in time', ...DROPPED];

const CODES = [
  'PAIRING_REQUIRED', 'PAIRING_REJECTED', 'PAIRING_EXPIRED', 'AUTH_BOOTSTRAP_TOKEN_INVALID', 'AUTH_RATE_LIMITED', 'AUTH_REQUIRED', 'AUTH_UNAUTHORIZED',
  'AUTH_SCOPE_MISMATCH', 'AUTH_TOKEN_MISMATCH', 'AUTH_TOKEN_MISSING', 'AUTH_DEVICE_TOKEN_MISMATCH', 'DEVICE_IDENTITY_REQUIRED', 'DEVICE_AUTH_INVALID',
  'DEVICE_AUTH_SIGNATURE_EXPIRED', 'DEVICE_AUTH_SIGNATURE_INVALID', 'CLIENT_VERSION_MISMATCH', 'PROTOCOL_MISMATCH', 'OPERATOR_ACCESS_DENIED',
];

// Only one of the fixed codes or texts above. Anything else could quote what it was given.
export function reason(error) {
  const code = error?.details?.code;
  if (CODES.includes(code)) return code;
  return KNOWN.includes(error?.message) ? error.message : 'unexpected error';
}

// Reads "netstat -ano -p TCP": is the far end of every line this program has to the relay held by that one process?
export function heldBy(text, pid, { self = process.pid, relay = new URL(RELAY).host } = {}) {
  const rows = text.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(([type]) => type === 'TCP')
    .map(row => ({ local: row[1], remote: row[2], pid: Number(row.at(-1)) }));
  const mine = rows.filter(row => row.remote === relay && row.pid === self);
  return mine.length > 0 && mine.every(({ local }) => rows.some(row => row.local === relay && row.remote === local && row.pid === pid));
}

// Checks the open line itself just before anything is sent on it, so a different program can't step in after an earlier check.
const socketTo = pid => class extends WebSocket {
  send(data) {
    const text = execFileSync(`${process.env.SystemRoot}\\System32\\netstat.exe`, ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true });
    if (!heldBy(text, pid)) throw new Error('Gateway unavailable');
    super.send(data);
  }
};

export async function pair(code, file, { url = RELAY, connect = connectGateway, Socket = WebSocket, tell = () => {}, waitMs = 240_000, everyMs = 3_000 } = {}) {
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
    const connectTimeoutMs = Math.min(15_000, end - Date.now());
    if (connectTimeoutMs <= 0) {
      tell(`If device ${id} is approved later, remove it`);
      throw new Error('Not approved in time');
    }
    try { first = await connect({ url, privateKey, bootstrapToken }, { connectTimeoutMs, Socket }); } catch (error) {
      // Only a wait for approval is worth another try, or a line that dropped during one. Any other refusal is final.
      const held = error?.details?.code === 'PAIRING_REQUIRED';
      const dropped = waiting && !error?.code && !error?.details && DROPPED.includes(error?.message);
      if (!held && !dropped) throw error;
      if (!waiting) tell(`Waiting for approval of device ${id}`);
      waiting = true;
      await sleep(Math.min(everyMs, Math.max(0, end - Date.now())));
    }
  }
  const { deviceToken: token, scopes } = first.hello.auth;
  await first.stop();
  if (typeof token !== 'string' || !token || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
  // Prove the new login works by itself before it is kept.
  await (await connect({ url, privateKey, token }, { Socket })).stop();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    // The one-off script names the process it checked. Without it, the relay is trusted as it stands.
    const relay = Number(process.env.SWITCHBOARD_RELAY_PID ?? 0);
    let code = '';
    for await (const chunk of process.stdin) code += chunk;
    process.stdout.write(`${await pair(code, process.argv[2], { tell: text => process.stdout.write(`${text}\n`), ...relay ? { Socket: socketTo(relay) } : {} })}\n`);
  } catch (error) {
    process.stdout.write(`Not paired: ${reason(error)}\n`);
    process.exitCode = 1;
  }
}

'@
$Began=Get-Date
$Me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$Folder="$programs\SwitchboardTrial-pair-$(Get-Date -Format yyyyMMddHHmmss)"
$Status="$Folder\status.txt"

# Only an administrator can change what is in this folder. The owner's ordinary programs may read it, to follow the steps.
function New-PairAcl($Acl) {
    $Acl.SetAccessRuleProtection($true,$false)
    $Acl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
    foreach ($sid in 'S-1-5-18','S-1-5-32-544') { $Acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','Allow'))) }
    $Acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($Me,'ReadAndExecute','Allow')))
    $Acl
}
if (Test-Path -LiteralPath $Folder) { throw 'The folder already exists' }
$null=[IO.Directory]::CreateDirectory($Folder,(New-PairAcl (New-Object Security.AccessControl.DirectorySecurity)))
([IO.FileStream]::new($Status,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::None,(New-PairAcl (New-Object Security.AccessControl.FileSecurity)))).Dispose()

function Note([string]$Text) { $line="$(Get-Date -Format HH:mm:ss) $Text"; Write-Host $line; [IO.File]::AppendAllText($Status,"$line`r`n") }
# A signal only says when to run the reviewed Start, or to leave it. One left from an earlier run doesn't count.
function Test-Signal([string]$Name) { (Test-Path -LiteralPath "$Run\$Name") -and (Get-Item -LiteralPath "$Run\$Name").LastWriteTime -gt $Began }
# The code comes through memory, never a file. Only this Windows account can open the pipe.
function Read-PairingCode([int]$Minutes) {
    $security=New-Object IO.Pipes.PipeSecurity
    $security.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Me,'FullControl','Allow')))
    $pipe=New-Object IO.Pipes.NamedPipeServerStream('ai-system-pairing-20261226','In',1,'Byte','Asynchronous',8192,8192,$security)
    try {
        Note 'WAITING pairing'
        $wait=$pipe.BeginWaitForConnection($null,$null)
        if (!$wait.AsyncWaitHandle.WaitOne($Minutes*60000)) { throw 'No pairing code came' }
        $pipe.EndWaitForConnection($wait)
        $read=(New-Object IO.StreamReader($pipe)).ReadLineAsync()
        if (!$read.Wait(30000)) { throw 'No pairing code came' }
        $line="$($read.Result)".Trim()
    } finally { $pipe.Dispose() }
    if ($line -cnotmatch '\A[A-Za-z0-9_-]{40,4000}\z') { throw 'That is not a pairing code' }
    $line
}
# The code goes only to a program of the owner's own account, where the code was made, or of Windows itself.
function Assert-Relay([string]$Owner) {
    $listeners=@(Get-NetTCPConnection -State Listen -LocalPort 18889 -ErrorAction SilentlyContinue)
    if (!$listeners.Count) { throw 'The line to OpenClaw is not open' }
    $ids=@($listeners.OwningProcess | Sort-Object -Unique)
    if ($ids.Count -ne 1) { throw 'More than one program holds the line to OpenClaw' }
    $found=Get-CimInstance Win32_Process -Filter "ProcessId=$($ids[0])"
    $sid=(Invoke-CimMethod -InputObject $found -MethodName GetOwnerSid).Sid
    if ($sid -notin $Owner,'S-1-5-18') { throw 'Another account holds the line to OpenClaw' }
    Note "Line to OpenClaw: $($found.Name)"
    # The pairing step then checks that this same process is at the far end of each connection before it sends anything.
    [Environment]::SetEnvironmentVariable('SWITCHBOARD_RELAY_PID',"$($ids[0])")
}

$held=@()
$lock=$null
$mine=$false
$paired=$false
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
    # The stop and pause paths come from the locked settings, never from what this window inherited.
    [Environment]::SetEnvironmentVariable('HERMES_ESTOP_PATH',$config.estop)
    [Environment]::SetEnvironmentVariable('HERMES_AGENT_PAUSE_DIR',$config.pauses)
    if (Test-Path -LiteralPath "$(Get-StandingProfile $config.account)\AppData\Local\switchboard\openclaw-device.json") { throw 'There is already an OpenClaw login. Nothing was changed' }
    # The corrected step and the installed connection file it uses, in the locked folder.
    $installed="$TrialRoot\release1\vm\switchboard\openclaw-line.mjs"
    Assert-SessionReleaseObject $installed (New-SessionReleaseAcl (@(Get-TrialSids) + $config.account)) $SourcePins['release1\vm\switchboard\openclaw-line.mjs']
    New-ReaderFile "$Folder\openclaw-pair.mjs" (New-TrialAcl $Me.Value) ([Text.Encoding]::UTF8.GetBytes($PairText))
    New-ReaderFile "$Folder\openclaw-line.mjs" (New-TrialAcl $Me.Value) ([IO.File]::ReadAllBytes($installed))
    Assert-SessionReleaseObject "$Folder\openclaw-pair.mjs" (New-TrialAcl $Me.Value) $PairHash
    Assert-SessionReleaseObject "$Folder\openclaw-line.mjs" (New-TrialAcl $Me.Value) $SourcePins['release1\vm\switchboard\openclaw-line.mjs']

    $code=Read-PairingCode 10
    # The emergency stop, read with the locked copies of the shared rules, as Start does.
    $target=$StandingRoot
    if (!@($laterPins.Keys | Where-Object { (Get-FileHash -LiteralPath "$RulesRoot\$_").Hash -cne $laterPins[$_] }).Count) {
        foreach ($name2 in $laterPins.Keys) { $pins[$name2]=$laterPins[$name2] }
    }
    Assert-OwnerStopClear
    Assert-Relay $config.owner
    Note 'START pairing'
    # The installed function makes the login file with its usual owner and access. It shows the device's name, never the login.
    Add-StandingLogin "..\..\..\..\$([IO.Path]::GetFileName($Folder))\openclaw-pair.mjs" 'switchboard\openclaw-device.json' $code | ForEach-Object { Note "$_" }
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
            $said=@(& "$windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $Service -ServiceAction Start 2>&1 | ForEach-Object { "$_" })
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
