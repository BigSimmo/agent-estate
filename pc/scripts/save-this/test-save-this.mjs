// Tests for "save this" and auto-file. Temp dirs and made-up names only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applySave } from './save-this.mjs';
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
  const src = join(root, 'src.txt'); writeFileSync(src, 'PDFDATA');
  const args = ['--title', 'Roster', '--file', src, '--lane', 'work', '--tags', 'rota', '--apply', '--json'];
  const a = JSON.parse(cli(SAVE, args, env).stdout);
  const b = JSON.parse(cli(SAVE, args, env).stdout);
  assert.ok(a.created.startsWith(lanes.work) && a.created.endsWith('.txt'));
  assert.match(b.created, / \(2\)\.txt$/);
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
  writeFileSync(join(s.inbox, 'banana bread recipe.txt'), 'AAA');
  writeFileSync(join(s.inbox, 'WA Health roster.txt'), 'BBB');
  writeFileSync(join(s.inbox, 'patient: someone.txt'.replace(':', '')), 'CCC'); // name has no marker once ':' is removed
  writeFileSync(join(s.inbox, 'MRN list.txt'), 'DDD');
  writeFileSync(join(s.inbox, 'random thing.txt'), 'EEE');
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
  assert.equal(by('banana bread recipe.txt').action, 'move');
  assert.equal(by('banana bread recipe.txt').lane, 'personal');
  assert.equal(by('estate agent hook notes.md').lane, 'system');
  assert.equal(by('MRN list.txt').action, 'skip'); assert.equal(by('MRN list.txt').reason, 'possible patient detail');
  assert.equal(by('random thing.txt').action, 'leave');
  const wa = by('WA Health roster.txt'); assert.equal(wa.action, 'move'); assert.equal(wa.lane, 'work'); assert.equal(wa.noIndex, true);
  assert.ok(wa.to.startsWith(s.lanes.work));
  assert.equal(readdirSync(s.inbox).length, 6);
  for (const e of plan.entries) assert.ok('size' in e && 'mtimeMs' in e);
});

test('auto-file apply needs a plan only, moves with an undo journal, and undo restores', () => {
  const s = inboxSetup();
  assert.equal(cli(AUTO, ['--apply', '--inbox', s.inbox], s.env).status, 2);
  assert.equal(cli(AUTO, ['--apply', '--plan', s.plan], s.env).status, 2); // --inbox is required again
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const r = cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(s.inbox, 'banana bread recipe.txt')));
  assert.ok(existsSync(join(s.inbox, 'random thing.txt')) && existsSync(join(s.inbox, 'MRN list.txt')));
  const journal = `${s.plan}.undo.jsonl`;
  assert.match(readFileSync(journal, 'utf8'), /"status":"intent"/);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  for (const e of planned) assert.ok(existsSync(e.to));
  assert.equal(cli(AUTO, ['--undo', journal, '--config', s.cfg, '--apply'], s.env).status, 2); // --inbox required for undo
  const u = cli(AUTO, ['--undo', journal, '--config', s.cfg, '--inbox', s.inbox, '--apply'], s.env);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.ok(existsSync(join(s.inbox, 'banana bread recipe.txt')));
  for (const e of planned) assert.ok(!existsSync(e.to));
});

test('auto-file apply refuses a changed or missing source and moves nothing', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  writeFileSync(join(s.inbox, 'banana bread recipe.txt'), 'AAA-changed');
  const r = cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env);
  assert.equal(r.status, 1); assert.match(r.stderr, /source-changed/);
  assert.equal(readdirSync(join(s.lanes.personal)).length, 0);
  assert.ok(existsSync(join(s.inbox, 'estate agent hook notes.md')));
  // same size but different mtime also counts as changed
  writeFileSync(join(s.inbox, 'banana bread recipe.txt'), 'AAA');
  utimesSync(join(s.inbox, 'banana bread recipe.txt'), new Date(2020, 0, 1), new Date(2020, 0, 1));
  assert.equal(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env).status, 1);
  // missing
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8')); plan.entries.find(e => e.action === 'move').from = join(s.inbox, 'nope.txt'); writeFileSync(s.plan, JSON.stringify(plan));
  const m = cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env);
  assert.equal(m.status, 1); assert.match(m.stderr, /source-missing/);
});

test('auto-file apply refuses an existing target and a hand-edited lane', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const mv = plan.entries.find(e => e.from.endsWith('banana bread recipe.txt'));
  mkdirSync(dirname(mv.to), { recursive: true }); writeFileSync(mv.to, 'already here');
  assert.match(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env).stderr, /target-exists/);
  assert.equal(readFileSync(mv.to, 'utf8'), 'already here');
  // tamper: send the WA Health file to the personal lane
  const wa = plan.entries.find(e => e.from.endsWith('WA Health roster.txt'));
  wa.lane = 'personal'; wa.to = join(s.lanes.personal, 'Inbox', 'x.txt'); 
  plan.entries = [wa]; writeFileSync(s.plan, JSON.stringify(plan));
  assert.match(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', s.inbox], s.env).stderr, /lane-changed-on-recheck/);
  assert.ok(existsSync(wa.from));
});

const applyArgs = s => ['--apply', '--plan', s.plan, '--inbox', s.inbox];
const rewrite = (s, fn) => { const plan = JSON.parse(readFileSync(s.plan, 'utf8')); fn(plan); writeFileSync(s.plan, JSON.stringify(plan)); return plan; };
const refusedWith = (r, re) => { assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, re); };

test('auto-file apply: from inside a lane root with an innocent name is refused', () => {
  const s = inboxSetup(); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const sneaky = join(s.lanes.work, 'Inbox', 'holiday.txt'); mkdirSync(dirname(sneaky), { recursive: true }); writeFileSync(sneaky, 'W');
  const st = JSON.parse(cli(AUTO, ['--inbox', s.inbox], s.env).stdout);
  rewrite(s, p => { const e = p.entries.find(x => x.action === 'move'); Object.assign(e, { from: sneaky, to: join(s.lanes.personal, 'Inbox', '2026-03-05 holiday.txt'), lane: 'personal', size: 1, mtimeMs: statSync(sneaky).mtimeMs }); p.entries = [e]; });
  refusedWith(cli(AUTO, applyArgs(s), s.env), /source-not-in-inbox/);
  assert.ok(existsSync(sneaky)); assert.ok(st.entries.length);
});

test('auto-file apply: from outside the inbox, inbox mismatch and inbox inside a lane root are refused', () => {
  const s = inboxSetup(); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const other = join(s.root, 'elsewhere'); mkdirSync(other); writeFileSync(join(other, 'banana bread recipe.txt'), 'AAA');
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  rewrite(s, p => { const e = p.entries.find(x => x.action === 'move'); e.from = join(other, 'banana bread recipe.txt'); });
  refusedWith(cli(AUTO, applyArgs(s), s.env), /source-not-in-inbox/);
  writeFileSync(s.plan, JSON.stringify(plan));
  refusedWith(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', other], s.env), /inbox-mismatch/);
  // inbox inside (and equal to) a lane root
  const inLane = join(s.lanes.work, 'Inbox'); mkdirSync(inLane, { recursive: true }); writeFileSync(join(inLane, 'banana bread recipe.txt'), 'AAA');
  const st = statSync(join(inLane, 'banana bread recipe.txt'));
  const e0 = plan.entries.find(x => x.action === 'move');
  for (const box of [inLane, s.lanes.work]) {
    writeFileSync(s.plan, JSON.stringify({ ...plan, inbox: box, entries: [{ ...e0, from: join(box, 'banana bread recipe.txt'), size: st.size, mtimeMs: st.mtimeMs }] }));
    if (box === s.lanes.work) { mkdirSync(box, { recursive: true }); writeFileSync(join(box, 'banana bread recipe.txt'), 'AAA'); }
    refusedWith(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', box], s.env), /inbox-inside-lane-root/);
  }
});

test('auto-file apply: a symlink or directory in place of a file is refused', () => {
  const s = inboxSetup(); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const real = join(s.root, 'real.txt'); writeFileSync(real, 'AAA');
  const link = join(s.inbox, 'link.txt'); symlinkSync(real, link);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const e0 = plan.entries.find(x => x.action === 'move' && x.lane === 'personal');
  writeFileSync(s.plan, JSON.stringify({ ...plan, entries: [{ ...e0, from: link, to: join(s.lanes.personal, 'Inbox', '2026-03-05 link.txt'), size: 3, mtimeMs: statSync(link).mtimeMs }] }));
  refusedWith(cli(AUTO, applyArgs(s), s.env), /source-not-regular-file/);
  const dir = join(s.inbox, 'adir'); mkdirSync(dir);
  writeFileSync(s.plan, JSON.stringify({ ...plan, entries: [{ ...e0, from: dir, to: join(s.lanes.personal, 'Inbox', '2026-03-05 adir'), size: statSync(dir).size, mtimeMs: statSync(dir).mtimeMs }] }));
  refusedWith(cli(AUTO, applyArgs(s), s.env), /source-not-regular-file/);
  assert.ok(existsSync(real));
});

test('auto-file apply: a tampered target is refused, a collision suffix is allowed', () => {
  const s = inboxSetup(); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const e0 = plan.entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  for (const to of [join(s.lanes.personal, 'Inbox', 'renamed.txt'), join(s.lanes.personal, 'Other', e0.name), join(s.lanes.work, 'Inbox', e0.name)]) {
    writeFileSync(s.plan, JSON.stringify({ ...plan, entries: [{ ...e0, to }] }));
    refusedWith(cli(AUTO, applyArgs(s), s.env), /target-mismatch|target-outside-lane-root/);
  }
  writeFileSync(s.plan, JSON.stringify({ ...plan, entries: [{ ...e0, to: e0.to.replace('.txt', ' (2).txt') }] }));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  assert.ok(existsSync(e0.to.replace('.txt', ' (2).txt')));
});

test('work detection is separator tolerant and fails closed', () => {
  for (const item of [{ title: 'WA-Health roster travel' }, { title: 'WA_Health recipe' }, { title: 'x', source: 'WA-Health' }, { title: 'x', tags: ['wa health'] }, { title: 'x', text: 'from my WA Health email' }, { title: 'x', file: 'WA-Health roster travel.txt' }, { title: 'x', source: 'DoHWA' }]) {
    assert.equal(decideLane(item).lane, 'work', JSON.stringify(item));
  }
  for (const item of [{ title: 'x', tags: ['wa health'] }, { title: 'x', text: 'from my WA Health email' }, { title: 'WA-Health trip', source: 'WAHealth' }]) {
    assert.throws(() => decideLane({ ...item, laneHint: 'personal' }), e => e instanceof SaveRefusal && e.code === 'work-to-non-work-lane');
  }
  assert.equal(decideLane({ title: 'Banana bread recipe' }).lane, 'personal');
});

test('auto-file: a text file named WA-Health roster travel.txt goes to the work lane, never personal', () => {
  const s = setup(); s.inbox = join(s.root, 'inbox'); mkdirSync(s.inbox); s.plan = join(s.root, 'plan.json');
  writeFileSync(join(s.inbox, 'WA-Health roster travel.txt'), 'X');
  assert.equal(cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env).status, 0);
  const e = JSON.parse(readFileSync(s.plan, 'utf8')).entries[0];
  assert.deepEqual([e.action, e.lane], ['move', 'work']); assert.ok(e.to.startsWith(s.lanes.work));
  const r = cli(AUTO, applyArgs(s), s.env); assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(e.to)); assert.equal(readdirSync(s.lanes.personal).length, 0);
  const c = cli(SAVE, ['--title', 'x', '--file', join(s.root, 'none')], s.env); assert.equal(c.status, 2);
});

test('patient markers: underscore forms refuse, look-alikes do not', () => {
  for (const item of [{ title: 'DOB_list travel' }, { title: 'mrn_123 travel' }, { title: 'x', file: 'patient_notes.txt' }, { title: 'x', tags: ['UMRN'] }, { title: 'x', source: 'patient: made up' }, { title: 'x', text: 'patient record' }, { title: 'date_of_birth list' }, { title: 'date-of-birth list' }, { title: 'MRN123456 scan' }, { title: 'UMRN123' }, { title: 'DOB19900101' }, { title: 'D.O.B list' }, { title: 'x', file: 'M.R.N.txt' }]) {
    assert.equal(planSave(item, null, clock).refused, true, JSON.stringify(item));
  }
  for (const t of ['dobson recipe', 'admiration', 'Banana bread recipe', 'wardrobe dobby', 'random notes']) assert.equal(planSave({ title: t }, null, clock).refused, false, t);
});

test('laneHint is trimmed before lowercasing (lib and CLI)', () => {
  assert.equal(decideLane({ title: 'x', laneHint: ' Work ' }).lane, 'work');
  assert.equal(decideLane({ title: 'x', laneHint: ' System\t' }).lane, 'system');
  assert.throws(() => decideLane({ title: 'x', source: 'WA Health', laneHint: ' Personal ' }), SaveRefusal);
  const s = setup();
  const r = cli(SAVE, ['--title', 'Roster', '--text', 't', '--lane', ' Work ', '--json'], s.env);
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).lane, 'work');
});

test('auto-file apply: a symlinked inbox pointing into a lane root is refused', () => {
  const s = inboxSetup();
  const realBox = join(s.lanes.work, 'Inbox'); mkdirSync(realBox, { recursive: true }); writeFileSync(join(realBox, 'banana bread recipe.txt'), 'AAA');
  const linked = join(s.root, 'linked-inbox'); symlinkSync(realBox, linked);
  cli(AUTO, ['--inbox', linked, '--out', s.plan], s.env);
  refusedWith(cli(AUTO, ['--apply', '--plan', s.plan, '--inbox', linked], s.env), /inbox-inside-lane-root/);
  assert.ok(existsSync(join(realBox, 'banana bread recipe.txt')));
});

test('auto-file apply: a target folder that links outside the lane root is refused', () => {
  const s = inboxSetup(); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const e = plan.entries.find(x => x.action === 'move' && x.lane === 'personal');
  const outside = join(s.root, 'outside'); mkdirSync(outside);
  const folder = dirname(e.to); mkdirSync(dirname(folder), { recursive: true }); symlinkSync(outside, folder);
  refusedWith(cli(AUTO, applyArgs(s), s.env), /target-outside-lane-root/);
  assert.equal(readdirSync(outside).length, 0);
});

// ---- patient detail in file contents, and sidecars from auto-file apply ----
const files = (...dirs) => dirs.flatMap(d => (existsSync(d) ? readdirSync(d, { recursive: true }) : []));

test('save-this --file: text content with a patient marker is refused even with an innocent title; nothing written', () => {
  const { root, lanes, env } = setup();
  const src = join(root, 'plain.txt'); writeFileSync(src, 'lunch plan\nMRN 000000\n');
  for (const extra of [[], ['--apply']]) {
    const r = cli(SAVE, ['--title', 'Lunch plan', '--file', src, ...extra], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /possible patient detail/);
    assert.ok(!(r.stdout + r.stderr).includes('000000') && !(r.stdout + r.stderr).includes('lunch plan'));
  }
  for (const l of Object.values(lanes)) assert.equal(files(l).length, 0);
});

test('save-this --file: clean text saves; uncheckable types refused in every lane, work included; too-large text refused', () => {
  const { root, lanes, env } = setup();
  const ok = join(root, 'ok.txt'); writeFileSync(ok, 'banana bread notes');
  const a = cli(SAVE, ['--title', 'Banana bread recipe', '--file', ok, '--apply', '--json'], env);
  assert.equal(a.status, 0, a.stderr);
  assert.ok(existsSync(JSON.parse(a.stdout).created));
  const pdf = join(root, 'x.pdf'); writeFileSync(pdf, 'PDFDATA');
  const before = files(lanes.personal).length;
  const p = cli(SAVE, ['--title', 'Banana bread recipe', '--file', pdf, '--apply'], env);
  assert.equal(p.status, 1); assert.match(p.stderr, /contents cannot be checked for patient detail; save it by hand/);
  assert.equal(files(lanes.personal).length, before);
  const w = cli(SAVE, ['--title', 'Roster', '--file', pdf, '--lane', 'work', '--apply', '--json'], env);
  assert.equal(w.status, 1); assert.match(w.stderr, /contents cannot be checked for patient detail; save it by hand/);
  assert.equal(files(lanes.work).length, 0);
  const big = join(root, 'big.csv'); writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1, 97));
  const b = cli(SAVE, ['--title', 'Big', '--file', big, '--lane', 'work', '--apply'], env);
  assert.equal(b.status, 1); assert.match(b.stderr, /too large/);
});

test('auto-file: a text file whose content has a patient marker is skipped at plan time and refused at apply time', () => {
  const s = inboxSetup();
  writeFileSync(join(s.inbox, 'lunch ideas recipe.txt'), 'DOB 01/01/1990');
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const e = plan.entries.find(x => x.from.endsWith('lunch ideas recipe.txt'));
  assert.deepEqual([e.action, e.reason], ['skip', 'possible patient detail']);
  // hand-edit the plan to move it anyway: the apply-time content check refuses everything
  const ban = plan.entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  const st = statSync(e.from);
  // with the real hash, so the hash check passes and the content re-check is what refuses
  const realSha = createHash('sha256').update(readFileSync(e.from)).digest('hex');
  plan.entries = [{ ...ban, from: e.from, size: st.size, mtimeMs: st.mtimeMs, sha256: realSha, to: join(dirname(ban.to), '2026-03-05 lunch ideas recipe.txt') }];
  writeFileSync(s.plan, JSON.stringify(plan));
  refusedWith(cli(AUTO, applyArgs(s), s.env), /patient-detail-on-recheck/);
  assert.ok(existsSync(e.from));
});

test('auto-file apply writes tags sidecars (noIndex true for WA Health); undo removes them and restores files', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  const r = cli(AUTO, applyArgs(s), s.env);
  assert.equal(r.status, 0, r.stderr);
  const wa = planned.find(e => e.from.endsWith('WA Health roster.txt'));
  assert.deepEqual(JSON.parse(readFileSync(`${wa.to}.tags.json`, 'utf8')), { tags: wa.tags, lane: 'work', noIndex: true });
  const ban = planned.find(e => e.from.endsWith('banana bread recipe.txt'));
  assert.equal(JSON.parse(readFileSync(`${ban.to}.tags.json`, 'utf8')).noIndex, false);
  const journal = `${s.plan}.undo.jsonl`;
  assert.ok(!existsSync(`${journal}.sidecars.json`)); // sidecar digests live in the journal itself now
  assert.match(readFileSync(journal, 'utf8'), /"sidecarSha256":"[0-9a-f]{64}"/);
  // a sidecar edited since apply is left alone
  writeFileSync(`${ban.to}.tags.json`, '{"edited":true}');
  const cfgArg = ['--config', s.cfg, '--inbox', s.inbox];
  const dry = cli(AUTO, ['--undo', journal, ...cfgArg], s.env);
  assert.equal(dry.status, 0, dry.stderr); assert.ok(existsSync(`${wa.to}.tags.json`) && existsSync(wa.to));
  const u = cli(AUTO, ['--undo', journal, '--apply', ...cfgArg], s.env);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.ok(!existsSync(`${wa.to}.tags.json`));
  for (const e of planned) { assert.ok(!existsSync(e.to)); assert.ok(existsSync(e.from)); }
  assert.equal(readFileSync(`${ban.to}.tags.json`, 'utf8'), '{"edited":true}');
  for (const e of planned.filter(x => x !== ban)) assert.ok(!existsSync(`${e.to}.tags.json`));
});

test('auto-file apply: an existing sidecar blocks the whole plan before any move', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  const wa = planned.find(e => e.from.endsWith('WA Health roster.txt'));
  mkdirSync(dirname(wa.to), { recursive: true }); writeFileSync(`${wa.to}.tags.json`, 'mine');
  refusedWith(cli(AUTO, applyArgs(s), s.env), /sidecar-exists/);
  for (const e of planned) assert.ok(existsSync(e.from) && !existsSync(e.to));
  assert.equal(readFileSync(`${wa.to}.tags.json`, 'utf8'), 'mine');
  // a fresh plan avoids the clash by choosing a " (2)" name
  unlinkSync(s.plan); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env); // plans are create-only
  assert.match(JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(e => e.from.endsWith('WA Health roster.txt')).to, / \(2\)\.txt$/);
});

test('UTF-16 text (with byte-order mark) is decoded and checked; unreadable text is never filed by name', () => {
  const { root, lanes, env } = setup();
  const le = join(root, 'holiday trip.txt');
  writeFileSync(le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Patient: made up\n', 'utf16le')]));
  const r = cli(SAVE, ['--title', 'Holiday trip', '--file', le], env);
  assert.equal(r.status, 1); assert.match(r.stderr, /possible patient detail/);
  const be = join(root, 'big endian.txt'); const b = Buffer.from('MRN 000000\n', 'utf16le'); b.swap16();
  writeFileSync(be, Buffer.concat([Buffer.from([0xfe, 0xff]), b]));
  assert.match(cli(SAVE, ['--title', 'Notes', '--file', be], env).stderr, /possible patient detail/);
  const clean = join(root, 'clean16.txt'); writeFileSync(clean, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('banana bread\n', 'utf16le')]));
  assert.equal(cli(SAVE, ['--title', 'Banana bread recipe', '--file', clean], env).status, 0);
  const u32 = join(root, 'thirty two.txt'); const b32 = Buffer.alloc(4 * 'Patient: made up'.length);
  [...'Patient: made up'].forEach((c, i) => b32.writeUInt32LE(c.charCodeAt(0), i * 4));
  writeFileSync(u32, Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), b32]));
  assert.equal(cli(SAVE, ['--title', 'Holiday', '--file', u32], env).status, 1);
  for (const l of Object.values(lanes)) assert.equal(files(l).length, 0);
  // auto-file: UTF-16 patient text skipped; NUL text without a mark skipped as unreadable, never moved by name
  const s = inboxSetup();
  writeFileSync(join(s.inbox, 'holiday trip.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Patient: made up\n', 'utf16le')]));
  writeFileSync(join(s.inbox, 'travel notes.txt'), Buffer.from('Patient: made up\n', 'utf16le'));
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ents = JSON.parse(readFileSync(s.plan, 'utf8')).entries;
  assert.equal(ents.find(e => e.from.endsWith('holiday trip.txt')).action, 'skip');
  const nul = ents.find(e => e.from.endsWith('travel notes.txt'));
  assert.equal(nul.action, 'skip'); assert.match(nul.reason, /could not be read/);
});

test('auto-file undo: a published copy edited since apply is refused on undo and its sidecar kept; a malformed journal is refused, not thrown', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const journal = `${s.plan}.undo.jsonl`;
  const ban = planned.find(e => e.from.endsWith('banana bread recipe.txt'));
  writeFileSync(ban.to, 'changed since move');
  const cfgArg = ['--config', s.cfg, '--inbox', s.inbox];
  const u = cli(AUTO, ['--undo', journal, '--apply', ...cfgArg], s.env);
  assert.equal(u.status, 1, u.stdout + u.stderr);
  const out = JSON.parse(u.stdout.split('\n')[0]);
  const refused = out.results.filter(r => r.status === 'refused');
  assert.equal(refused.length, 1); assert.equal(refused[0].reason, 'target-changed');
  assert.equal(readFileSync(ban.to, 'utf8'), 'changed since move');
  assert.ok(existsSync(`${ban.to}.tags.json`)); assert.ok(!existsSync(ban.from));
  for (const e of planned.filter(x => x !== ban)) { assert.ok(!existsSync(e.to)); assert.ok(existsSync(e.from)); }
  // malformed journal records: refused (exit 1), never a crash
  const lines = readFileSync(journal, 'utf8').split('\n').filter(Boolean);
  const bad = join(s.root, 'bad.jsonl');
  writeFileSync(bad, [...lines, 'null', JSON.stringify({ seq: 99, status: 'intent', from: ban.from, to: 5, sha256: 'x' })].join('\n') + '\n');
  const r = cli(AUTO, ['--undo', bad, ...cfgArg], s.env);
  assert.ok(!/TypeError|at .*\.mjs/.test(r.stderr), r.stderr);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const res = JSON.parse(r.stdout.split('\n')[0]).results;
  assert.equal(res.find(x => x.seq === 99).reason, 'bad-entry');
  assert.equal(res.find(x => x.seq === 99).status, 'refused');
  // an unparseable journal is refused outright
  const junk = join(s.root, 'junk.jsonl'); writeFileSync(junk, '{not json\n');
  refusedWith(cli(AUTO, ['--undo', junk, ...cfgArg], s.env), /journal-unreadable/);
});

test('auto-file undo: a lanes config whose roots do not contain the target is refused and nothing moves back', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  const cfg = JSON.parse(readFileSync(s.cfg, 'utf8'));
  for (const l of Object.keys(cfg.lanes)) cfg.lanes[l] = join(s.root, 'somewhere-else', l);
  writeFileSync(s.cfg, JSON.stringify(cfg));
  const r = cli(AUTO, ['--undo', `${s.plan}.undo.jsonl`, '--config', s.cfg, '--inbox', s.inbox, '--apply'], s.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const res = JSON.parse(r.stdout.split('\n')[0]).results;
  assert.equal(res.length, planned.length);
  for (const x of res) { assert.equal(x.status, 'refused'); assert.equal(x.reason, 'target-outside-lane-roots'); }
  for (const e of planned) { assert.ok(existsSync(e.to)); assert.ok(!existsSync(e.from)); }
});

test('auto-file apply: published bytes equal the screened bytes; a source changed after planning is refused before anything is published', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const planned = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  const hashes = planned.map(e => [e.to, e.sha256]);
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  for (const [to, h] of hashes) assert.equal(createHash('sha256').update(readFileSync(to)).digest('hex'), h);
  // second case: fresh inbox, one source rewritten (different size) after planning
  const t = inboxSetup();
  cli(AUTO, ['--inbox', t.inbox, '--out', t.plan], t.env);
  const tp = JSON.parse(readFileSync(t.plan, 'utf8')).entries.filter(e => e.action === 'move');
  const ban = tp.find(e => e.from.endsWith('banana bread recipe.txt'));
  writeFileSync(ban.from, 'something else entirely');
  const plan = JSON.parse(readFileSync(t.plan, 'utf8'));
  for (const x of plan.entries) if (x.from === ban.from) { x.size = statSync(ban.from).size; x.mtimeMs = statSync(ban.from).mtimeMs; }
  writeFileSync(t.plan, JSON.stringify(plan));
  refusedWith(cli(AUTO, applyArgs(t), t.env), /source-content-changed/);
  for (const e of tp) assert.ok(!existsSync(e.to) && existsSync(e.from));
  assert.deepEqual(files(...Object.values(t.lanes)), []);
  const j = `${t.plan}.undo.jsonl`;
  assert.ok(!existsSync(j) || !/"status":"done"/.test(readFileSync(j, 'utf8')));
});

test('auto-file apply: an existing journal is refused and the first apply stays in place', () => {
  const s = inboxSetup();
  const journal = join(s.root, 'one.jsonl');
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const first = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  assert.equal(cli(AUTO, [...applyArgs(s), '--journal', journal], s.env).status, 0);
  const before = readFileSync(journal, 'utf8');
  writeFileSync(join(s.inbox, 'sourdough recipe.txt'), 'GGG');
  unlinkSync(s.plan); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env); // plans are create-only
  const second = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  assert.ok(second.length >= 1);
  refusedWith(cli(AUTO, [...applyArgs(s), '--journal', journal], s.env), /journal-exists/);
  assert.equal(readFileSync(journal, 'utf8'), before);
  for (const e of first) assert.ok(existsSync(e.to) && existsSync(`${e.to}.tags.json`) && !existsSync(e.from));
  for (const e of second) assert.ok(existsSync(e.from) && !existsSync(e.to));
});

test('auto-file apply: a refused second apply with a fresh journal leaves the first apply in place', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const first = JSON.parse(readFileSync(s.plan, 'utf8')).entries.filter(e => e.action === 'move');
  assert.equal(cli(AUTO, [...applyArgs(s), '--journal', join(s.root, 'a.jsonl')], s.env).status, 0);
  writeFileSync(join(s.inbox, 'sourdough recipe.txt'), 'GGG');
  unlinkSync(s.plan); cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env); // plans are create-only
  const plan = rewrite(s, p => { p.entries.find(e => e.action === 'move' && e.from.endsWith('sourdough recipe.txt')).lane = 'work'; });
  const src = plan.entries.find(e => e.from.endsWith('sourdough recipe.txt')).from;
  const r = cli(AUTO, [...applyArgs(s), '--journal', join(s.root, 'b.jsonl')], s.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(existsSync(src));
  for (const e of first) assert.ok(existsSync(e.to) && existsSync(`${e.to}.tags.json`) && !existsSync(e.from));
});

test('auto-file plan skips a benign-named opaque file; apply refuses a hand-edited plan that moves it', () => {
  const s = setup(); s.inbox = join(s.root, 'inbox'); mkdirSync(s.inbox); s.plan = join(s.root, 'plan.json');
  const f = join(s.inbox, 'holiday photos.pdf');
  writeFileSync(f, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x01, 0x02]));
  writeFileSync(join(s.inbox, 'banana bread recipe.txt'), 'AAA');
  assert.equal(cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env).status, 0);
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  const e = plan.entries.find(x => x.from.endsWith('holiday photos.pdf'));
  assert.deepEqual([e.action, e.reason], ['skip', 'contents cannot be checked for patient detail; file it by hand']);
  const ok = plan.entries.find(x => x.from.endsWith('banana bread recipe.txt')); assert.equal(ok.action, 'move');
  // hand-edit the plan to mark the opaque file 'move'
  const st = statSync(f);
  plan.entries = [{ ...ok, from: f, size: st.size, mtimeMs: st.mtimeMs, name: '2026-03-05 holiday photos.pdf', to: join(dirname(ok.to), '2026-03-05 holiday photos.pdf') }];
  writeFileSync(s.plan, JSON.stringify(plan));
  refusedWith(cli(AUTO, applyArgs(s), s.env), /contents-not-checkable/);
  assert.ok(existsSync(f)); assert.equal(files(s.lanes.personal, s.lanes.work, s.lanes.projects, s.lanes.system).length, 0);
});

test('save-this --file: an opaque file with --lane work is refused and nothing is written', () => {
  const { root, lanes, env } = setup();
  const img = join(root, 'scan.png'); writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  for (const extra of [[], ['--apply']]) {
    const r = cli(SAVE, ['--title', 'Roster', '--file', img, '--lane', 'work', ...extra], env);
    assert.equal(r.status, 1); assert.match(r.stderr, /contents cannot be checked for patient detail; save it by hand/);
  }
  for (const l of Object.values(lanes)) assert.equal(files(l).length, 0);
});

test('strict decoding: malformed UTF-8 (no NUL) is refused by save-this and skipped by auto-file', () => {
  const { root, lanes, env } = setup();
  const bad = join(root, 'notes.txt'); writeFileSync(bad, Buffer.from([0x62, 0x61, 0x6e, 0xc3, 0x28, 0x61, 0xff, 0x6e]));
  const r = cli(SAVE, ['--title', 'Banana bread recipe', '--file', bad, '--apply'], env);
  assert.equal(r.status, 1); assert.match(r.stderr, /cannot be checked/);
  const bad16 = join(root, 'notes16.txt'); writeFileSync(bad16, Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x61, 0x00])); // lone surrogate
  assert.equal(cli(SAVE, ['--title', 'Banana bread recipe', '--file', bad16, '--apply'], env).status, 1);
  for (const l of Object.values(lanes)) assert.equal(readdirSync(l).length, 0);
  const s = inboxSetup();
  writeFileSync(join(s.inbox, 'banana muffin recipe.txt'), Buffer.from([0x61, 0xc3, 0x28]));
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const e = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana muffin recipe.txt'));
  assert.equal(e.action, 'skip');
});

test('auto-file apply: a same-size, same-mtime content change after planning is refused (hash bound)', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.match(ban.sha256, /^[0-9a-f]{64}$/);
  writeFileSync(ban.from, 'ZZZ');
  // simulate a rewrite that keeps size and mtime: put the new mtime into the plan so only the hash differs
  const plan = JSON.parse(readFileSync(s.plan, 'utf8'));
  for (const x of plan.entries) if (x.from === ban.from) x.mtimeMs = statSync(ban.from).mtimeMs;
  writeFileSync(s.plan, JSON.stringify(plan));
  refusedWith(cli(AUTO, applyArgs(s), s.env), /source-content-changed/);
  assert.ok(existsSync(ban.from)); assert.ok(!existsSync(ban.to));
});

test('save-this applySave writes only screened bytes: a file save without them is refused', () => {
  const { root, lanes } = setup();
  const src = join(root, 'a.txt'); writeFileSync(src, 'banana');
  const plan = planSave({ title: 'Banana bread recipe', ext: '.txt', file: 'a.txt' }, { lanes }, () => new Date('2026-03-05T01:00:00Z'));
  assert.throws(() => applySave(plan, { title: 'x', file: src, root: lanes.personal }), /screened-bytes-required/);
  assert.throws(() => applySave(plan, { title: 'x', file: src, bytes: Buffer.from('screened') }), /lane-root-required/);
  const out = applySave(plan, { title: 'x', file: src, bytes: Buffer.from('screened'), root: lanes.personal });
  assert.equal(readFileSync(out, 'utf8'), 'screened');
});

test('auto-file undo requires an explicit --config', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const journal = `${s.plan}.undo.jsonl`;
  const r = cli(AUTO, ['--undo', journal, '--inbox', s.inbox, '--apply'], s.env); // SAVE_THIS_CONFIG is set, but not enough
  assert.equal(r.status, 2); assert.match(r.stderr, /--config/);
});

test('auto-file undo never deletes artifacts the apply did not create (publish refused, identical bytes elsewhere)', () => {
  const s = inboxSetup();
  const to = join(s.lanes.personal, 'other filing.txt');
  writeFileSync(to, 'AAA'); writeFileSync(`${to}.tags.json`, '{}');
  const from = join(s.inbox, 'banana bread recipe.txt');
  const shaOf = b => createHash('sha256').update(b).digest('hex');
  const journal = join(s.root, 'crafted.jsonl');
  writeFileSync(journal, [
    { seq: 0, status: 'intent', from, to, sha256: shaOf('AAA'), sidecar: `${to}.tags.json`, sidecarSha256: shaOf('{}') },
    { seq: 0, status: 'refused', reason: 'publish-failed:EEXIST' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const r = cli(AUTO, ['--undo', journal, '--config', s.cfg, '--inbox', s.inbox, '--apply'], s.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).results[0].reason, 'not-created-by-this-apply');
  assert.ok(existsSync(to)); assert.ok(existsSync(`${to}.tags.json`)); assert.ok(existsSync(from));
});

test('auto-file never deletes an inbox file: the source is archived under .filed, and a newer revision saved later survives undo', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const filed = join(s.inbox, '.filed'); assert.ok(existsSync(filed));
  const archiveDir = join(filed, readdirSync(filed)[0]);
  assert.ok(existsSync(join(archiveDir, 'banana bread recipe.txt')));
  writeFileSync(ban.from, 'NEWER REVISION'); // user saves a new copy at the old inbox path
  const undoArgs = ['--undo', `${s.plan}.undo.jsonl`, '--config', s.cfg, '--inbox', s.inbox, '--apply', '--json'];
  const u = cli(AUTO, undoArgs, s.env);
  assert.equal(u.status, 1, u.stderr); // pending: the inbox path is occupied
  const pend = JSON.parse(u.stdout).results.find(x => x.status === 'pending');
  assert.equal(pend.status, 'pending'); assert.match(pend.reason, /occupied/);
  assert.equal(readFileSync(ban.from, 'utf8'), 'NEWER REVISION');
  assert.ok(existsSync(join(archiveDir, 'banana bread recipe.txt'))); // original kept, not deleted
  assert.ok(existsSync(ban.to)); // lane copy kept until the source is back
  // the user moves their new file away; the same undo now finishes (pending work stayed retryable)
  writeFileSync(join(s.root, 'newer.txt'), readFileSync(ban.from)); unlinkSync(ban.from);
  const u2 = cli(AUTO, undoArgs, s.env);
  assert.equal(u2.status, 0, u2.stderr);
  assert.equal(readFileSync(ban.from, 'utf8'), 'AAA');
  assert.ok(!existsSync(ban.to)); assert.ok(!existsSync(`${ban.to}.tags.json`));
  assert.ok(!existsSync(join(archiveDir, 'banana bread recipe.txt')));
  assert.ok(cli(AUTO, undoArgs, s.env).stdout.includes('already-undone'));
  // a second plan ignores the .filed folder
  cli(AUTO, ['--inbox', s.inbox, '--out', join(s.root, 'plan2.json')], s.env);
  assert.ok(!JSON.parse(readFileSync(join(s.root, 'plan2.json'), 'utf8')).entries.some(x => x.from.includes('.filed')));
});

test('auto-file apply refuses when <inbox>/.filed is a link to somewhere else; nothing is published or moved', () => {
  const s = inboxSetup();
  const outside = join(s.root, 'outside'); mkdirSync(outside);
  symlinkSync(outside, join(s.inbox, '.filed'), 'junction');
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  refusedWith(cli(AUTO, applyArgs(s), s.env), /archive-unavailable/);
  for (const l of Object.values(s.lanes)) assert.equal(readdirSync(l).length, 0);
  assert.equal(readdirSync(outside).length, 0);
  assert.ok(existsSync(join(s.inbox, 'banana bread recipe.txt')));
});

test('auto-file undo: a published copy removed before undo still restores the archived source and removes the owned sidecar', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  writeFileSync(`${ban.to}.bak`, ''); // unrelated file stays
  unlinkSync(ban.to); // sync or the user removed the copy
  const u = cli(AUTO, ['--undo', `${s.plan}.undo.jsonl`, '--config', s.cfg, '--inbox', s.inbox, '--apply'], s.env);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(readFileSync(ban.from, 'utf8'), 'AAA');
  assert.ok(!existsSync(`${ban.to}.tags.json`));
  const filed = join(s.inbox, '.filed');
  assert.equal(readdirSync(join(filed, readdirSync(filed)[0])).includes('banana bread recipe.txt'), false);
});

const inoStr = f => statSync(f, { bigint: true }).ino.toString();
const shaHex = b => createHash('sha256').update(b).digest('hex');
function craftedJournal(s, { archivedText, occupyInbox }) {
  const from = join(s.inbox, 'banana bread recipe.txt');
  const to = join(s.lanes.personal, '2026-03-05 banana bread recipe.txt');
  writeFileSync(to, 'SCREENED'); writeFileSync(`${to}.tags.json`, '{}');
  const lines = [
    { seq: 0, status: 'intent', from, to, sha256: shaHex('SCREENED'), sidecar: `${to}.tags.json`, sidecarSha256: shaHex('{}') },
    { seq: 0, status: 'sidecar-written', ino: inoStr(`${to}.tags.json`) },
    { seq: 0, status: 'published', ino: inoStr(to) },
  ];
  if (archivedText !== undefined) {
    const dir = join(s.inbox, '.filed', 'x'); mkdirSync(dir, { recursive: true });
    const archived = join(dir, 'banana bread recipe.txt'); writeFileSync(archived, archivedText);
    lines.push({ seq: 0, status: 'archived', archived, archivedIno: inoStr(archived), archivedSha256: shaHex(archivedText) });
  }
  lines.push({ seq: 0, status: 'done' });
  if (occupyInbox) writeFileSync(from, 'SOMETHING ELSE'); else unlinkSync(from);
  const journal = join(s.root, 'j.jsonl');
  writeFileSync(journal, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  return { from, to, journal };
}
const undoCli = (s, journal) => cli(AUTO, ['--undo', journal, '--config', s.cfg, '--inbox', s.inbox, '--apply', '--json'], s.env);

test('auto-file undo keeps the lane copy when the archived revision differs from what was screened', () => {
  const s = inboxSetup();
  const { from, to, journal } = craftedJournal(s, { archivedText: 'NEWER' });
  const r = undoCli(s, journal); assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(from, 'utf8'), 'NEWER');
  assert.equal(readFileSync(to, 'utf8'), 'SCREENED');
  assert.match(JSON.parse(r.stdout).results[0].copy, /only copy/);
  assert.ok(existsSync(`${to}.tags.json`));
});

test('auto-file undo keeps the lane copy when there is no archive and the inbox path is occupied', () => {
  const s = inboxSetup();
  const { from, to, journal } = craftedJournal(s, { occupyInbox: true });
  const r = undoCli(s, journal); assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).results[0].status, 'pending');
  assert.equal(readFileSync(from, 'utf8'), 'SOMETHING ELSE');
  assert.equal(readFileSync(to, 'utf8'), 'SCREENED');
  assert.ok(!readFileSync(journal, 'utf8').includes('"undone"')); // not recorded as finished
});

test('auto-file: replaying an old undo journal never removes a later filing (undone marker, then inode identity)', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const j1 = `${s.plan}.undo.jsonl`;
  assert.equal(undoCli(s, j1).status, 0);
  // file the same thing again with a fresh plan and journal: same path, same bytes, same tags
  const plan2 = join(s.root, 'plan2.json');
  cli(AUTO, ['--inbox', s.inbox, '--out', plan2], s.env);
  assert.equal(cli(AUTO, ['--apply', '--plan', plan2, '--inbox', s.inbox], s.env).status, 0);
  assert.ok(existsSync(ban.to));
  const replay = undoCli(s, j1);
  assert.ok(JSON.parse(replay.stdout).results.every(x => x.status === 'skipped'));
  assert.ok(existsSync(ban.to)); assert.ok(existsSync(`${ban.to}.tags.json`));
  // even with the 'undone' lines stripped, inode identity protects the later filing
  writeFileSync(j1, readFileSync(j1, 'utf8').split('\n').filter(l => !l.includes('"undone"')).join('\n'));
  undoCli(s, j1);
  assert.ok(existsSync(ban.to)); assert.ok(existsSync(`${ban.to}.tags.json`));
});

test('screen: rtf/html are refused; a marker split by markdown emphasis is still caught', () => {
  const { root, env } = setup();
  for (const ext of ['.rtf', '.html', '.xml']) {
    const f = join(root, `notes${ext}`); writeFileSync(f, 'banana');
    assert.equal(cli(SAVE, ['--title', 'Banana bread recipe', '--file', f], env).status, 1);
  }
  const md = join(root, 'notes.md'); writeFileSync(md, 'Contact M**R**N 12345');
  const r = cli(SAVE, ['--title', 'Banana bread recipe', '--file', md], env);
  assert.equal(r.status, 1); assert.doesNotMatch(r.stdout + r.stderr, /12345/);
});

// ---- Codex round 7 (PR 281 split-out) ----
import { publishExclusive, removeOwned, inoOf as inoOfLink } from './safe-write.mjs';

test('save-this: a lane Inbox that links outside the lane root is refused for text and file saves; nothing lands outside', () => {
  const s = setup();
  const elsewhere = join(s.root, 'elsewhere'); mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(s.lanes.work, 'Inbox'), 'junction');
  const t = cli(SAVE, ['--title', 'WA Health roster idea', '--text', 'rota thoughts', '--apply', '--json'], s.env);
  assert.equal(t.status, 1, t.stderr); assert.match(t.stdout, /outside-lane-root/);
  const src = join(s.root, 'n.txt'); writeFileSync(src, 'rota thoughts');
  const f = cli(SAVE, ['--title', 'WA Health roster idea', '--file', src, '--apply', '--json'], s.env);
  assert.equal(f.status, 1, f.stderr);
  assert.deepEqual(readdirSync(elsewhere), []);
  // a normal (unlinked) destination in another lane still saves
  assert.equal(cli(SAVE, ['--title', 'Banana bread recipe', '--text', 'flour', '--apply'], s.env).status, 0);
});

test('screen: markdown character references, JSON escapes and YAML escapes cannot hide a marker (both entry points)', () => {
  const s = setup();
  const cases = {
    'refs.md': 'Ward list &#77;&#x52;&#78; 123',
    'esc.json': '{"note": "\\u004dRN 123"}',
    'esc.yaml': 'note: "\\x4dRN 123"',
    'odd.md': 'see &zzfake; here',
    'bad.json': '{"note": ',
  };
  for (const [name, body] of Object.entries(cases)) {
    const src = join(s.root, name); writeFileSync(src, body);
    const r = cli(SAVE, ['--title', 'Banana bread recipe', '--file', src, '--apply'], s.env);
    assert.equal(r.status, 1, `${name}: ${r.stderr}`);
  }
  for (const l of Object.values(s.lanes)) assert.equal(readdirSync(l).length, 0);
  const ok = join(s.root, 'fine.md'); writeFileSync(ok, 'Fish &amp; chips &mdash; &#169; me');
  assert.equal(cli(SAVE, ['--title', 'Fish recipe', '--file', ok, '--apply'], s.env).status, 0);
  // auto-file plan skips the same files
  s.inbox = join(s.root, 'inbox'); mkdirSync(s.inbox);
  for (const [name, body] of Object.entries(cases)) writeFileSync(join(s.inbox, `recipe ${name}`), body);
  const plan = join(s.root, 'plan.json');
  cli(AUTO, ['--inbox', s.inbox, '--out', plan], s.env);
  const entries = JSON.parse(readFileSync(plan, 'utf8')).entries;
  assert.equal(entries.length, Object.keys(cases).length);
  assert.ok(entries.every(e => e.action === 'skip'), JSON.stringify(entries.map(e => [e.from, e.action])));
});

test('safe-write: ownership comes from the create handle; a failed write leaves no partial file and no staging file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const pub = publishExclusive(join(dir, 'a.txt'), 'hello', { root: dir });
  assert.equal(pub.ino, inoOfLink(join(dir, 'a.txt')));
  assert.throws(() => publishExclusive(join(dir, 'a.txt'), 'again', { root: dir }), e => e.code === 'EEXIST');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'hello');
  assert.throws(() => publishExclusive(join(dir, 'b.txt'), { not: 'bytes' }, { root: dir }));
  assert.deepEqual(readdirSync(dir), ['a.txt']);
  assert.throws(() => publishExclusive(join(dir, '..', 'c.txt'), 'x', { root: dir }), /outside-lane-root/);
});

test('safe-write: removeOwned never deletes a replacement it cannot prove it made', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const f = join(dir, 'x.txt'); writeFileSync(f, 'mine');
  const ino = inoOfLink(f);
  unlinkSync(f); writeFileSync(f, 'theirs'); // replaced after the check
  assert.equal(removeOwned(f, q => inoOfLink(q) === ino && readFileSync(q, 'utf8') === 'mine'), 'kept');
  assert.equal(readFileSync(f, 'utf8'), 'theirs');
  assert.deepEqual(readdirSync(dir), ['x.txt']);
  assert.equal(removeOwned(f, () => true), 'removed');
  assert.equal(removeOwned(f, () => true), 'gone');
});

test('auto-file undo: a replaced archive is not restored or deleted; the verified lane copy is restored instead', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const filed = join(s.inbox, '.filed'); const archived = join(filed, readdirSync(filed)[0], 'banana bread recipe.txt');
  unlinkSync(archived); writeFileSync(archived, 'SOMEONE ELSE'); // new inode at the archive path
  const r = undoCli(s, `${s.plan}.undo.jsonl`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(ban.from, 'utf8'), 'AAA');
  assert.equal(readFileSync(archived, 'utf8'), 'SOMEONE ELSE');
  assert.ok(!existsSync(ban.to)); assert.ok(!existsSync(`${ban.to}.tags.json`));
});

test('save-this --text is screened as rendered Markdown (emphasis and character references cannot hide a marker)', () => {
  const s = setup();
  for (const t of ['M**R**N 123', 'list &#77;&#82;&#78; 123', 'odd &zzfake; ref']) {
    const r = cli(SAVE, ['--title', 'recipe', '--text', t, '--apply'], s.env);
    assert.equal(r.status, 1, `${t}: ${r.stderr}`);
  }
  for (const l of Object.values(s.lanes)) assert.equal(readdirSync(l).length, 0);
  const ok = cli(SAVE, ['--title', 'Banana bread recipe', '--text', 'flour **and** sugar', '--apply', '--json'], s.env);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(readFileSync(JSON.parse(ok.stdout).created, 'utf8'), /flour \*\*and\*\* sugar/); // original text written
});

test('auto-file undo: a retry after an interrupted undo re-checks the inbox before removing any recovery copy', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const j = `${s.plan}.undo.jsonl`;
  const filed = join(s.inbox, '.filed'); const archived = join(filed, readdirSync(filed)[0], 'banana bread recipe.txt');
  // simulate a crash right after the restore was journalled, then the restored file is edited away
  writeFileSync(ban.from, 'AAA');
  writeFileSync(j, readFileSync(j, 'utf8') + JSON.stringify({ seq: ban.seq ?? 0, status: 'undo-restored', sha256: shaHex('AAA'), from: 'archive' }) + '\n');
  const seqOf = JSON.parse(readFileSync(j, 'utf8').split('\n')[0]).seq;
  writeFileSync(j, readFileSync(j, 'utf8').replace(/"seq":\d+,"status":"undo-restored"/, `"seq":${seqOf},"status":"undo-restored"`));
  writeFileSync(ban.from, 'EDITED BY SOMEONE');
  const r = undoCli(s, j);
  assert.equal(r.status, 1, r.stderr); // pending: inbox occupied by the edit, nothing removed
  assert.equal(readFileSync(ban.from, 'utf8'), 'EDITED BY SOMEONE');
  assert.ok(existsSync(ban.to)); assert.ok(existsSync(archived));
  // the file is removed instead: the retry restores again, then cleans up
  unlinkSync(ban.from);
  const r2 = undoCli(s, j);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(readFileSync(ban.from, 'utf8'), 'AAA');
  assert.ok(!existsSync(ban.to)); assert.ok(!existsSync(archived));
});

test('auto-file plan never overwrites an existing file at --out (document or earlier plan)', () => {
  const s = inboxSetup();
  const doc = join(s.inbox, 'random thing.txt');
  const r = cli(AUTO, ['--inbox', s.inbox, '--out', doc], s.env);
  assert.equal(r.status, 2); assert.match(r.stderr, /already exists/);
  assert.equal(readFileSync(doc, 'utf8'), 'EEE');
  assert.equal(cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env).status, 0);
  const first = readFileSync(s.plan, 'utf8');
  assert.equal(cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env).status, 2);
  assert.equal(readFileSync(s.plan, 'utf8'), first);
});

test('auto-file undo resumes when interrupted after restoring but before journalling the restore', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const filed = join(s.inbox, '.filed'); const archived = join(filed, readdirSync(filed)[0], 'banana bread recipe.txt');
  writeFileSync(ban.from, 'AAA'); // the restore landed; the journal line did not
  const r = undoCli(s, `${s.plan}.undo.jsonl`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(ban.from, 'utf8'), 'AAA');
  assert.ok(!existsSync(ban.to)); assert.ok(!existsSync(archived)); assert.ok(!existsSync(`${ban.to}.tags.json`));
});

test('safe-write: a folder without hard links and no safe move is refused, leaving no file and no staging file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const noLink = () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); };
  assert.throws(() => publishExclusive(join(dir, 'a.txt'), 'hello', { root: dir, link: noLink, move: null }), e => e.code === 'NO_HARDLINKS');
  assert.deepEqual(readdirSync(dir), []);
});

test('auto-file undo: an inbox link to the archive is not taken as a restore; both copies are kept and undo stays pending', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const filed = join(s.inbox, '.filed'); const archived = join(filed, readdirSync(filed)[0], 'banana bread recipe.txt');
  symlinkSync(archived, ban.from);
  const r = undoCli(s, `${s.plan}.undo.jsonl`);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).results.find(x => x.status === 'pending').status, 'pending');
  assert.equal(readFileSync(archived, 'utf8'), 'AAA');
  assert.equal(readFileSync(ban.to, 'utf8'), 'AAA');
  const recs = readFileSync(`${s.plan}.undo.jsonl`, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const seq = recs.find(x => x.status === 'intent' && x.from === ban.from).seq;
  assert.ok(!recs.some(x => x.seq === seq && x.status === 'undone'));
});

test('safe-write: a hard link refused with EISDIR (Google Drive G: on Windows) falls back to the no-overwrite move', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const eisdir = () => { throw Object.assign(new Error('illegal operation on a directory'), { code: 'EISDIR' }); };
  const move = (a, b) => { if (existsSync(b)) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); renameSync(a, b); };
  const t = join(dir, 'note.md');
  const r = publishExclusive(t, 'drive note', { root: dir, link: eisdir, move });
  assert.equal(r.path, t);
  assert.equal(readFileSync(t, 'utf8'), 'drive note');
  assert.deepEqual(readdirSync(dir), ['note.md']);
  assert.throws(() => publishExclusive(t, 'other', { root: dir, link: eisdir, move }), e => e.code === 'EEXIST');
  assert.equal(readFileSync(t, 'utf8'), 'drive note');
});

test('safe-write: without hard links, a no-overwrite move publishes atomically; a taken name is EEXIST; no staging left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const noLink = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  // stand-in for the Windows move: refuses an existing destination, otherwise renames
  const move = (a, b) => { if (existsSync(b)) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); renameSync(a, b); };
  const pub = publishExclusive(join(dir, 'a.txt'), 'hello', { root: dir, link: noLink, move });
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'hello');
  assert.equal(pub.ino, inoOfLink(join(dir, 'a.txt')));
  assert.throws(() => publishExclusive(join(dir, 'a.txt'), 'other', { root: dir, link: noLink, move }), e => e.code === 'EEXIST');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'hello');
  // a move that fails outright leaves nothing behind
  const broken = () => { throw Object.assign(new Error('boom'), { code: 'EMOVEFAILED' }); };
  assert.throws(() => publishExclusive(join(dir, 'b.txt'), 'x', { root: dir, link: noLink, move: broken }), /publish-failed/);
  // a move that landed but reported failure is recognised as published
  const landedThenFailed = (a, b) => { renameSync(a, b); throw Object.assign(new Error('killed'), { code: 'EMOVEFAILED' }); };
  publishExclusive(join(dir, 'c.txt'), 'late', { root: dir, link: noLink, move: landedThenFailed });
  assert.equal(readFileSync(join(dir, 'c.txt'), 'utf8'), 'late');
  assert.deepEqual(readdirSync(dir).sort(), ['a.txt', 'c.txt']);
  // a folder that does not keep file ids across the move: accepted only with the exact staged bytes
  const copyMove = (a, b) => { if (existsSync(b)) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); writeFileSync(b, readFileSync(a), { flag: 'wx' }); unlinkSync(a); };
  const p2 = publishExclusive(join(dir, 'd.txt'), 'new id', { root: dir, link: noLink, move: copyMove });
  assert.equal(p2.ino, inoOfLink(join(dir, 'd.txt')));
});

test('safe-write: the real Windows no-overwrite move (Windows only)', { skip: process.platform !== 'win32' }, async () => {
  const { noReplaceMove } = await import('./safe-write.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  writeFileSync(join(dir, "it's [a] $file.txt"), 'one'); writeFileSync(join(dir, 'b.txt'), 'two');
  noReplaceMove(join(dir, "it's [a] $file.txt"), join(dir, 'c d.txt'));
  assert.equal(readFileSync(join(dir, 'c d.txt'), 'utf8'), 'one');
  assert.throws(() => noReplaceMove(join(dir, 'b.txt'), join(dir, 'c d.txt')), e => e.code === 'EEXIST');
  assert.equal(readFileSync(join(dir, 'c d.txt'), 'utf8'), 'one');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'two');
});

test('safe-write: ownedBy needs the set-aside file\'s own id and the recorded bytes; a changed id is never taken as ours', async () => {
  const { ownedBy, sha } = await import('./safe-write.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const q = join(dir, 'q'); writeFileSync(q, 'mine');
  const seen = {};
  // a sync client may swap in a byte-identical replacement between the two id reads: keep it
  assert.equal(ownedBy('5', sha('mine'), seen)(q, { before: '5', after: '9', idChanged: true }), false);
  assert.equal(seen.sameContent, true);
  assert.equal(ownedBy('5', sha('other'), seen)(q, { before: '5', after: '5', idChanged: false }), false);
  assert.equal(seen.sameContent, false); assert.equal(seen.unreadable, false);
  assert.equal(ownedBy('9', sha('mine'))(q, { before: '9', after: '9', idChanged: false }), true);
  // unreadable is reported so callers keep the entry pending instead of calling it changed
  assert.equal(ownedBy('9', sha('mine'), seen)(join(dir, 'missing'), { before: '9', after: '9', idChanged: false }), false);
  assert.equal(seen.unreadable, true); assert.equal(seen.sameContent, false);
});

test('auto-file undo: a copy set aside under a random name is journalled; undo stays pending on retries and keeps its sidecar', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const j = `${s.plan}.undo.jsonl`;
  const seq = JSON.parse(readFileSync(j, 'utf8').split('\n').find(l => l.includes('banana bread recipe.txt') && l.includes('"intent"'))).seq;
  // an earlier undo set the copy aside (fallback restore failed) and left the copy path vacant
  const at = join(dirname(ban.to), '.save-this-0123456789abcdef.remove');
  renameSync(ban.to, at);
  writeFileSync(j, readFileSync(j, 'utf8') + JSON.stringify({ seq, status: 'undo-quarantined', kind: 'copy', at }) + '\n');
  for (let i = 0; i < 2; i++) {
    const r = undoCli(s, j);
    assert.equal(r.status, 1, r.stderr); // pending, every time
    assert.ok(existsSync(at)); assert.ok(existsSync(`${ban.to}.tags.json`));
    assert.ok(!readFileSync(j, 'utf8').split('\n').some(l => l.includes(`"seq":${seq},"status":"undone"`)));
  }
  // once a person removes the set-aside copy, undo finishes
  unlinkSync(at);
  const r = undoCli(s, j);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(`${ban.to}.tags.json`));
});

test('auto-file undo: a same-byte copy put back unverified (changed id) stays pending on retries until it is gone', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const j = `${s.plan}.undo.jsonl`;
  const lines = readFileSync(j, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const seq = lines.find(l => l.status === 'intent' && l.from === ban.from).seq;
  // an earlier undo restored the source, then found the copy with the same bytes but a new id and put it back
  const bytes = readFileSync(ban.to);
  const filed = join(s.inbox, '.filed'); const archived = join(filed, readdirSync(filed)[0], 'banana bread recipe.txt');
  writeFileSync(ban.from, readFileSync(archived)); unlinkSync(archived);
  // new inode, same bytes: write beside it and rename over, so a file system cannot hand back the freed id
  writeFileSync(`${ban.to}.new`, bytes); renameSync(`${ban.to}.new`, ban.to);
  writeFileSync(j, readFileSync(j, 'utf8') + [
    { seq, status: 'undo-restored', sha256: shaHex(readFileSync(ban.from)), from: 'archive' },
    { seq, status: 'undo-archive-removed' },
    { seq, status: 'undo-unverified', kind: 'copy', at: ban.to, sha256: shaHex(bytes) },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  for (let i = 0; i < 2; i++) {
    const r = undoCli(s, j);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(existsSync(ban.to)); assert.ok(existsSync(`${ban.to}.tags.json`));
    assert.ok(!readFileSync(j, 'utf8').includes(`"seq":${seq},"status":"undone"`));
  }
  unlinkSync(ban.to); // the person removes the filed copy
  const r = undoCli(s, j);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(j, 'utf8').includes(`"seq":${seq},"status":"undone"`));
});

test('auto-file undo: a same-byte copy with a different id already there before the first undo keeps undo pending (no seeded undo events)', () => {
  const s = inboxSetup();
  cli(AUTO, ['--inbox', s.inbox, '--out', s.plan], s.env);
  const ban = JSON.parse(readFileSync(s.plan, 'utf8')).entries.find(x => x.from.endsWith('banana bread recipe.txt'));
  assert.equal(cli(AUTO, applyArgs(s), s.env).status, 0);
  const j = `${s.plan}.undo.jsonl`;
  const seq = readFileSync(j, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(l => l.status === 'intent' && l.from === ban.from).seq;
  const aside = join(dirname(ban.to), 'moved aside.txt');
  renameSync(ban.to, aside); writeFileSync(ban.to, readFileSync(aside)); // same bytes, new id
  for (let i = 0; i < 2; i++) {
    const r = undoCli(s, j);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(existsSync(ban.to)); assert.ok(existsSync(`${ban.to}.tags.json`)); assert.ok(existsSync(ban.from));
    assert.ok(!readFileSync(j, 'utf8').includes(`"seq":${seq},"status":"undone"`));
  }
  unlinkSync(ban.to);
  const r = undoCli(s, j);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(`${ban.to}.tags.json`));
});

test('safe-write: on a folder without hard links, a declined file is put back without overwriting a new file at its name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safewrite-'));
  const f = join(dir, 'x.txt'); writeFileSync(f, 'mine');
  const noLink = () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); };
  const move = (a, b) => { if (existsSync(b)) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); renameSync(a, b); };
  // a sync client creates a new file at the name while the old one is set aside
  const res = removeOwned(f, () => { writeFileSync(f, 'NEW FROM SYNC'); return false; }, { link: noLink, move });
  assert.match(res, /^kept-at:/);
  assert.equal(readFileSync(f, 'utf8'), 'NEW FROM SYNC');
  assert.equal(readFileSync(join(dir, res.slice('kept-at:'.length)), 'utf8'), 'mine');
  // with the name free, the declined file goes back
  const g = join(dir, 'y.txt'); writeFileSync(g, 'keep me');
  assert.equal(removeOwned(g, () => false, { link: noLink, move }), 'kept');
  assert.equal(readFileSync(g, 'utf8'), 'keep me');
});
