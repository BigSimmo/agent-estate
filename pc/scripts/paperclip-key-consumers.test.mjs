import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./paperclip-key-consumers.mjs', import.meta.url));
const binding = 'PAPERCLIP_API_KEY';
const target = { id: 'board-key-id-1', name: 'Morning board' };
const other = { id: 'board-key-id-2', name: 'Other board' };
const value = 'SYNTHETIC_VALUE_MUST_STAY_PRIVATE';

function fixture(t, reference = target) {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-consumers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, content) => writeFileSync(join(dir, name), content);
  const json = (name, data) => write(name, JSON.stringify(data));
  json('edge.json', [{ name: binding, type: 'secret_text', value }]);
  json('gateway.json', ['PAPERCLIP_BOARD_KEY']);
  json('agent.json', { mcpServers: { paperclip: { env: { [binding]: value } } } });
  write('vm.env', `# PAPERCLIP_KEY_UNUSED=x\n${binding}=${value}\n`);

  const manifest = {
    'edge-hub': [{ type: 'worker', file: 'edge.json', keys: { [binding]: reference } }],
    gateway: [{ type: 'names', file: 'gateway.json', keys: { PAPERCLIP_BOARD_KEY: reference } }],
    'pc-env': [{ type: 'process-env', keys: { [binding]: reference } }],
    'pc-agent': [{ type: 'json-env', file: 'agent.json', path: ['mcpServers', 'paperclip', 'env'], keys: { [binding]: reference } }],
    'vm-env': [{ type: 'env', file: 'vm.env', keys: { [binding]: reference } }],
  };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { [binding]: value },
  });
  const check = (selector = target.id) => {
    json('inventory.json', manifest);
    return run(selector, 'inventory.json');
  };
  return { manifest, check, run, write };
}

test('identifies holders from all five surfaces by exact ID or name', t => {
  const { check } = fixture(t);
  for (const selector of [target.id, target.name]) {
    const result = check(selector);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      `edge-hub[1] ${binding}`,
      'gateway[1] PAPERCLIP_BOARD_KEY',
      `pc-env[1] ${binding}`,
      `pc-agent[1] ${binding}`,
      `vm-env[1] ${binding}`,
    ]);
  }
});

test('exits zero with no output when all inventories resolve to a different key', t => {
  const result = fixture(t, other).check();
  assert.equal(result.status, 0);
  assert.equal(result.stdout + result.stderr, '');
});

test('fails closed for an unmapped binding and for a missing inventory', t => {
  const { manifest, check } = fixture(t, other);
  manifest['edge-hub'][0].keys = {};
  delete manifest['vm-env'];
  const result = check();
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /edge-hub\[1\] PAPERCLIP_API_KEY: unverified binding/);
  assert.match(result.stderr, /vm-env: missing inventory/);
});

test('checks a declared alias and blocks when its inventory no longer agrees', t => {
  const { manifest, check, write } = fixture(t, other);
  manifest.gateway[0].keys = { GATEWAY_BOARD_CREDENTIAL: target };
  write('gateway.json', '["GATEWAY_BOARD_CREDENTIAL"]');
  const match = check();
  assert.equal(match.status, 1);
  assert.equal(match.stdout.trim(), 'gateway[1] GATEWAY_BOARD_CREDENTIAL');

  write('gateway.json', '[]');
  const missing = check();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /gateway\[1\] GATEWAY_BOARD_CREDENTIAL: unverified binding/);
});

test('excludes values from successful output, parser errors and env-name exports', t => {
  const { check, run, write } = fixture(t);
  assert.doesNotMatch(check().stdout, new RegExp(value));
  write('agent.json', value);
  const failed = check(value);
  assert.equal(failed.status, 2);
  assert.doesNotMatch(failed.stdout + failed.stderr, new RegExp(value));
  write('vm.env', `${binding}="${value}\nPAPERCLIP_BOARD_KEY=still inside the value"\n`);
  const exported = run('--env-names', 'vm.env');
  assert.equal(exported.status, 0);
  assert.deepEqual(JSON.parse(exported.stdout), [binding]);
  assert.equal(exported.stderr, '');
});
