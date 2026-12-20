// Tests for "save this" and auto-file. Temp dirs and made-up names only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SaveRefusal, decideLane, makeName, makeTags, perthDate, planSave } from './save-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SAVE = join(here, 'save-this.mjs');
const AUTO = join(here, 'auto-file.mjs');
const clock = () => new Date('2026-03-04T17:00:00Z'); // 01:00 on 5 March in Perth (UTC+8)

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'savethis-'));
  const lanes = {}; for (const l of ['personal', 'work', 'projects', 'system']) { lanes[l] = join(root, 'drive', l); mkdirSync(lanes[l], { recursive: true }); }
  const cfg = join(root, 'lanes.json'); writeFileSync(cfg, JSON.stringify({ lanes }));
  const env = { ...process.env, SAVE_THIS_CONFIG: cfg, HOME: root, LOCALAPPDATA: root };
  return { root, lanes, cfg, env };
}
const cli = (script, args, env) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });

test('each lane: kind and keyword rules, hint, unclear', () => {
  assert.equal(decideLane({ title: 'Banana bread recipe' }).lane, 'personal');
  assert.equal(decideLane({ title: 'Notes', kind: 'agent' }).lane, 'system');
  assert.equal(decideLane({ title: 'Hook for estate checks' }).lane, 'system');
  const p = decideLane({ title: 'Ward Flow mock layout' });
  assert.deepEqual([p.lane, p.folder], ['projects', 'Ward-Flow-Synthetic']);
  assert.equal(decideLane({ title: 'PsychSift search idea' }).folder, 'PsychSift');
  assert.deepEqual([decideLane({ title: 'x', laneHint: 'system' }).lane, decideLane({ title: 'x', laneHint: 'projects' }).folder], ['system', 'General']);
  assert.equal(decideLane({ title: 'Roster', kind: 'work-mail' }).lane, 'work');
  assert.deepEqual(decideLane({ title: 'Misc thing' }), { lane: 'personal', folder: 'Inbox', reason: 'unclear' });
  assert.throws(() => decideLane({ title: 'x', laneHint: 'bogus' }), SaveRefusal);
});

test('work items may only go to the work lane; refused elsewhere with a typed error', () => {
  for (const item of [{ title: 'a', source: 'WA Health newsletter' }, { title: 'a', source: 'https://x.health.wa.gov.au/y' }, { title: 'a', kind: 'work-attachment' }]) {
    assert.equal(decideLane(item).lane, 'work');
    assert.throws(() => decideLane({ ...item, laneHint: 'personal' }), e => e instanceof SaveRefusal && e.code === 'work-to-non-work-lane');
  }
  assert.throws(() => planSave({ title: 'a', source: 'WA Health', laneHint: 'projects' }, null), SaveRefusal);
  assert.equal(decideLane({ title: 'a', laneHint: 'work' }).lane, 'work');
});

test('work results carry noIndex; others do not', () => {
  assert.equal(planSave({ title: 'Roster', kind: 'work-mail' }, null, clock).noIndex, true);
  assert.equal(planSave({ title: 'Banana bread recipe' }, null, clock).noIndex, false);
});

test('patient markers refuse with no lane and no target', () => {
  for (const t of ['Notes MRN 12345', 'umrn list', 'DOB 1/1/1990', 'date of birth check', 'Patient: made up']) {
    const p = planSave({ title: t }, { lanes: { personal: '/x' } }, clock);
    assert.deepEqual([p.refused, p.lane, p.targetPath, p.reason], [true, null, null, 'possible patient detail']);
  }
  assert.equal(planSave({ title: 'ok', text: 'the patient: made up' }, null, clock).refused, true);
});

test('naming: Perth date, illegal characters, length, extension', () => {
  assert.equal(perthDate(clock), '2026-03-05');
  assert.equal(makeName('a<b>c:d"e/f\\g|h?i*j', '2026-03-05'), '2026-03-05 a b c d e f g h i j');
  assert.equal(makeName('Trip plan', '2026-03-05', 'PDF'), '2026-03-05 Trip plan.pdf');
  assert.equal(makeName('x'.repeat(200), '2026-03-05', '.md').length, 11 + 60 + 3);
  assert.equal(makeName('  ... ', '2026-03-05'), '2026-03-05 untitled');
  assert.equal(makeName('CON', '2026-03-05'), '2026-03-05 CON-note');
  assert.ok(planSave({ title: 'Idea' }, null, clock).name.startsWith('2026-03-05 Idea'));
});

test('tags: lowercase, deduped, derived lane and kind, max 8', () => {
  assert.deepEqual(makeTags({ tags: ['Travel', 'travel', ' Big Trip '], kind: 'Note' }, 'personal'), ['personal', 'note', 'travel', 'big-trip']);
  assert.equal(makeTags({ tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }, 'system').length, 8);
  assert.equal(makeTags({ tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }, 'system')[0], 'system');
});

test('planSave builds the target path from the lane root and has no side effects', () => {
  const { root, lanes } = setup();
  const p = planSave({ title: 'Ward Flow idea' }, { lanes }, clock);
  assert.equal(p.targetPath, join(lanes.projects, 'Ward-Flow-Synthetic', '2026-03-05 Ward Flow idea'));
  assert.equal(readdirSync(lanes.projects).length, 0);
  assert.ok(existsSync(root));
});

test('dry run writes nothing', () => {
  const { lanes, env } = setup();
  const r = cli(SAVE, ['--title', 'Banana bread recipe', '--text', 'yum', '--json'], env);
  assert.equal(r.status, 0);
  const o = JSON.parse(r.stdout); assert.equal(o.mode, 'dry-run'); assert.equal(o.lane, 'personal');
  assert.equal(readdirSync(lanes.personal).length, 0);
});

test('apply is create-only: note with front matter, existing target gets a suffix, nothing overwritten', () => {
  const { lanes, env } = setup();
  const args = ['--title', 'Banana bread recipe', '--text', 'first', '--tags', 'Food,baking', '--apply', '--json'];
  const a = JSON.parse(cli(SAVE, args, env).stdout);
  const b = JSON.parse(cli(SAVE, ['--title', 'Banana bread recipe', '--text', 'second', '--apply', '--json'], env).stdout);
  assert.notEqual(a.created, b.created);
  assert.match(b.created, / \(2\)\.md$/);
  const first = readFileSync(a.created, 'utf8');
  assert.match(first, /^---\ntitle: "Banana bread recipe"/); assert.match(first, /tags: \[personal, food, baking\]/); assert.match(first, /first\n$/);
  assert.match(readFileSync(b.created, 'utf8'), /second/);
  assert.equal(readdirSync(join(lanes.personal, 'Inbox')).length, 2);
});

test('apply copies a file with a sidecar tags file, never overwrites, work sidecar has noIndex', () => {
  const { root, lanes, env } = setup();
  const src = join(root, 'src.pdf'); writeFileSync(src, 'PDFDATA');
  const args = ['--title', 'Roster', '--file', src, '--lane', 'work', '--tags', 'rota', '--apply', '--json'];
  const a = JSON.parse(cli(SAVE, args, env).stdout);
  const b = JSON.parse(cli(SAVE, args, env).stdout);
  assert.ok(a.created.startsWith(lanes.work) && a.created.endsWith('.pdf'));
  assert.match(b.created, / \(2\)\.pdf$/);
  assert.equal(readFileSync(a.created, 'utf8'), 'PDFDATA');
  const side = JSON.parse(readFileSync(`${a.created}.tags.json`, 'utf8'));
  assert.deepEqual(side, { tags: ['work', 'rota'], lane: 'work', noIndex: true });
  assert.equal(readFileSync(src, 'utf8'), 'PDFDATA');
});

test('CLI refuses work to a non-work lane (exit 1) and patient detail (exit 1), writing nothing', () => {
  const { lanes, env } = setup();
  const w = cli(SAVE, ['--title', 'x', '--source', 'WA Health', '--lane', 'personal', '--text', 't', '--apply'], env);
  assert.equal(w.status, 1);
  const p = cli(SAVE, ['--title', 'Notes', '--text', 'MRN 123', '--apply'], env);
  assert.equal(p.status, 1); assert.ok(!p.stdout.includes('123') && !p.stderr.includes('123'));
  for (const l of Object.values(lanes)) assert.equal(readdirSync(l).length, 0);
});

test('missing config with --apply exits 2 with a clear message', () => {
  const { root } = setup();
  const env = { ...process.env, HOME: root, LOCALAPPDATA: root }; delete env.SAVE_THIS_CONFIG;
  const r = cli(SAVE, ['--title', 'x', '--text', 'y', '--apply'], env);
  assert.equal(r.status, 2); assert.match(r.stderr, /lanes\.example\.json/);
  const r2 = cli(SAVE, ['--title', 'x', '--text', 'y'], env); // dry run needs no config
  assert.equal(r2.status, 0);
});

function inboxSetup() {
  const s = setup();
  s.inbox = join(s.root, 'inbox'); mkdirSync(s.inbox);
  writeFileSync(join(s.inbox, 'banana bread recipe.pdf'), 'AAA');
  writeFileSync(join(s.inbox, 'WA Health roster.pdf'), 'BBB');
  writeFileSync(join(s.inbox, 'patient: someone.txt'.replace(':', '')), 'CCC'); // name has no marker once ':' is removed
  writeFileSync(join(s.inbox, 'MRN list.txt'), 'DDD');
  writeFileSync(join(s.inbox, 'random thing.bin'), 'EEE');
  writeFileSync(join(s.inbox, 'estate agent hook notes.md'), 'FFF');
  s.plan = join(s.root, 'plan.json');
  return s;
}

test('auto-file plan: lanes, work routed to work lane, patient skipped, unclear left in place, nothing moved', () => {
  const s = inboxSetup();
  const r = cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const by = n => plan.entries.find(e => e.from.endsWith(n));
  assert.equal(by('banana bread recipe.pdf').action, 'move');
  assert.equal(by('banana bread recipe.pdf').lane, 'personal');
  assert.equal(by('estate agent hook notes.md').lane, 'system');
  assert.equal(by('MRN list.txt').action, 'skip'); assert.equal(by('MRN list.txt').reason, 'possible patient detail');
  assert.equal(by('random thing.bin').action, 'leave');
  const wa = by('WA Health roster.pdf'); assert.equal(wa.action, 'move'); assert.equal(wa.lane, 'work'); assert.equal(wa.noIndex, true);
  assert.ok(wa.to.startsWith(s.lanes.work));
  assert.equal(readdirSync(s.inbox).length, 6);
  for (const e of plan.entries) assert.ok('size' in e && 'mtimeMs' in e);
});

test('auto-file apply needs a plan only, moves with an undo journal, and undo restores', () => {
  const s = inboxSetup();
  assert.equal(cli(AUTO, ['--apply', '--inbox', s.inbox], s.env).status, 2);
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const r = cli(AUTO, ['--apply', '--plan', s.plan], s.env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(s.inbox, 'banana bread recipe.pdf')));
  assert.ok(existsSync(join(s.inbox, 'random thing.bin')) && existsSync(join(s.inbox, 'MRN list.txt')));
  const journal = `${s.plan}.undo.jsonl`;
  assert.match(readFileSync(journal, 'utf8'), /"status":"intent"/);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  for (const e of planned) assert.ok(existsSync(e.to));
  const sfa = join(here, '..', 'file-tidy', 'safe-file-action.mjs');
  const u = spawnSync(process.execPath, [sfa, 'undo', journal, '--apply'], { env: s.env, encoding: 'utf8' });
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.ok(existsSync(join(s.inbox, 'banana bread recipe.pdf')));
  for (const e of planned) assert.ok(!existsSync(e.to));
});

test('auto-file apply refuses a changed or missing source and moves nothing', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  writeFileSync(join(s.inbox, 'banana bread recipe.pdf'), 'AAA-changed');
  const r = cli(AUTO, ['--apply', '--plan', s.plan], s.env);
  assert.equal(r.status, 1); assert.match(r.stderr, /source-changed/);
  assert.equal(readdirSync(join(s.lanes.personal)).length, 0);
  assert.ok(existsSync(join(s.inbox, 'estate agent hook notes.md')));
  // same size but different mtime also counts as changed
  writeFileSync(join(s.inbox, 'banana bread recipe.pdf'), 'AAA');
  utimesSync(join(s.inbox, 'banana bread recipe.pdf'), new Date(2020, 0, 1), new Date(2020, 0, 1));
  assert.equal(cli(AUTO, ['--apply', '--plan', s.plan], s.env).status, 1);
  // missing
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8')); plan.entries.find(e => e.action === 'move').from = join(s.inbox, 'nope.pdf'); writeFileSync(s.plan, JSON.stringify(plan));
  const m = cli(AUTO, ['--apply', '--plan', s.plan], s.env);
  assert.equal(m.status, 1); assert.match(m.stderr, /source-missing/);
});

test('auto-file apply refuses an existing target and a hand-edited lane', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const mv = plan.entries.find(e => e.from.endsWith('banana bread recipe.pdf'));
  mkdirSync(dirname(mv.to), { recursive: true }); writeFileSync(mv.to, 'already here');
  assert.match(cli(AUTO, ['--apply', '--plan', s.plan], s.env).stderr, /target-exists/);
  assert.equal(readFileSync(mv.to, 'utf8'), 'already here');
  // tamper: send the WA Health file to the personal lane
  const wa = plan.entries.find(e => e.from.endsWith('WA Health roster.pdf'));
  wa.lane = 'personal'; wa.to = join(s.lanes.personal, 'Inbox', 'x.pdf'); 
  plan.entries = [wa]; writeFileSync(s.plan, JSON.stringify(plan));
  assert.match(cli(AUTO, ['--apply', '--plan', s.plan], s.env).stderr, /lane-changed-on-recheck/);
  assert.ok(existsSync(wa.from));
});
