import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function run(script, ...args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
    encoding: 'utf8',
  });
}

const examples = fileURLToPath(new URL('examples/', import.meta.url));
const item = {
  id: 'example-widget',
  kind: 'automation',
  owner: 'Example Team',
  expectedVersion: '1.0',
  expiresOn: '2027-01-02',
  retired: false,
  notes: '',
};

function withItem(t, record) {
  const directory = mkdtempSync(join(tmpdir(), 'registry-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'widget.json'), JSON.stringify(record));
  return directory;
}

test('validator rejects a record missing its owner', (t) => {
  const { owner, ...withoutOwner } = item;
  const result = run('validate.mjs', withItem(t, withoutOwner));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /widget\.json: owner is required/);
});

test('validator accepts the three example records', () => {
  const result = run('validate.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Validated 3 registry items/);
});

test('radar lists the expired example and skips the retired example', () => {
  const result = run('radar.mjs', examples, '2026-12-19');
  assert.equal(result.status, 0, result.stderr);
  const radar = JSON.parse(result.stdout);
  assert.deepEqual(radar.expired.map(({ id }) => id), ['example-expired']);
  assert.deepEqual(radar.within14Days.map(({ id }) => id), []);
  assert.deepEqual(radar.within30Days.map(({ id }) => id), ['example-upcoming']);
  assert.doesNotMatch(result.stdout, /example-retired/);
});

test('radar includes the cutoff dates and handles expiry today', (t) => {
  const directory = withItem(t, item);
  for (const [id, expiresOn] of [
    ['today', '2026-12-19'],
    ['day-30', '2027-01-18'],
    ['day-31', '2027-01-19'],
  ]) {
    writeFileSync(join(directory, id + '.json'), JSON.stringify({ ...item, id, expiresOn }));
  }
  const result = run('radar.mjs', directory, '2026-12-19');
  assert.equal(result.status, 0, result.stderr);
  const radar = JSON.parse(result.stdout);
  assert.deepEqual(radar.expired, []);
  assert.deepEqual(radar.within14Days.map(({ id }) => id), ['today', 'example-widget']);
  assert.deepEqual(radar.within30Days.map(({ id }) => id), ['today', 'example-widget', 'day-30']);
});
