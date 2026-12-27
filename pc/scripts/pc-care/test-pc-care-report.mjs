import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, main, nodePinFrom } from './pc-care-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const shell = ['pwsh', 'powershell'].find(s => spawnSync(s, ['-NoProfile', '-Command', '1']).status === 0);
const skipPs = shell ? false : 'PowerShell is not installed';

const PIN = 'A'.repeat(64);
const good = { drives: [{ name: 'C:', freeGB: 200, totalGB: 900 }, { name: 'D:', freeGB: 40, totalGB: 100 }], uptimeDays: 3, rebootPending: false,
  lastUpdateDays: 10, defenderOn: true, defenderAgeDays: 1, bitlockerC: 1, nodeHash: PIN, goldenConfigDays: 5, failingTasks: [], requestedTasks: 1, unreadTasks: [] };
const kit = { steps: [{ stage: 'sign-in', item: 'x', status: 'pending-owner' }, { stage: 'winget', item: 'Made.Up', status: 'planned' }] };

test('a healthy PC has nothing to look at; kit gaps are listed but are not alarms', () => {
  const r = evaluate(good, kit, PIN);
  assert.deepEqual([r.attention, r.unknown], [[], []]);
  assert.deepEqual(r.kitGaps, ['winget: Made.Up']);
});

test('each fault is reported', () => {
  const bad = { drives: [{ name: 'C:', freeGB: 3, totalGB: 900 }], uptimeDays: 60, rebootPending: true, lastUpdateDays: 90, defenderOn: false,
    defenderAgeDays: 30, bitlockerC: 2, nodeHash: 'B'.repeat(64), goldenConfigDays: 100, failingTasks: [{ name: 'made up job', result: 1 }] };
  assert.equal(evaluate(bad, kit, PIN).attention.length, 11);
});

test('what cannot be read is never counted as fine', () => {
  const r = evaluate(null, null, null);
  assert.deepEqual(r.ok, []);
  assert.ok(r.unknown.length >= 9);
});

test('reads the Node lock from the real messaging script', () => {
  const script = path.join(here, '..', 'switchboard-service.ps1');
  assert.match(nodePinFrom(readFileSync(script, 'utf8')), /^[0-9A-F]{64}$/);
  assert.equal(nodePinFrom("$NodePin='a".padEnd(74, 'a') + "'"), 'A'.repeat(64));
});

test('writes a report, passes tasks via -File -TasksBase64, notifies only when needed, and fails on collect/notify errors', async t => {
  const out = mkdtempSync(path.join(tmpdir(), 'pc-care-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const calls = [];
  const runner = (facts, { collectStatus = 0, notifyStatus = 0, bom = false } = {}) => (cmd, args) => {
    calls.push(args);
    if (args.includes('-TasksBase64')) {
      const stdout = facts ? (bom ? '\uFEFF' : '') + JSON.stringify(facts) : 'error';
      return { status: collectStatus, stdout };
    }
    if (args.includes('-Json')) return { status: 1, stdout: JSON.stringify(kit) };
    return { status: notifyStatus, stdout: '' };
  };
  const argv = ['--out', out, '--notify', 'made-up.ps1'];
  const now = new Date(2027, 0, 4, 9);
  const pin = nodePinFrom(readFileSync(path.join(here, '..', 'switchboard-service.ps1'), 'utf8'));
  const manifest = JSON.parse(readFileSync(path.join(here, '..', 'new-pc-kit', 'manifest.example.json'), 'utf8'));
  const expectedTasks = manifest.scheduledTaskGroups.flatMap(g => g.tasks);

  assert.equal(await main(argv, { run: runner({ ...good, nodeHash: pin }, { bom: true }), env: {}, now }), 0);
  assert.equal(calls.length, 2, 'no notice when all is well');
  assert.match(readFileSync(path.join(out, 'pc-care-2027-01-04.md'), 'utf8'), /All checks passed/);
  assert.ok(!calls.flat().includes('-Apply'));
  assert.ok(!calls.flat().includes('-Command'), 'collector must not use -Command string interpolation');
  const collectArgs = calls[0];
  const decodedTasks = JSON.parse(Buffer.from(collectArgs[collectArgs.indexOf('-TasksBase64') + 1], 'base64').toString('utf8'));
  assert.deepEqual(decodedTasks, expectedTasks);

  // Attention item triggers notify with -NonInteractive; notify failure returns exit 1.
  calls.length = 0;
  assert.equal(await main(argv, { run: runner({ ...good, nodeHash: pin, rebootPending: true }, { notifyStatus: 1 }), env: {}, now }), 1);
  assert.equal(calls.length, 3, 'notifies when attention needed');
  assert.ok(calls[2].includes('-NonInteractive'), 'notify call must include -NonInteractive');
  assert.ok(!calls[2].at(-1).includes(out), 'the notice must not hold the report folder');

  // Non-zero collector status is rejected even if stdout happens to be JSON.
  calls.length = 0;
  assert.equal(await main(argv, { run: runner({ ...good, nodeHash: pin }, { collectStatus: 1 }), env: {}, now }), 1);
  assert.equal(calls.length, 3, 'a notice when collector exited non-zero');

  // Unparseable collector output notifies and fails.
  calls.length = 0;
  assert.equal(await main(argv, { run: runner(null), env: {}, now }), 1);
  assert.equal(calls.length, 3, 'a notice when the PC could not be read');
});

test('the default report folder comes from LOCALAPPDATA, and the notice holds no real path', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'pc-care-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: path.join(home, 'made-up-user', 'AppData', 'Local'), USERPROFILE: path.join(home, 'made-up-user'), USERNAME: 'made-up-user' };
  const calls = [];
  const run = (cmd, args) => { calls.push(args); return { status: 0, stdout: '' }; };
  const now = new Date(2027, 0, 4, 9);
  assert.equal(await main(['--notify', 'made-up.ps1'], { run, env, now }), 1);
  assert.match(readFileSync(path.join(env.LOCALAPPDATA, 'pc-care', 'pc-care-2027-01-04.md'), 'utf8'), /PC care/);
  const notice = calls.at(-1).at(-1);
  assert.match(notice, /^AMBER Monthly PC care: .*Report is in %LOCALAPPDATA%\\pc-care$/);
  for (const secret of [home, ...Object.values(env)]) assert.ok(!notice.includes(secret), secret);
  assert.doesNotMatch(notice, /[A-Za-z]:\\|\/|Users/);

  // No LOCALAPPDATA and no --out: refuse before running anything, never write into the current folder.
  calls.length = 0;
  for (const bare of [{}, { LOCALAPPDATA: '' }]) assert.equal(await main(['--notify', 'made-up.ps1'], { run, env: bare, now }), 2);
  assert.equal(calls.length, 0);
});

test('incomplete protection and task observations remain unknown; unprotected BitLocker states raise attention', () => {
  for (const bitlockerC of [null, 0, -1, 3, 6, '1']) {
    const r = evaluate({ ...good, bitlockerC, unreadTasks: ['hidden'] }, kit, PIN);
    assert.deepEqual(r.unknown, ['disk encryption', 'scheduled job: hidden']);
  }
  for (const bitlockerC of [2, 4, 5, 7, 8]) {
    const r = evaluate({ ...good, bitlockerC }, kit, PIN);
    assert.equal(r.attention.length, 1, `bitlockerC=${bitlockerC} should require attention`);
    assert.deepEqual(r.unknown, []);
  }
  assert.ok(evaluate({ ...good, requestedTasks: 0 }, kit, PIN).unknown.includes('scheduled job coverage'));
  assert.ok(evaluate({ ...good, failingTasks: null }, kit, PIN).unknown.includes('scheduled job coverage'));
});

test('evaluate guards invalid drive sizes, empty/lowercase Node pin, and wrong field types', () => {
  const zeroDrive = evaluate({ ...good, drives: [{ name: 'C:', freeGB: 50, totalGB: 0 }, { name: 'd:', freeGB: 40, totalGB: 100 }] }, kit, PIN);
  assert.ok(zeroDrive.unknown.includes('C: space'));
  assert.ok(!zeroDrive.attention.includes('D: is not there'));

  const emptyHash = evaluate({ ...good, nodeHash: '' }, kit, PIN);
  assert.deepEqual(emptyHash.attention, []);
  assert.deepEqual(emptyHash.unknown, ['Node lock']);

  const emptyPin = evaluate(good, kit, '');
  assert.deepEqual(emptyPin.attention, []);
  assert.deepEqual(emptyPin.unknown, ['Node lock']);

  const lowerPin = evaluate({ ...good, nodeHash: PIN.toLowerCase() }, kit, PIN.toLowerCase());
  assert.deepEqual([lowerPin.attention, lowerPin.unknown], [[], []]);

  const badTypes = evaluate({ ...good, defenderOn: 'false', rebootPending: 'no', uptimeDays: NaN, defenderAgeDays: -1, drives: 'not-array' }, kit, PIN);
  for (const name of ['disk space', 'virus protection', 'virus definitions', 'pending restart', 'last restart']) {
    assert.ok(badTypes.unknown.includes(name), `expected ${name} in unknown: ${JSON.stringify(badTypes.unknown)}`);
  }
  assert.deepEqual(badTypes.attention, []);
});

test('CLI rejects missing option values and unknown flags without running commands', async () => {
  let ran = false;
  const run = () => { ran = true; return { status: 0, stdout: '' }; };
  for (const badArgv of [['--out'], ['--notify'], ['--out', '--notify', 'x.ps1'], ['--bogus']]) {
    assert.equal(await main(badArgv, { run, env: {} }), 2, JSON.stringify(badArgv));
  }
  assert.equal(ran, false);
});

test('PowerShell scripts parse cleanly and collector/installer handle edge cases', { skip: skipPs }, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pc-care-ps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Parse-check all PowerShell scripts in pc-care.
  for (const name of ['devdrive-restart-check.ps1', 'install-pc-care-task.ps1', 'pc-care-collect.ps1']) {
    const file = path.join(here, name);
    const parse = spawnSync(shell, ['-NoProfile', '-Command',
      `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replaceAll("'", "''")}', [ref]$null, [ref]$e); if ($e -and $e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`],
      { encoding: 'utf8' });
    assert.equal(parse.status, 0, `${name}: ${parse.stdout}${parse.stderr}`);
  }

  // 2. Collector handles -TasksBase64, UInt32.MaxValue Defender age, null RealTimeProtectionEnabled, invalid golden-config dir, and wildcard task names.
  const localApp = path.join(dir, 'localapp');
  mkdirSync(path.join(localApp, 'golden-config', '20261220-ok'), { recursive: true });
  mkdirSync(path.join(localApp, 'golden-config', '99999999-bad'), { recursive: true });
  const tasks = ['Wild*Task', 'FailTask', 'OkTask'];
  const b64 = Buffer.from(JSON.stringify(tasks), 'utf8').toString('base64');
  const collectScript = path.join(here, 'pc-care-collect.ps1').replaceAll("'", "''");
  const collectRun = spawnSync(shell, ['-NoProfile', '-Command', `
    $env:LOCALAPPDATA = '${localApp.replaceAll("'", "''")}'
    $env:ProgramFiles = '${dir.replaceAll("'", "''")}'
    function Get-CimInstance { [pscustomobject]@{ LastBootUpTime = (Get-Date).AddDays(-2) } }
    function Get-HotFix { @([pscustomobject]@{ InstalledOn = (Get-Date).AddDays(-5) }) }
    function Get-MpComputerStatus { [pscustomobject]@{ RealTimeProtectionEnabled = $null; AntivirusSignatureAge = [uint32]4294967295 } }
    function Get-ScheduledTask { param([string]$TaskName)
      if ($TaskName -eq 'FailTask') { return [pscustomobject]@{ TaskName = 'FailTask' } }
      if ($TaskName -eq 'OkTask') { return [pscustomobject]@{ TaskName = 'OkTask' } }
      if ($TaskName -eq 'Wild\`*Task') { return @() }
      return [pscustomobject]@{ TaskName = 'ShouldNotMatchWildcard' }
    }
    function Get-ScheduledTaskInfo { param([Parameter(ValueFromPipeline)]$InputObject)
      process { [pscustomobject]@{ LastTaskResult = $(if ($InputObject.TaskName -eq 'FailTask') { 5 } else { 0 }) } }
    }
    & '${collectScript}' -TasksBase64 '${b64}'
  `], { encoding: 'utf8' });
  assert.equal(collectRun.status, 0, collectRun.stdout + collectRun.stderr);
  const collected = JSON.parse(collectRun.stdout.trim());
  assert.equal(collected.defenderOn, null);
  assert.equal(collected.defenderAgeDays, null);
  assert.equal(typeof collected.goldenConfigDays, 'number');
  assert.equal(collected.requestedTasks, 3);
  assert.deepEqual(collected.unreadTasks, ['Wild*Task']);
  assert.deepEqual(collected.failingTasks, [{ name: 'FailTask', result: 5 }]);

  // 3. Installer preview, mutual-exclusion, -Undo idempotency, and -Notify validation.
  const installScript = path.join(here, 'install-pc-care-task.ps1').replaceAll("'", "''");
  const preview = spawnSync(shell, ['-NoProfile', '-Command', `$env:USERPROFILE = '${dir.replaceAll("'", "''")}'; & '${installScript}'`], { encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Preview:.*Nothing changed/);

  const conflict = spawnSync(shell, ['-NoProfile', '-File', path.join(here, 'install-pc-care-task.ps1'), '-Install', '-Undo'], { encoding: 'utf8' });
  assert.notEqual(conflict.status, 0);

  const undoRun = spawnSync(shell, ['-NoProfile', '-Command', `
    $global:pcCareTestRemoved = 0
    $global:pcCareTestPresent = $true
    function Get-ScheduledTask { param([string]$TaskName, [string]$TaskPath) if ($global:pcCareTestPresent -and $TaskPath -eq '\\') { [pscustomobject]@{ TaskName = $TaskName } } }
    function Unregister-ScheduledTask { param([string]$TaskName, [string]$TaskPath, [switch]$Confirm) if ($TaskPath -eq '\\') { $global:pcCareTestPresent = $false; $global:pcCareTestRemoved++ } }
    $r1 = & '${installScript}' -Undo
    $r2 = & '${installScript}' -Undo
    "$r1|$r2|$global:pcCareTestRemoved"
  `], { encoding: 'utf8' });
  assert.equal(undoRun.status, 0, undoRun.stdout + undoRun.stderr);
  assert.match(undoRun.stdout.trim(), /^Removed 'Estate monthly PC care'\.\|No task named 'Estate monthly PC care'\.\|1$/);

  const badNotifyDir = spawnSync(shell, ['-NoProfile', '-Command', `
    $env:USERPROFILE = '${dir.replaceAll("'", "''")}'
    $env:ProgramFiles = '${dir.replaceAll("'", "''")}'
    $env:SystemRoot = '${dir.replaceAll("'", "''")}'
    function Get-ScheduledTask { $null }
    & '${installScript}' -Install -Notify '${dir.replaceAll("'", "''")}'
  `], { encoding: 'utf8' });
  assert.notEqual(badNotifyDir.status, 0, 'directory must be rejected as -Notify');

  const pctNotify = path.join(dir, 'bad%TEMP%.ps1');
  writeFileSync(pctNotify, '# stub\n');
  mkdirSync(path.join(dir, 'nodejs'), { recursive: true });
  writeFileSync(path.join(dir, 'nodejs', 'node.exe'), '');
  const pctRun = spawnSync(shell, ['-NoProfile', '-Command', `
    $env:USERPROFILE = '${dir.replaceAll("'", "''")}'
    $env:ProgramFiles = '${dir.replaceAll("'", "''")}'
    $env:SystemRoot = '${dir.replaceAll("'", "''")}'
    function Get-ScheduledTask { $null }
    & '${installScript}' -Install -Notify '${pctNotify.replaceAll("'", "''")}'
  `], { encoding: 'utf8' });
  assert.notEqual(pctRun.status, 0, 'path with % must be rejected for WScript.Shell.Run safety');
});
