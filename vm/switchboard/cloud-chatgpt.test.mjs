import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { LABEL, answer, hasLogin } from './cloud-chatgpt.mjs';
import { createCloudRecipes } from './cloud-line.mjs';

const skip = process.platform === 'win32' && 'runs on the Linux server only';

// A stand-in for the server's own Python. The question tells it what to do.
function server(t, { login = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cloud-chatgpt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'chatgpt', 'python', 'bin'), { recursive: true });
  writeFileSync(join(root, 'chatgpt', 'python', 'bin', 'python3.14'), `#!/bin/sh
    read -r q
    case "$q" in
      used*) exit 75 ;; broken*) echo no ;; out*) exit 3 ;; slow*) exec sleep 20 ;;
      who*) printf '{"text":"%s","tools":[]}' "\${7:-none}" ;;
      env*) printf '{"text":"%s","tools":[]}' "$(env | cut -d= -f1 | sort | tr '\\n' ' ')" ;;
      *) echo '{"text":"four","tools":[]}' ;;
    esac`, { mode: 0o755 });
  const env = { SWITCHBOARD_PLANS: root, SWITCHBOARD_STATE: root, PATH: process.env.PATH, HERMES_CLOUD_SSH_HOST: 'h' };
  if (login) {
    writeFileSync(join(root, 'chatgpt', 'ready'), 'x');
    for (const name of ['hermes', 'hermes-grok']) {
      mkdirSync(join(root, 'chatgpt', name));
      writeFileSync(join(root, 'chatgpt', name, 'auth.json'), '{}');
    }
  }
  const said = [];
  const ask = (agent, question, limit) => answer(agent, `${question}\n`, {
    env, limit, write: line => said.push(JSON.parse(line).text),
  });
  return { root, env, ask, said };
}

test('answers on its own login, says so for Hermes Local, and passes on no other setting', { skip }, async t => {
  const { ask, said } = server(t);
  assert.equal(await ask('codex', 'two plus two?'), 0);
  assert.equal(await ask('hermes-local', 'two plus two?'), 0);
  await ask('codex', 'env');
  assert.deepEqual(said.slice(0, 2), ['four', `${LABEL}four`]);
  assert.doesNotMatch(said[2], /SSH|SWITCHBOARD/);
  assert.equal(await ask('hermes-cloud', 'two plus two?'), 1);
  await ask('grok-bot', 'who');
  await ask('codex', 'who');
  assert.deepEqual(said.slice(3), ['grok', 'none']);
});

test('a failure keeps its reason and gives no answer, so the exchange can ask the PC', { skip }, async t => {
  const { ask, said } = server(t);
  assert.equal(await ask('codex', 'used'), 75);
  assert.equal(await ask('codex', 'out'), 3);
  assert.equal(await ask('hermes-local', 'broken'), 1);
  assert.equal(await ask('codex', 'slow', 200), 1);
  assert.deepEqual(said, []);
});

test('each agent waits for its own login, and none is ever answered by Hermes Cloud', { skip }, t => {
  const { root, env } = server(t);
  const started = [];
  const recipes = createCloudRecipes(env, (program, args) => { started.push([args[0].split('/').pop(), ...args.slice(1)]); return spawn('true'); });
  rmSync(join(root, 'chatgpt', 'hermes-grok', 'auth.json'));
  assert.throws(() => recipes.start('grok-bot'), /unavailable/);
  for (const agent of ['codex', 'hermes-local', 'hermes-cloud']) recipes.start(agent);
  assert.deepEqual(started, [['cloud-chatgpt.mjs', 'codex'], ['cloud-chatgpt.mjs', 'hermes-local'], ['cloud-hermes.mjs']]);
  writeFileSync(join(root, 'chatgpt', 'hermes-grok', 'auth.json'), '{}');
  recipes.start('grok-bot');
  assert.deepEqual(started.at(-1), ['cloud-chatgpt.mjs', 'grok-bot']);
  rmSync(join(root, 'chatgpt', 'hermes', 'auth.json'));
  const without = createCloudRecipes(env, () => assert.fail('started'));
  for (const agent of ['codex', 'hermes-local']) assert.throws(() => without.start(agent), /unavailable/);
  assert.equal(hasLogin('hermes-cloud', {}), true);
});
