#!/usr/bin/env node
// Monthly PC care report and rebuild-kit check. Reads the PC, writes one report file, changes nothing else.
//   node pc-care-report.mjs [--out <folder>] [--notify <notify-josh.ps1>]
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const known = v => v !== null && v !== undefined;

export function evaluate(facts, kit, nodePin) {
  const attention = [], unknown = [], ok = [];
  const check = (value, bad, badText, okText, name) => {
    if (!known(value)) unknown.push(name);
    else if (bad) attention.push(badText);
    else ok.push(okText);
  };
  const drives = facts?.drives?.length ? facts.drives : null;
  if (!drives) unknown.push('disk space');
  else {
    for (const d of drives) {
      check(d.freeGB, d.freeGB < 25 || d.freeGB / d.totalGB < 0.08, `${d.name} is low on space: ${d.freeGB} GB free`, `${d.name} ${d.freeGB} GB free`, `${d.name} space`);
    }
    if (!drives.some(d => d.name === 'D:')) attention.push('D: is not there');
  }
  const f = facts ?? {};
  check(f.defenderOn, f.defenderOn === false, 'Windows virus protection is off', 'Virus protection on', 'virus protection');
  check(f.defenderAgeDays, f.defenderAgeDays > 7, `Virus definitions are ${f.defenderAgeDays} days old`, 'Virus definitions current', 'virus definitions');
  check(f.lastUpdateDays, f.lastUpdateDays > 45, `No Windows update installed for ${f.lastUpdateDays} days`, `Last Windows update ${f.lastUpdateDays} days ago`, 'Windows updates');
  check(f.rebootPending, f.rebootPending === true, 'Windows is waiting for a restart', 'No restart waiting', 'pending restart');
  check(f.uptimeDays, f.uptimeDays > 30, `Not restarted for ${Math.round(f.uptimeDays)} days`, `Restarted ${Math.round(f.uptimeDays)} days ago`, 'last restart');
  check([1, 2].includes(f.bitlockerC) ? f.bitlockerC : null, f.bitlockerC === 2, 'Disk encryption on C: is off', 'Disk encryption on C: is on or starting', 'disk encryption');
  check(nodePin && f.nodeHash, String(f.nodeHash).toUpperCase() !== nodePin, 'Node is not the version agent messaging is locked to, so messaging will refuse to run', 'Node matches the messaging lock', 'Node lock');
  check(f.goldenConfigDays, f.goldenConfigDays > 45, `The settings snapshot for a rebuild is ${f.goldenConfigDays} days old`, `Rebuild settings snapshot ${f.goldenConfigDays} days old`, 'rebuild settings snapshot (none found: run ai-rules scripts\\export-golden-config.ps1)');
  if (!(f.requestedTasks > 0) || !Array.isArray(f.unreadTasks)) unknown.push('scheduled job coverage');
  else for (const name of f.unreadTasks) unknown.push('scheduled job: ' + name);
  for (const t of f.failingTasks ?? []) attention.push(`Scheduled job "${t.name}" failed last time (code ${t.result})`);
  // What a new PC would be missing. Information, not an alarm: folders and tasks move on purpose.
  const gaps = (kit?.steps ?? []).filter(s => s.stage !== 'sign-in' && s.status !== 'ok').map(s => `${s.stage}: ${s.item}`);
  if (!kit?.steps?.length) unknown.push('rebuild kit');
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
  return /^\$NodePin='([0-9A-F]{64})'/m.exec(text)?.[1] ?? null;
}

const powershell = (file, args, run) => {
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { encoding: 'utf8', timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  // New-PcKit exits 1 when a step is blocked but still prints its JSON, so judge by what was printed.
  try { return JSON.parse(String(r.stdout ?? '').replace(/^\uFEFF/, '').trim()); } catch { return null; }
};

export async function main(argv, { run = spawnSync, env = process.env, now = new Date() } = {}) {
  const opt = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
  const out = opt('--out') ?? path.join(env.LOCALAPPDATA ?? '.', 'pc-care');
  const kitDir = path.join(here, '..', 'new-pc-kit');
  const manifest = await readFile(path.join(kitDir, 'manifest.example.json'), 'utf8').then(t => JSON.parse(t.replace(/^\uFEFF/, ''))).catch(() => null);
  const tasks = (manifest?.scheduledTaskGroups ?? []).flatMap(g => g.tasks);
  // -File passes one string per argument, so an array goes through -Command.
  const q = s => `'${String(s).replaceAll("'", "''")}'`;
  const collect = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `& ${q(path.join(here, 'pc-care-collect.ps1'))} -Tasks @(${tasks.map(q).join(',')})`], { encoding: 'utf8', timeout: 600_000, windowsHide: true });
  let facts = null;
  try { facts = JSON.parse(String(collect.stdout ?? '').trim()); } catch { /* reported as not checked */ }
  const kit = powershell(path.join(kitDir, 'New-PcKit.ps1'), ['-Json'], run); // no -Apply: a dry run
  // The installed copy keeps the lock in node-pin.txt; in a checkout it is read from the messaging script itself.
  const pin = await readFile(path.join(here, '..', 'node-pin.txt'), 'utf8').then(t => /^[0-9A-F]{64}/.exec(t.replace(/^\uFEFF/, ''))?.[0] ?? null)
    .catch(() => readFile(path.join(here, '..', 'switchboard-service.ps1'), 'utf8').then(nodePinFrom).catch(() => null));
  const result = evaluate(facts, kit, pin);
  const date = now.toLocaleDateString('en-CA'); // yyyy-mm-dd, local time
  await mkdir(out, { recursive: true });
  const file = path.join(out, `pc-care-${date}.md`);
  await writeFile(file, render(result, date));
  const notify = opt('--notify');
  let notified = true;
  if (notify && (result.attention.length || !facts)) {
    const count = result.attention.length;
    const r = run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', notify,
      `AMBER Monthly PC care: ${count ? `${count} thing(s) need a look` : 'the check could not read your PC'}. Report: ${file}`], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
    notified = r.status === 0;
  }
  console.log(JSON.stringify({ report: file, attention: result.attention.length, unknown: result.unknown.length, notified }));
  // A report that could not be made or could not be delivered shows as a failed task.
  return facts && notified ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
