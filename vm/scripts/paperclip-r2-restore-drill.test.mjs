import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drillPgEnv, isSafeTarMember, newestAgeName, runDrill } from './paperclip-r2-restore-drill.mjs';

const DRILL_ENV = {
  PAPERCLIP_DRILL_PGHOST: '127.0.0.1',
  PAPERCLIP_DRILL_PGPORT: '55432',
  PAPERCLIP_DRILL_PGUSER: 'drill',
};

test('newest backup name and safe tar members', () => {
  assert.equal(newestAgeName('paperclip-cloud-20261228-030000.tar.gz.age\npaperclip-cloud-20261229-030000.tar.gz.age\n'), 'paperclip-cloud-20261229-030000.tar.gz.age');
  assert.equal(isSafeTarMember('paperclip.pgdump'), true);
  assert.equal(isSafeTarMember('../etc/passwd'), false);
  assert.equal(isSafeTarMember('/etc/passwd'), false);
});

test('dry-run lists the newest object and writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r2-drill-'));
  const rclone = join(dir, 'rclone');
  writeFileSync(rclone, '#!/bin/sh\nif [ "$1" = lsf ]; then echo paperclip-cloud-20261229-030000.tar.gz.age; exit 0; fi\nexit 1\n', { mode: 0o755 });
  const report = await runDrill({ apply: false, rclone, workRoot: dir, remote: 'r2:bucket/daily' });
  assert.equal(report.ok, true);
  assert.equal(report.newest, 'paperclip-cloud-20261229-030000.tar.gz.age');
  assert.equal(report.apply, false);
});

test('apply decrypts a synthetic age archive and never echoes the identity', async (t) => {
  const age = spawnSync('age-keygen', ['--version'], { encoding: 'utf8' });
  if (age.error?.code === 'ENOENT' || spawnSync('age', ['--version']).error?.code === 'ENOENT') {
    t.skip('age is not installed');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'r2-drill-apply-'));
  const ident = join(dir, 'id.txt');
  const gen = spawnSync('age-keygen', ['-o', ident], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const pub = /public key: (age1\S+)/i.exec(gen.stderr)?.[1];
  assert.ok(pub);
  const stage = join(dir, 'stage');
  mkdirSync(stage);
  writeFileSync(join(stage, 'paperclip.pgdump'), 'fake-dump');
  spawnSync('tar', ['-czf', join(dir, 'backup.tar.gz'), '-C', stage, 'paperclip.pgdump']);
  const enc = join(dir, 'paperclip-cloud-20261229-030000.tar.gz.age');
  const encrypted = spawnSync('age', ['-r', pub, '-o', enc, join(dir, 'backup.tar.gz')]);
  assert.equal(encrypted.status, 0);
  const rclone = join(dir, 'rclone');
  writeFileSync(rclone, `#!/bin/sh
if [ "$1" = lsf ]; then echo paperclip-cloud-20261229-030000.tar.gz.age; exit 0; fi
if [ "$1" = copyto ]; then cp "${enc}" "$3"; exit 0; fi
exit 1
`, { mode: 0o755 });
  const pgRestore = join(dir, 'pg_restore');
  writeFileSync(pgRestore, '#!/bin/sh\nif [ "$1" = --list ]; then echo "; dump"; echo "1; 0 0 TABLE DATA public issues paperclip"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  const createdb = join(dir, 'createdb');
  const dropdb = join(dir, 'dropdb');
  const psql = join(dir, 'psql');
  writeFileSync(createdb, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(dropdb, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(psql, '#!/bin/sh\necho 4\nexit 0\n', { mode: 0o755 });
  const report = await runDrill({
    apply: true, rclone, age: 'age', tar: 'tar', pgRestore, createdb, dropdb, psql, workRoot: dir,
    env: { PATH: process.env.PATH, PAPERCLIP_BACKUP_AGE_IDENTITY_FILE: ident, ...DRILL_ENV },
  });
  const printed = JSON.stringify(report);
  assert.equal(printed.includes('AGE-SECRET-KEY-'), false);
  assert.equal(readFileSync(ident, 'utf8').includes('AGE-SECRET-KEY-'), true);
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.files >= 1, true);
  assert.equal(report.rows.issues, 4);
  assert.equal(report.rows.agents, 4);
});

test('apply refuses live Postgres settings and never falls back to them', async () => {
  assert.throws(() => drillPgEnv({ PGHOST: '/var/run/postgresql', PGPORT: '5432', PGUSER: 'paperclip' }), /drill_cluster_required/);
  assert.throws(() => drillPgEnv({ ...DRILL_ENV, PAPERCLIP_DRILL_PGPORT: '5432' }), /drill_cluster_required/);
  assert.deepEqual(drillPgEnv({ PATH: '/bin', PGHOST: 'live', ...DRILL_ENV }), {
    PATH: '/bin', PGHOST: '127.0.0.1', PGPORT: '55432', PGUSER: 'drill',
  });
  const dir = mkdtempSync(join(tmpdir(), 'r2-drill-refuse-'));
  const rclone = join(dir, 'rclone');
  writeFileSync(rclone, '#!/bin/sh\nif [ "$1" = lsf ]; then echo paperclip-cloud-20261229-030000.tar.gz.age; exit 0; fi\nexit 1\n', { mode: 0o755 });
  const report = await runDrill({
    apply: true, rclone, workRoot: dir, remote: 'r2:bucket/daily',
    env: { PATH: process.env.PATH, PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'paperclip' },
  });
  assert.equal(report.ok, false);
  assert.equal(report.reason, 'drill_cluster_required');
});
