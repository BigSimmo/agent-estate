import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCensus } from '../../../vm/services/paperclip-automation-census.mjs';
import { cleanName, collect, IGNORED_TASKS, isSafeName, main, parseArgs, render, taskResult, taskRows,
  uploadListingToPaperclip } from './pc-schedule-list.mjs';

const NOW = Date.parse('2026-12-19T03:00:00Z');
const ACCOUNTS = ['zz-canaryuser', 'CANARY-HOST'];
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const GUID = '{0F0F0F0F-1111-2222-3333-444444444444}';
// Invented canaries: none may reach a listing or the output, in any letter case.
const CANARIES = ['canary-dir', 'token=x', '--token', 'token-x', 'canaryuser', 'canary-host', 'CANARY-PROMPT',
  'please summarise', 'please-summarise', 'SECRETVALUE', SID, GUID.slice(1, -1), 'S-1-5'];
const clean = (textValue) => {
  for (const canary of CANARIES) assert.ok(!textValue.toLowerCase().includes(canary.toLowerCase()), canary);
};

const task = (name, extra = {}) => ({ path: `\\${name}`, name, enabled: true, lastRunTime: '2026-12-19T01:00:00.0000000Z',
  lastTaskResult: 0, triggers: [{ type: 2, repeats: false }], actions: 'C:\\canary-dir\\x.exe --token=x',
  description: 'SECRETVALUE', principal: 'zz-canaryuser', ...extra });
const out = (tasks, errors = 0) => JSON.stringify({ version: 1, errors, tasks });
const good = () => out([task('Demo_Nightly_Backup_Of_Everything_Here')]);

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-schedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
    return path.join(dir, file);
  };
  return { dir, put };
}

test('the slug rule reproduces every bare pc record and ignores none of them', () => {
  const registry = new URL('../../../registry/automations/', import.meta.url);
  const bare = fs.readdirSync(registry).filter((f) => /^pc-.*\.json$/.test(f))
    .map((f) => ({ id: f.slice(0, -5), ...JSON.parse(fs.readFileSync(new URL(f, registry), 'utf8')) }))
    .filter((r) => !r.checker);
  assert.ok(bare.length >= 70, String(bare.length));
  const read = taskRows(out(bare.map((r) => task(r.name))), ['zz-canaryuser']);
  assert.equal(read.skipped, 0);
  assert.deepEqual(read.jobs.map((j) => [j.id, j.name]).sort(), bare.map((r) => [r.id, r.name]).sort());
});

test('task names used as aliases by checked pc records stay readable', () => {
  for (const name of ['PC_Local_Owner_Watchdog', 'SearchEverywhere_SavedAlerts', 'Paperclip_R2_Backup_Pull',
    'Josh leak alarm', 'OpenClaw Integration Health Alerts']) assert.ok(isSafeName(name), name);
});

test('nothing from a task but allow-listed fields reaches the listing', () => {
  const names = ['C:\\canary-dir\\run', 'run /canary-dir', 'job --token=x', 'job --token x', 'Backup for zz-canaryuser',
    'sync_CANARY-HOST_files', 'canary@example.invalid', 'please summarise the CANARY-PROMPT notes and then email everyone'];
  const payload = collect({ readTasks: () => out(names.map((n) => task(n))), accounts: ACCOUNTS, nowMs: NOW });
  clean(render(payload));
  assert.equal(payload.jobs.length, names.length);
  for (const job of payload.jobs) {
    assert.match(job.id, /^pc-x[0-9a-f]{8}$/);
    assert.equal(job.name, `unnamed job ${job.id}`);
    assert.deepEqual(Object.keys(job).sort(), ['enabled', 'id', 'lastResult', 'lastRunAt', 'name', 'problems', 'schedule']);
  }
});

test('SIDs and GUIDs are removed, updaters ignored and counted, twins numbered, Microsoft skipped', () => {
  assert.equal(cleanName(`OneDrive Reporting Task-${SID}`), 'OneDrive Reporting Task');
  const read = taskRows(out([task(`OneDrive Reporting Task-${SID}`), task(`GoogleUpdaterTaskSystem1.0${GUID}`),
    task('MicrosoftEdgeUpdateTaskMachineCore'), task(`Demo sync-${SID}`), task('Demo sync', { path: '\\Sub\\Demo sync' }),
    task('Inside', { path: '\\Microsoft\\Windows\\Inside' }), task(GUID)]), []);
  assert.equal(read.skipped, 3);
  assert.ok(IGNORED_TASKS.length < 10);
  assert.deepEqual(read.jobs.map((j) => j.id).filter((id) => !id.startsWith('pc-x')).sort(), ['pc-demo-sync', 'pc-demo-sync-2']);
  assert.equal(read.jobs.length, 3);
  clean(JSON.stringify(read.jobs));
});

test('result codes, never run, disabled tasks and trigger words', () => {
  for (const code of [267009, 267011, 267045, 267014, null, 'x']) assert.equal(taskResult(code), 'unknown', String(code));
  assert.equal(taskResult(0), 'worked');
  for (const code of [1, 267008, 2147942402, -2147024894]) assert.equal(taskResult(code), 'failed', String(code));
  const [a, b, c] = taskRows(out([task('a', { lastTaskResult: 1, triggers: [{ type: 9 }, { type: 1, repeats: true }] }),
    task('b', { lastTaskResult: 1, enabled: false, triggers: [] }),
    task('c', { lastRunTime: null, lastTaskResult: 267011, triggers: [{ type: 1 }, { type: 99 }] })]), []).jobs;
  assert.deepEqual([a.lastResult, a.problems, a.schedule], ['failed', ['failed'], 'logon, repeating']);
  assert.deepEqual([b.enabled, b.problems, b.schedule], [false, [], 'no trigger']);
  assert.deepEqual([c.lastResult, c.lastRunAt, c.schedule], ['unknown', null, 'once, other']);
});

test('a failed, partial or empty Task Scheduler read is a source problem', () => {
  const problem = (readTasks) => collect({ readTasks, accounts: [], nowMs: NOW }).sources[0].problem;
  assert.equal(problem(() => { throw Object.assign(new Error('SECRETVALUE'), { code: 'ENOENT' }); }), 'unreadable');
  assert.equal(problem(() => 'SECRETVALUE'), 'unreadable');
  assert.equal(problem(() => '{"version":1,"errors":0}'), 'unreadable');
  assert.equal(problem(() => out([task('a')], 2)), 'some entries not read');
  assert.equal(problem(() => out([task('a'), { name: 'broken' }])), 'some entries not read');
  assert.equal(problem(() => out([])), 'nothing found');
  assert.equal(problem(good), null);
});

test('app schedulers that are not configured or not found are source problems', (t) => {
  const { dir } = folder(t);
  const missing = path.join(dir, 'canary-dir');
  const none = collect({ readTasks: good, accounts: [], nowMs: NOW });
  assert.deepEqual(none.sources.map((s) => s.problem), [null, 'not configured', 'not configured', 'not configured']);
  const lost = collect({ readTasks: good, hermesJobs: [missing], codexDir: missing, claudeDir: missing, accounts: [], nowMs: NOW });
  assert.deepEqual(lost.sources.map((s) => s.problem), [null, 'not found', 'not found', 'not found']);
  clean(render(lost));
  const empty = collect({ readTasks: good, codexDir: dir, claudeDir: dir, accounts: [], nowMs: NOW });
  assert.deepEqual(empty.sources.map((s) => s.problem).slice(2), ['nothing found', 'nothing found']);
});

test('Hermes, Codex and Claude Desktop jobs are listed without prompts', (t) => {
  const { dir, put } = folder(t);
  const prompt = 'CANARY-PROMPT please do the thing with SECRETVALUE';
  const base = { enabled: true, state: 'scheduled', schedule: { kind: 'cron', expr: '0 7 * * *', display: prompt },
    last_run_at: '2026-12-19T09:00:00+08:00', last_status: 'ok', next_run_at: '2026-12-20T07:00:00+08:00', prompt,
    script: '/canary-dir/x.py', deliver: 'canary@example.invalid', last_error: 'SECRETVALUE' };
  const jobs = put('jobs.json', JSON.stringify({ jobs: [{ ...base, id: 'aaaaaaaaaaaa', name: 'notion-long' },
    { ...base, id: 'bbbbbbbbbbbb', name: prompt.slice(0, 50).trim(), last_status: 'error', next_run_at: '2026-12-18T00:00:00Z' },
    { ...base, id: 'cccccccccccc', name: 'short one', enabled: false, state: 'paused', next_run_at: null },
    { ...base, id: 'dddddddddddd', name: 'later', schedule: { kind: 'once' } }] }));
  put('codex/demo-review/automation.toml', `name = "Demo review"\nstatus = "PAUSED"\nrrule = "FREQ=DAILY;BYHOUR=7"\nprompt = """\nstatus = "ACTIVE"\n${prompt}\n"""\ncwd = "/canary-dir"\n`);
  put('codex/broken/notes.txt', prompt);
  put('claude/demo-refresh/SKILL.md', prompt);
  const payload = collect({ readTasks: good, hermesJobs: [jobs], codexDir: path.join(dir, 'codex'),
    claudeDir: path.join(dir, 'claude'), accounts: ACCOUNTS, nowMs: NOW });
  clean(render(payload));
  const by = new Map(payload.jobs.map((j) => [j.id, j]));
  assert.equal(payload.skippedOneShot, 1);
  assert.deepEqual(payload.sources.map((s) => s.problem), [null, null, 'some entries not read', null]);
  assert.deepEqual([by.get('hermes-local-aaaaaaaaaaaa').name, by.get('hermes-local-aaaaaaaaaaaa').schedule], ['notion-long', 'cron 0 7 * * *']);
  assert.equal(by.get('hermes-local-bbbbbbbbbbbb').name, 'unnamed job hermes-local-bbbbbbbbbbbb');
  assert.deepEqual(by.get('hermes-local-bbbbbbbbbbbb').problems, ['failed', 'late']);
  assert.deepEqual(by.get('hermes-local-cccccccccccc').problems, []);
  assert.deepEqual([by.get('codex-demo-review').enabled, by.get('codex-demo-review').schedule], [false, 'daily']);
  assert.equal(by.get('claude-desktop-demo-refresh').name, 'demo-refresh');
  assert.equal(parseCensus(render(payload), NOW, 0).jobs.length, payload.jobs.length);
});

test('dry run writes nothing; a written listing parses; the stamp keeps it to once a day', (t) => {
  const { dir } = folder(t);
  const file = path.join(dir, 'pc.md'), state = path.join(dir, 'state.txt');
  const lines = [];
  const run = (argv, extra = {}) => main(argv, { log: (l) => lines.push(l), error: (l) => lines.push(l), nowMs: NOW,
    accounts: ACCOUNTS, readTasks: good, ...extra });
  assert.equal(run(['--dry-run', '--out', file, '--state', state]), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(run(['--out', file, '--state', state], { readTasks: () => out([task('a')], 1) }), 1);
  assert.ok(!fs.existsSync(state), 'a partial read is retried');
  assert.equal(run(['--out', file, '--state', state]), 0);
  assert.equal(parseCensus(fs.readFileSync(file, 'utf8'), NOW, 0).jobs[0].id, 'pc-demo-nightly-backup-of-everything-here');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['pc.md', 'state.txt']);
  assert.equal(run(['--out', file, '--state', state], { readTasks: () => assert.fail('read again') }), 0);
  assert.equal(lines.at(-1), 'already listed today');
});

test('upload is not built, and bad arguments or a failed write give fixed messages', (t) => {
  const { dir } = folder(t);
  assert.throws(() => uploadListingToPaperclip(), /not built/);
  assert.equal(parseArgs([]), null);
  assert.equal(parseArgs(['--out']), null);
  assert.equal(parseArgs(['--token=x', '--dry-run']), null);
  const lines = [];
  const deps = { log: (l) => lines.push(l), error: (l) => lines.push(l), nowMs: NOW, accounts: [], readTasks: good };
  assert.equal(main(['--SECRETVALUE'], deps), 2);
  assert.equal(main(['--out', path.join(dir, 'canary-dir', 'pc.md')], deps), 1);
  assert.equal(lines.at(-1), 'schedule list failed');
  assert.equal(main(['--out', path.join(dir, 'pc.md'), '--upload'], deps), 1);
  assert.match(lines.at(-1), /^Upload to Paperclip is not built/);
  clean(lines.join('\n'));
});
