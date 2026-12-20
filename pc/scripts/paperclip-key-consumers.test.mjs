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
  assert.match(result.stderr, /edge-hub\[1\]: unverified binding/);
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
  assert.match(missing.stderr, /gateway\[1\]: unverified binding/);
});

test('checks Secrets Store and file-pointer bindings, including mixed case and a BOM', t => {
  const { manifest, check, write } = fixture(t, other);
  write('edge.json', '[{"name":"SS_PAPERCLIP_API_KEY"}]');
  write('agent.json', JSON.stringify({ mcpServers: { paperclip: { env: { Paperclip_Api_Key: value } } } }));
  write('vm.env', `\uFEFFpaperclip_worker_token_file=/synthetic/file\r\n`);
  for (const group of ['edge-hub', 'pc-agent', 'vm-env']) manifest[group][0].keys = {};
  const incomplete = check();
  assert.equal(incomplete.status, 2);
  assert.equal(incomplete.stdout, '');
  assert.match(incomplete.stderr, /edge-hub\[1\]: unverified binding/);
  assert.match(incomplete.stderr, /pc-agent\[1\]: unverified binding/);
  assert.match(incomplete.stderr, /vm-env\[1\]: unverified binding/);

  manifest['edge-hub'][0].keys.SS_PAPERCLIP_API_KEY = target;
  manifest['pc-agent'][0].keys.Paperclip_Api_Key = target;
  manifest['vm-env'][0].keys.paperclip_worker_token_file = target;
  const found = check();
  assert.equal(found.status, 1);
  assert.equal(found.stderr, '');
  assert.deepEqual(found.stdout.trim().split(/\r?\n/), [
    'edge-hub[1] SS_PAPERCLIP_API_KEY',
    'pc-agent[1] Paperclip_Api_Key',
    'vm-env[1] paperclip_worker_token_file',
  ]);
});

test('compares trimmed selectors and key references', t => {
  const { check } = fixture(t, { id: ` ${target.id} `, name: ` ${target.name} ` });
  assert.equal(check(target.id).status, 1);
  assert.equal(check(` ${target.name} `).status, 1);
});

test('rejects source fields that the selected type would ignore', t => {
  const { manifest, check } = fixture(t, other);
  manifest['pc-env'][0].file = 'vm.env';
  const result = check();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /pc-env\[1\]: invalid or unreadable inventory/);
});

test('rejects malformed env files without echoing input', t => {
  const { manifest, check, run, write } = fixture(t, other);
  manifest['vm-env'][0].keys = {};
  for (const input of [`{"PAPERCLIP_API_KEY":"${value}"}`, `${value}==`, `OTHER="${value}\n`]) {
    write('vm.env', input);
    const result = check(value);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /vm-env\[1\]: invalid or unreadable inventory/);
    assert.ok(!result.stderr.includes(value));
  }
  const disabledExport = run('--env-names', 'vm.env');
  assert.equal(disabledExport.status, 2);
  assert.equal(disabledExport.stdout, '');
  assert.ok(!disabledExport.stderr.includes(value));
});

test('excludes values from holder output and parser errors', t => {
  const { check, write } = fixture(t);
  write('vm.env', `${binding}="${value}\nPAPERCLIP_BOARD_KEY=still inside the value"\n`);
  const found = check();
  assert.equal(found.status, 1);
  assert.equal(found.stderr, '');
  assert.match(found.stdout, /vm-env\[1\] PAPERCLIP_API_KEY/);
  assert.ok(!found.stdout.includes(value));
  assert.ok(!found.stdout.includes('vm-env[1] PAPERCLIP_BOARD_KEY'));

  write('agent.json', value);
  const failed = check(value);
  assert.equal(failed.status, 2);
  assert.ok(!(failed.stdout + failed.stderr).includes(value));
});
