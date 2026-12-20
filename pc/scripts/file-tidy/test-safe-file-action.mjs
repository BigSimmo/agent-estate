// Tests for F173 safe-file-action. Temp dirs and made-up names only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROTECTED, isInside, norm, readJournal, resolveAction, runPlan, sha256, undoJournal } from './safe-file-action.mjs';

const here = dirname(fileURLToPath(import.meta.url));
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sfa-'));
  mkdirSync(join(root, 'in')); mkdirSync(join(root, 'out'));
  writeFileSync(join(root, 'in', 'a.txt'), 'AAA'); writeFileSync(join(root, 'in', 'b.txt'), 'BBB');
  const cfg = { allowRoots: [root], protectedRoots: DEFAULT_PROTECTED, maxActions: 50 };
  return { root, cfg, journal: join(root, 'j', 'undo.jsonl') };
}

test('dry run is default behaviour: nothing moves, no journal', () => {
  const { root, cfg } = setup();
  const res = runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }, cfg);
  assert.equal(res[0].status, 'planned');
  assert.ok(existsSync(join(root, 'in', 'a.txt')));
  assert.ok(!existsSync(join(root, 'out', 'a.txt')));
});

test('apply moves, journals intent before done, then undo restores in reverse', () => {
  const { root, cfg, journal } = setup();
  const plan = { actions: [
    { op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') },
    { op: 'rename', from: join(root, 'in', 'b.txt'), to: 'c.txt' },
    { op: 'sort', from: join(root, 'out', 'a.txt'), folder: join(root, 'out', 'sorted') },
  ] };
  // third action depends on the first, so only the first two run here
  const r1 = runPlan({ actions: plan.actions.slice(0, 2) }, cfg, { apply: true, journal });
  assert.deepEqual(r1.map(r => r.status), ['done', 'done']);
  const lines = readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.status), ['intent', 'done', 'intent', 'done']);
  assert.ok(lines[0].hash && lines[0].from && lines[0].to);
  assert.equal(readFileSync(join(root, 'out', 'a.txt'), 'utf8'), 'AAA');
  assert.ok(existsSync(join(root, 'in', 'c.txt')));
  const dry = undoJournal(journal, { apply: false, cfg });
  assert.ok(existsSync(join(root, 'out', 'a.txt')));
  assert.deepEqual(dry.map(r => r.status), ['planned', 'planned']);
  const u = undoJournal(journal, { apply: true, cfg });
  assert.deepEqual(u.map(r => r.seq), [1, 0]);
  assert.equal(readFileSync(join(root, 'in', 'a.txt'), 'utf8'), 'AAA');
  assert.ok(existsSync(join(root, 'in', 'b.txt')));
});

test('sort puts file into folder', () => {
  const { root, cfg, journal } = setup();
  const r = runPlan({ actions: [{ op: 'sort', from: join(root, 'in', 'a.txt'), folder: join(root, 'out', 'docs') }] }, cfg, { apply: true, journal });
  assert.equal(r[0].status, 'done');
  assert.ok(existsSync(join(root, 'out', 'docs', 'a.txt')));
});

test('refuses overwrite and stops, leaving earlier steps undoable', () => {
  const { root, cfg, journal } = setup();
  writeFileSync(join(root, 'out', 'b.txt'), 'existing');
  const r = runPlan({ actions: [
    { op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') },
    { op: 'move', from: join(root, 'in', 'b.txt'), to: join(root, 'out', 'b.txt') },
  ] }, cfg, { apply: true, journal });
  assert.deepEqual(r.map(x => x.status), ['done', 'refused']);
  assert.equal(r[1].reason, 'target-exists');
  assert.equal(readFileSync(join(root, 'out', 'b.txt'), 'utf8'), 'existing');
  assert.ok(existsSync(join(root, 'in', 'b.txt')));
});

test('refuses outside allow-list and protected roots before any step', () => {
  const { root, cfg } = setup();
  const other = mkdtempSync(join(tmpdir(), 'sfa-other-'));
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(other, 'a.txt') }] }, cfg), /outside-allow-list/);
  const wide = { ...cfg, allowRoots: ['G:\\'] };
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: 'G:\\My Drive\\RAG\\x.pdf', to: 'G:\\Inbox\\x.pdf' }] }, wide), /protected-root/);
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: 'g:/my drive/rag/sub/x.pdf', to: 'G:\\Inbox\\x.pdf' }] }, wide), /protected-root/);
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: 'G:\\Inbox\\x.pdf', to: 'C:\\Windows\\System32\\x.pdf' }] }, { ...wide, allowRoots: ['G:\\', 'C:\\'] }), /protected-root/);
  assert.ok(!existsSync(join(other, 'a.txt')));
});

test('caps actions per run and requires journal for apply', () => {
  const { root, cfg } = setup();
  const many = Array.from({ length: 51 }, (_, i) => ({ op: 'move', from: join(root, 'in', `f${i}`), to: join(root, 'out', `f${i}`) }));
  assert.throws(() => runPlan({ actions: many }, cfg), /too-many-actions/);
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }, cfg, { apply: true }), /journal-required/);
});

test('undo refuses when the moved file changed or original path is taken', () => {
  const { root, cfg, journal } = setup();
  runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }, cfg, { apply: true, journal });
  writeFileSync(join(root, 'out', 'a.txt'), 'edited');
  assert.equal(undoJournal(journal, { apply: true, cfg })[0].reason, 'hash-changed-since-move');
  writeFileSync(join(root, 'out', 'a.txt'), 'AAA'); writeFileSync(join(root, 'in', 'a.txt'), 'new');
  assert.equal(undoJournal(journal, { apply: true, cfg })[0].reason, 'original-path-occupied');
  assert.equal(readFileSync(join(root, 'in', 'a.txt'), 'utf8'), 'new');
});

test('Windows path handling: case-insensitive, slashes, bare-name rename, no cross-style match', () => {
  assert.equal(norm('C:/Users/Me/Docs/'), 'c:\\users\\me\\docs');
  assert.ok(isInside('c:\\USERS\\me\\docs\\x.pdf', 'C:\\Users\\Me'));
  assert.ok(!isInside('C:\\Users\\Mention\\x', 'C:\\Users\\Me'));
  assert.ok(!isInside('/home/x', 'C:\\Users'));
  assert.deepEqual(resolveAction({ op: 'rename', from: 'C:\\a\\x.pdf', to: 'y.pdf' }), { op: 'rename', from: 'C:\\a\\x.pdf', to: 'C:\\a\\y.pdf' });
  assert.deepEqual(resolveAction({ op: 'sort', from: 'C:\\a\\x.pdf', folder: 'C:\\a\\S' }), { op: 'sort', from: 'C:\\a\\x.pdf', to: 'C:\\a\\S\\x.pdf' });
  assert.throws(() => resolveAction({ op: 'rename', from: 'C:\\a\\x.pdf', to: '..\\evil.pdf' }), /rename-needs-bare-name/);
  assert.throws(() => resolveAction({ op: 'delete', from: 'C:\\a\\x.pdf' }), /unknown-op/);
  assert.throws(() => norm('relative/path'), /not-absolute/);
});

test('CLI: dry-run default, apply writes journal, undo reverses', () => {
  const { root } = setup();
  const cfgFile = join(root, 'cfg.json'); writeFileSync(cfgFile, JSON.stringify({ allowRoots: [root] }));
  const planFile = join(root, 'plan.json');
  writeFileSync(planFile, JSON.stringify({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }));
  const run = (...a) => spawnSync(process.execPath, [join(here, 'safe-file-action.mjs'), ...a], { encoding: 'utf8' });
  let r = run(planFile, '--config', cfgFile);
  assert.equal(r.status, 0); assert.match(r.stdout, /"dry-run"/); assert.ok(existsSync(join(root, 'in', 'a.txt')));
  const j = join(root, 'cli.jsonl');
  r = run(planFile, '--config', cfgFile, '--apply', '--journal', j);
  assert.equal(r.status, 0); assert.ok(existsSync(join(root, 'out', 'a.txt'))); assert.match(r.stdout, /Undo:/);
  r = run('undo', j);
  assert.equal(r.status, 2); assert.match(r.stderr, /config-required-for-undo/); assert.ok(existsSync(join(root, 'out', 'a.txt')));
  r = run('undo', j, '--config', cfgFile);
  assert.equal(r.status, 0); assert.ok(existsSync(join(root, 'out', 'a.txt')));
  r = run('undo', j, '--config', cfgFile, '--apply');
  assert.equal(r.status, 0); assert.ok(existsSync(join(root, 'in', 'a.txt')));
  assert.equal(readJournal(j).length, 1);
  r = run(planFile);
  assert.equal(r.status, 2);
});

test('symlinked ancestor inside allow root cannot reach a protected/outside dir', () => {
  const { root, cfg } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'sfa-out-'));
  writeFileSync(join(outside, 'secret.txt'), 'S');
  symlinkSync(outside, join(root, 'link'), 'dir');
  const protectedCfg = { ...cfg, protectedRoots: [...cfg.protectedRoots, outside] };
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'link', 'secret.txt'), to: join(root, 'out', 's.txt') }] }, protectedCfg, { apply: true, journal: join(root, 'j1.jsonl') }), /action-0:protected-root/);
  // destination through a link to an outside dir that does not yet exist underneath
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'link', 'new', 'a.txt') }] }, cfg, { apply: true, journal: join(root, 'j2.jsonl') }), /action-0:outside-allow-list/);
  assert.ok(existsSync(join(outside, 'secret.txt')));
  assert.ok(existsSync(join(root, 'in', 'a.txt')));
});

test('reusing a journal keeps every run undoable (no seq collisions)', () => {
  const { root, cfg, journal } = setup();
  runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }, cfg, { apply: true, journal });
  runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'b.txt'), to: join(root, 'out', 'b.txt') }] }, cfg, { apply: true, journal });
  assert.equal(readJournal(journal).length, 2);
  const u = undoJournal(journal, { apply: true, cfg });
  assert.deepEqual(u.map(r => r.status), ['undone', 'undone']);
  assert.ok(existsSync(join(root, 'in', 'a.txt')) && existsSync(join(root, 'in', 'b.txt')));
});

test('undo is resumable after a partial run', () => {
  const { root, cfg, journal } = setup();
  runPlan({ actions: [
    { op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') },
    { op: 'move', from: join(root, 'in', 'b.txt'), to: join(root, 'out', 'b.txt') },
  ] }, cfg, { apply: true, journal });
  writeFileSync(join(root, 'in', 'a.txt'), 'OBSTRUCTION'); // blocks undoing seq 0
  const first = undoJournal(journal, { apply: true, cfg });
  assert.deepEqual(first.map(r => r.status), ['undone', 'refused']);
  mkdirSync(join(root, 'tmp'));
  return import('node:fs').then(fs => {
    fs.renameSync(join(root, 'in', 'a.txt'), join(root, 'tmp', 'obstruction.txt'));
    const second = undoJournal(journal, { apply: true, cfg });
    assert.deepEqual(second.map(r => [r.seq, r.status]), [[1, 'skipped'], [0, 'undone']]);
    assert.equal(second[0].reason, 'already-restored');
    assert.equal(readFileSync(join(root, 'in', 'a.txt'), 'utf8'), 'AAA');
  });
});

test('undo always applies the allow-list: refuses without a config, never trusts the journal header, rejects tampered paths', () => {
  const { root, cfg, journal } = setup();
  const cfgFile = join(root, 'cfg.json');
  writeFileSync(cfgFile, JSON.stringify({ allowRoots: [root] }));
  runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') }] }, cfg, { apply: true, journal, configPath: cfgFile });
  // no cfg and no recorded header -> refuse outright
  const bare = join(root, 'bare.jsonl');
  writeFileSync(bare, readFileSync(journal, 'utf8').split('\n').filter(l => l && !l.includes('"header"')).join('\n') + '\n');
  assert.throws(() => undoJournal(bare, { apply: true }), /config-required-for-undo/);
  // the journal header no longer chooses the config: undo without an explicit cfg is refused even with a header present
  assert.throws(() => undoJournal(journal, { apply: false }), /config-required-for-undo/);
  assert.equal(undoJournal(journal, { apply: false, cfg })[0].status, 'planned');
  // the recorded config hash is checked when the caller passes the config path
  assert.equal(undoJournal(journal, { apply: false, cfg, configPath: cfgFile })[0].status, 'planned');
  writeFileSync(cfgFile, JSON.stringify({ allowRoots: [root, tmpdir()] }));
  assert.throws(() => undoJournal(journal, { apply: false, cfg, configPath: cfgFile }), /config-changed-since-journal/);
  writeFileSync(cfgFile, JSON.stringify({ allowRoots: [root] }));
  // a tampered journal pointing outside the allow-list is refused even though it is "just an undo"
  const outside = mkdtempSync(join(tmpdir(), 'sfa-out-'));
  writeFileSync(join(outside, 'x.txt'), 'X');
  const evil = join(root, 'evil.jsonl');
  const hash = readJournal(journal)[0].hash;
  writeFileSync(evil, JSON.stringify({ header: true, config: cfgFile }) + '\n' + JSON.stringify({ seq: 0, status: 'done', op: 'move', from: join(outside, 'y.txt'), to: join(outside, 'x.txt'), hash }) + '\n');
  assert.throws(() => undoJournal(evil, { apply: true }), /config-required-for-undo/); // header cannot supply the config
  const r = undoJournal(evil, { apply: true, cfg });
  assert.equal(r[0].status, 'refused');
  assert.equal(r[0].reason, 'outside-allow-list');
  assert.ok(existsSync(join(outside, 'x.txt')) && !existsSync(join(outside, 'y.txt')));
});

test('JOSA-1365: a tampered journal header naming a permissive config cannot widen undo or move files outside the real allow-root', () => {
  const { root, cfg } = setup();
  const realCfg = join(root, 'real-cfg.json');
  const permissiveCfg = join(root, 'permissive-cfg.json');
  writeFileSync(realCfg, JSON.stringify({ allowRoots: [root] }));
  writeFileSync(permissiveCfg, JSON.stringify({ allowRoots: [tmpdir()] }));
  const outside = mkdtempSync(join(tmpdir(), 'sfa-josa1365-'));
  writeFileSync(join(outside, 'x.txt'), 'X');
  const journal = join(root, 'tampered.jsonl');
  const hash = sha256(join(outside, 'x.txt'));
  writeFileSync(journal, JSON.stringify({ header: true, config: permissiveCfg }) + '\n' + JSON.stringify({ seq: 0, status: 'done', op: 'move', from: join(outside, 'y.txt'), to: join(outside, 'x.txt'), hash }) + '\n');
  const stayedPut = () => existsSync(join(outside, 'x.txt')) && !existsSync(join(outside, 'y.txt'));

  // Library: no cfg, even with a permissive header, must refuse and leave the outside file unmoved.
  assert.throws(() => undoJournal(journal, { apply: true }), /config-required-for-undo/);
  assert.ok(stayedPut());
  // Library: the trusted in-memory allow-list still refuses the outside paths.
  const lib = undoJournal(journal, { apply: true, cfg });
  assert.equal(lib[0].status, 'refused');
  assert.equal(lib[0].reason, 'outside-allow-list');
  assert.ok(stayedPut());

  const run = (...a) => spawnSync(process.execPath, [join(here, 'safe-file-action.mjs'), ...a], { encoding: 'utf8' });
  // CLI probe from the #274 review: undo --apply without --config must not follow the journal header.
  let r = run('undo', journal, '--apply');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /config-required-for-undo/);
  assert.ok(stayedPut());
  // CLI with the real trusted --config refuses the outside move.
  r = run('undo', journal, '--config', realCfg, '--apply');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /outside-allow-list/);
  assert.ok(stayedPut());
});

test('symlink/junction pointing out of the allow-root cannot be used to move files out or in (Linux stand-in for a Windows junction)', () => {
  const { root, cfg } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'sfa-escape-'));
  writeFileSync(join(outside, 'secret.txt'), 'S');
  symlinkSync(outside, join(root, 'junction'), 'dir');
  const journal = join(root, 'jj.jsonl');
  // lexically inside the allow root, really outside it: source side
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'junction', 'secret.txt'), to: join(root, 'out', 's.txt') }] }, cfg, { apply: true, journal }), /action-0:outside-allow-list/);
  // target side, via a not-yet-existing subfolder under the link
  assert.throws(() => runPlan({ actions: [{ op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'junction', 'new', 'a.txt') }] }, cfg, { apply: true, journal: join(root, 'jk.jsonl') }), /action-0:outside-allow-list/);
  assert.ok(existsSync(join(outside, 'secret.txt')) && existsSync(join(root, 'in', 'a.txt')));
  assert.ok(!existsSync(join(outside, 'new')));
});

test('a step journaled with a post-move hash mismatch is still undoable, with earlier steps', () => {
  const { root, cfg, journal } = setup();
  runPlan({ actions: [
    { op: 'move', from: join(root, 'in', 'a.txt'), to: join(root, 'out', 'a.txt') },
    { op: 'move', from: join(root, 'in', 'b.txt'), to: join(root, 'out', 'b.txt') },
  ] }, cfg, { apply: true, journal });
  // Simulate a mismatch on step 1: content changed during the move, journaled with the hash it had afterwards.
  writeFileSync(join(root, 'out', 'b.txt'), 'BBX');
  const lines = readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const real = createHash('sha256').update(readFileSync(join(root, 'out', 'b.txt'))).digest('hex');
  lines[3] = { ...lines[3], verify: 'mismatch', afterHash: real };
  writeFileSync(journal, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const u = undoJournal(journal, { apply: true, cfg });
  assert.deepEqual(u.map(r => [r.seq, r.status]), [[1, 'undone'], [0, 'undone']]);
  assert.equal(readFileSync(join(root, 'in', 'b.txt'), 'utf8'), 'BBX');
  assert.equal(readFileSync(join(root, 'in', 'a.txt'), 'utf8'), 'AAA');
});
