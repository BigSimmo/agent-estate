import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'install-server-set.sh');
const posix = process.platform !== 'win32';
const sha = (text) => createHash('sha256').update(text).digest('hex');

// Synthetic services with the same import shape as the real ones.
const NEW = {
  'paperclip-ops-common.mjs': 'export const v = 2;\n',
  'paperclip-phi.mjs': 'export const p = 2;\n',
  'paperclip-sweeper.mjs': "import { v } from './paperclip-ops-common.mjs';\nimport { p } from './paperclip-phi.mjs';\n",
  'paperclip-guard-proxy.mjs': "import { p } from './paperclip-phi.mjs';\nimport { f } from './vendor/patient-filter.mjs';\n",
  'paperclip-b10-gate.mjs': "import { v } from './paperclip-ops-common.mjs';\n",
  'paperclip-b10-gate.service': '[Service]\nExecStart=/usr/bin/node /opt/paperclip/services/paperclip-b10-gate.mjs\n',
  'paperclip-b10-gate.timer': '[Timer]\n',
  'helper.sh': '#!/bin/sh\necho new\n',
  'broken.mjs': 'export const = ;\n',
};
const OLD = { 'paperclip-phi.mjs': 'export const p = 1;\n', 'paperclip-sweeper.mjs': '// old sweeper\n', 'helper.sh': '#!/bin/sh\necho old\n' };
const SET = ['paperclip-sweeper.mjs', 'paperclip-guard-proxy.mjs', 'paperclip-phi.mjs', 'paperclip-ops-common.mjs', 'helper.sh'];

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'install-set-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const root = path.join(tmp, 'root');
  const svc = path.join(root, 'opt/paperclip/services');
  fs.mkdirSync(path.join(repo, 'vm/scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'vm/services'), { recursive: true });
  fs.mkdirSync(path.join(svc, 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(svc, 'vendor/patient-filter.mjs'), 'export const f = 1;\n');
  fs.copyFileSync(script, path.join(repo, 'vm/scripts/install-server-set.sh'));
  for (const [name, text] of Object.entries(NEW)) fs.writeFileSync(path.join(repo, 'vm/services', name), text);
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', 'vm');
  git('commit', '-qm', 'synthetic');
  const commit = git('rev-parse', 'HEAD');
  for (const [name, text] of Object.entries(OLD)) fs.writeFileSync(path.join(svc, name), text);
  fs.chmodSync(path.join(svc, 'paperclip-sweeper.mjs'), 0o640);
  fs.chmodSync(path.join(svc, 'helper.sh'), 0o750);
  const run = (args, env = {}) => spawnSync('bash', [path.join(repo, 'vm/scripts/install-server-set.sh'), ...args], { env: { ...process.env, ROOT: root, ...env }, encoding: 'utf8' });
  const snapshot = () => Object.fromEntries(fs.readdirSync(svc, { recursive: true }).sort().map((name) => {
    const st = fs.statSync(path.join(svc, name));
    return [name, st.isDirectory() ? 'dir' : `${(st.mode & 0o777).toString(8)} ${st.uid}:${st.gid} ${fs.readFileSync(path.join(svc, name), 'utf8')}`];
  }));
  const state = path.join(root, 'root/audit-fix-backups/server-set/installed.tsv');
  return { tmp, repo, root, svc, commit, run, snapshot, state };
}
const backupOf = (result) => /^backup (.+)$/m.exec(result.stdout)[1];

test('dry run is the default and writes nothing', { skip: !posix }, (t) => {
  const f = fixture(t);
  const before = f.snapshot();
  for (const extra of [[], ['--dry-run'], ['--apply', '--dry-run'], ['--dry-run', '--apply']]) {
    const r = f.run(['--commit', f.commit, ...extra, ...SET]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRY RUN/);
  }
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.existsSync(path.join(f.root, 'root')), false);
});

test('apply orders by imports, keeps permissions, records state; undo restores all', { skip: !posix }, (t) => {
  const f = fixture(t);
  const before = f.snapshot();
  const r = f.run(['--commit', f.commit, '--apply', ...SET]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const order = [...r.stdout.matchAll(/^installed (\S+)$/gm)].map((m) => m[1]);
  assert.equal(order[0], 'paperclip-ops-common.mjs');
  assert.ok(order.indexOf('paperclip-phi.mjs') < order.indexOf('paperclip-sweeper.mjs'));
  assert.ok(order.indexOf('helper.sh') < order.indexOf('paperclip-sweeper.mjs'));
  assert.deepEqual(order.slice(-2), ['paperclip-sweeper.mjs', 'paperclip-guard-proxy.mjs']);
  for (const name of SET) assert.equal(fs.readFileSync(path.join(f.svc, name), 'utf8'), NEW[name]);
  const mode = (name) => fs.statSync(path.join(f.svc, name)).mode & 0o777;
  assert.equal(mode('paperclip-sweeper.mjs'), 0o640);
  assert.equal(mode('helper.sh'), 0o750);
  assert.equal(mode('paperclip-ops-common.mjs'), 0o644);
  assert.match(r.stdout, /restart to load the new files: paperclip-cloud-worker paperclip-guard-proxy paperclip-sweeper$/m);
  assert.match(r.stdout, /next run: paperclip-b10-gate$/m);
  assert.match(fs.readFileSync(f.state, 'utf8'), new RegExp(`paperclip-sweeper.mjs\t${f.commit}\t${sha(NEW['paperclip-sweeper.mjs'])}`));

  const undo = f.run(['--undo', backupOf(r)]);
  assert.equal(undo.status, 0, undo.stderr);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.readFileSync(f.state, 'utf8'), '');
});

test('a failure part way through puts every file and the state back', { skip: !posix }, (t) => {
  const f = fixture(t);
  assert.equal(f.run(['--commit', f.commit, '--apply', 'helper.sh']).status, 0);
  const before = f.snapshot();
  const state = fs.readFileSync(f.state, 'utf8');
  // A stand-in node that fails the check of the installed sweeper only.
  const bin = path.join(f.tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\ncase "$2" in "${f.svc}/paperclip-sweeper.mjs") exit 1;; esac\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const r = f.run(['--commit', f.commit, '--apply', ...SET], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /failed its check after copying/);
  assert.match(r.stderr, /UNDONE: the server files are as before/);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.readFileSync(f.state, 'utf8'), state);
});

test('refusals change nothing', { skip: !posix }, (t) => {
  const f = fixture(t);
  const before = f.snapshot();
  const refuse = (args, why) => {
    const r = f.run(args);
    assert.notEqual(r.status, 0, `${args.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, why);
    assert.deepEqual(f.snapshot(), before);
  };
  const at = ['--commit', f.commit, '--apply'];
  refuse(['--commit', 'HEAD', '--apply', 'helper.sh'], /full 40-character/);
  refuse(['--commit', '0'.repeat(40), '--apply', 'helper.sh'], /unknown commit/);
  refuse([...at, 'vendor/patient-filter.mjs'], /not a bare program file name/);
  refuse([...at, '../../etc/x.sh'], /not a bare program file name/);
  refuse([...at, 'patient-filter.mjs'], /never installs/);
  refuse([...at, 'paperclip.env'], /not a bare program file name/);
  refuse([...at, 'paperclip-b10-gate.service'], /not a bare program file name/);
  refuse([...at, 'helper.sh', 'helper.sh'], /named twice/);
  refuse([...at, 'absent.mjs'], /not in commit/);
  refuse([...at, 'helper.sh', 'broken.mjs'], /syntax check/);
  refuse([...at, 'paperclip-b10-gate.mjs'], /neither named nor installed/);
  fs.writeFileSync(path.join(f.repo, 'untracked'), 'x');
  refuse([...at, 'helper.sh'], /not clean/);
});

test('undo refuses, whole, when a file changed afterwards', { skip: !posix }, (t) => {
  const f = fixture(t);
  const r = f.run(['--commit', f.commit, '--apply', 'helper.sh', 'paperclip-phi.mjs']);
  assert.equal(r.status, 0, r.stderr);
  fs.writeFileSync(path.join(f.svc, 'paperclip-phi.mjs'), '// later change\n');
  const before = f.snapshot();
  const undo = f.run(['--undo', backupOf(r)]);
  assert.equal(undo.status, 1);
  assert.match(undo.stderr, /changed after this install/);
  assert.deepEqual(f.snapshot(), before);
});
