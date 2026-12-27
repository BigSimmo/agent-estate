#!/usr/bin/env node
// Monthly PC care report and rebuild-kit check. Reads the PC, writes one report file, changes nothing else.
//   node pc-care-report.mjs [--out <folder>] [--notify <notify-josh.ps1>]
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const known = v => v !== null && v !== undefined;
const SHA256_HEX = /^[0-9A-F]{64}$/i;

export function evaluate(facts, kit, nodePin) {
  const attention = [], unknown = [], ok = [];
  const check = (value, bad, badText, okText, name) => {
    if (!known(value)) unknown.push(name);
    else if (bad) attention.push(badText);
    else ok.push(okText);
  };
  const drives = Array.isArray(facts?.drives) && facts.drives.length ? facts.drives : null;
  if (!drives) unknown.push('disk space');
  else {
    for (const d of drives) {
      const name = typeof d?.name === 'string' && d.name ? d.name : 'drive';
      const valid = Number.isFinite(d?.freeGB) && d.freeGB >= 0 && Number.isFinite(d?.totalGB) && d.totalGB > 0;
      check(valid ? d.freeGB : null, valid && (d.freeGB < 25 || d.freeGB / d.totalGB < 0.08),
        `${name} is low on space: ${d?.freeGB} GB free`, `${name} ${d?.freeGB} GB free`, `${name} space`);
    }
    if (!drives.some(d => String(d?.name ?? '').toUpperCase() === 'D:')) attention.push('D: is not there');
  }
  const f = facts ?? {};
  const boolOrNull = v => typeof v === 'boolean' ? v : null;
  const nonNegNum = v => Number.isFinite(v) && v >= 0 ? v : null;
  check(boolOrNull(f.defenderOn), f.defenderOn === false, 'Windows virus protection is off', 'Virus protection on', 'virus protection');
  const defAge = nonNegNum(f.defenderAgeDays);
  check(defAge, defAge > 7, `Virus definitions are ${defAge} days old`, 'Virus definitions current', 'virus definitions');
  const updDays = nonNegNum(f.lastUpdateDays);
  check(updDays, updDays > 45, `No Windows update installed for ${updDays} days`, `Last Windows update ${updDays} days ago`, 'Windows updates');
  check(boolOrNull(f.rebootPending), f.rebootPending === true, 'Windows is waiting for a restart', 'No restart waiting', 'pending restart');
  const upDays = nonNegNum(f.uptimeDays);
  check(upDays, upDays > 30, `Not restarted for ${Math.round(upDays)} days`, `Restarted ${Math.round(upDays)} days ago`, 'last restart');
  // System.Volume.BitLockerProtection: 1=On, 2=Off, 3=Encrypting, 4=Decrypting, 5=Suspended, 6=Locked, 7=OffNoTurnOn, 8=OnPreProvisioned (clear key).
  if (f.bitlockerC === 1) ok.push('Disk encryption on C: is on');
  else if (f.bitlockerC === 2 || f.bitlockerC === 7) attention.push('Disk encryption on C: is off');
  else if (f.bitlockerC === 4) attention.push('Disk encryption on C: is decrypting');
  else if (f.bitlockerC === 5) attention.push('Disk encryption on C: is suspended');
  else if (f.bitlockerC === 8) attention.push('Disk encryption on C: is waiting for activation (not yet protected)');
  else unknown.push('disk encryption');
  const validPin = typeof nodePin === 'string' && SHA256_HEX.test(nodePin) ? nodePin.toUpperCase() : null;
  const validHash = typeof f.nodeHash === 'string' && SHA256_HEX.test(f.nodeHash) ? f.nodeHash.toUpperCase() : null;
  check(validPin && validHash ? validHash : null, validHash !== validPin, 'Node is not the version agent messaging is locked to, so messaging will refuse to run', 'Node matches the messaging lock', 'Node lock');
  const goldenDays = nonNegNum(f.goldenConfigDays);
  check(goldenDays, goldenDays > 45, `The settings snapshot for a rebuild is ${goldenDays} days old`, `Rebuild settings snapshot ${goldenDays} days old`, 'rebuild settings snapshot (none found: run ai-rules scripts\\export-golden-config.ps1)');
  if (!(Number.isFinite(f.requestedTasks) && f.requestedTasks > 0) || !Array.isArray(f.unreadTasks) || !Array.isArray(f.failingTasks)) {
    unknown.push('scheduled job coverage');
  } else {
    for (const name of f.unreadTasks) unknown.push('scheduled job: ' + name);
  }
  for (const t of Array.isArray(f.failingTasks) ? f.failingTasks : []) attention.push(`Scheduled job "${t.name}" failed last time (code ${t.result})`);
  // What a new PC would be missing. Information, not an alarm: folders and tasks move on purpose.
  const steps = Array.isArray(kit?.steps) ? kit.steps : [];
  const gaps = steps.filter(s => s.stage !== 'sign-in' && s.status !== 'ok').map(s => `${s.stage}: ${s.item}`);
  if (!steps.length) unknown.push('rebuild kit');
  return { attention, unknown, ok, kitGaps: gaps };
}

export function render(result, date) {
  const list = items => items.length ? items.map(i => `- ${i}`).join('\n') : '- none';
  return [`# PC care, ${date}`, '',
    result.attention.length ? `**${result.attention.length} thing(s) need a look.**` : result.unknown.length ? '**Nothing wrong found, but not everything could be checked.**' : '**All checks passed.**',
    '', '## Needs a look', list(result.attention), '', '## Could not check', list(result.unknown), '', '## Fine', list(result.ok),
    '', '## Rebuild kit: listed for a new PC but not found here', 'Check whether each has moved or the kit list is out of date.', list(result.kitGaps), ''].join('\n');
}

export function nodePinFrom(text) {
  return /^\$NodePin='([0-9A-F]{64})'/im.exec(text)?.[1]?.toUpperCase() ?? null;
}

const powershell = (file, args, run) => {
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { encoding: 'utf8', timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (r?.error) return null;
  // New-PcKit exits 1 when a step is blocked but still prints its JSON, so judge by what was printed.
  try { return JSON.parse(String(r?.stdout ?? '').replace(/^\uFEFF/, '').trim()); } catch { return null; }
};

function formatLocalDate(now) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export async function main(argv, { run = spawnSync, env = process.env, now = new Date() } = {}) {
  let outArg, notify;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' || arg === '--notify') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        console.error('usage: node pc-care-report.mjs [--out <folder>] [--notify <notify-josh.ps1>]');
        return 2;
      }
      if (arg === '--out') outArg = value; else notify = value;
    } else {
      console.error(`unknown argument: ${arg}\nusage: node pc-care-report.mjs [--out <folder>] [--notify <notify-josh.ps1>]`);
      return 2;
    }
  }
  if (!outArg && !env.LOCALAPPDATA) {
    console.error('LOCALAPPDATA is not set, so there is no place for the report. Set it or use --out <folder>.');
    return 2;
  }
  const out = outArg ?? path.join(env.LOCALAPPDATA, 'pc-care');
  const kitDir = path.join(here, '..', 'new-pc-kit');
  const manifest = await readFile(path.join(kitDir, 'manifest.example.json'), 'utf8').then(t => JSON.parse(t.replace(/^\uFEFF/, ''))).catch(() => null);
  const tasks = (manifest?.scheduledTaskGroups ?? [])
    .flatMap(g => Array.isArray(g?.tasks) ? g.tasks : [])
    .filter(t => typeof t === 'string' && t.trim());
  const tasksBase64 = Buffer.from(JSON.stringify(tasks), 'utf8').toString('base64');
  const collect = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(here, 'pc-care-collect.ps1'), '-TasksBase64', tasksBase64], { encoding: 'utf8', timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  let facts = null;
  if (!collect?.error && collect?.status === 0) {
    try { facts = JSON.parse(String(collect.stdout ?? '').replace(/^\uFEFF/, '').trim()); } catch { /* reported as not checked */ }
  }
  const kit = powershell(path.join(kitDir, 'New-PcKit.ps1'), ['-Json'], run); // no -Apply: a dry run
  // The installed copy keeps the lock in node-pin.txt; in a checkout it is read from the messaging script itself.
  const pin = await readFile(path.join(here, '..', 'node-pin.txt'), 'utf8')
    .then(t => {
      const cleaned = t.replace(/^\uFEFF/, '').trim();
      return SHA256_HEX.test(cleaned) ? cleaned.toUpperCase() : null;
    })
    .catch(() => readFile(path.join(here, '..', 'switchboard-service.ps1'), 'utf8').then(nodePinFrom).catch(() => null));
  const result = evaluate(facts, kit, pin);
  const date = formatLocalDate(now);
  await mkdir(out, { recursive: true });
  const file = path.join(out, `pc-care-${date}.md`);
  await writeFile(file, render(result, date), 'utf8');
  let notified = true;
  if (notify && (result.attention.length || !facts)) {
    const count = result.attention.length;
    // The notice leaves this PC, so it never holds a real path (that would show the Windows user name).
    const where = outArg ? 'the folder given with --out' : '%LOCALAPPDATA%\\pc-care';
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', notify,
      `AMBER Monthly PC care: ${count ? `${count} thing(s) need a look` : 'the check could not read your PC'}. Report is in ${where}`], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
    notified = !r?.error && r?.status === 0;
  }
  console.log(JSON.stringify({ report: file, attention: result.attention.length, unknown: result.unknown.length, notified }));
  // A report that could not be made or could not be delivered shows as a failed task.
  return facts && notified ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
