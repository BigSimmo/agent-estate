import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { LABEL, answer, hasChatgpt } from './cloud-chatgpt.mjs';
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
      env*) printf '{"text":"%s","tools":[]}' "$(env | cut -d= -f1 | sort | tr '\\n' ' ')" ;;
      *) echo '{"text":"four","tools":[]}' ;;
    esac`, { mode: 0o755 });
  const env = { SWITCHBOARD_PLANS: root, SWITCHBOARD_STATE: root, PATH: process.env.PATH, HERMES_CLOUD_SSH_HOST: 'h' };
  if (login) {
    writeFileSync(join(root, 'chatgpt', 'ready'), 'x');
    mkdirSync(join(root, 'chatgpt', 'hermes'));
    writeFileSync(join(root, 'chatgpt', 'hermes', 'auth.json'), '{}');
  }
  const asked = [], said = [];
  const ask = (agent, question, limit) => answer(agent, `${question}\n`, {
    env, limit, write: line => said.push(JSON.parse(line).text), fallback: async (q, e, l, label) => { asked.push(label); return 0; },
  });
  return { env, ask, asked, said };
}

test('answers on its own login, says so for Hermes Local, and passes on no other setting', { skip }, async t => {
  const { ask, asked, said } = server(t);
  assert.equal(await ask('codex', 'two plus two?'), 0);
  assert.equal(await ask('hermes-local', 'two plus two?'), 0);
  await ask('codex', 'env');
  assert.deepEqual(said.slice(0, 2), ['four', `${LABEL}four`]);
  assert.doesNotMatch(said[2], /SSH|SWITCHBOARD/);
  assert.equal(await ask('hermes-cloud', 'two plus two?'), 1);
  assert.deepEqual(asked, []);
});

test('asks Hermes Cloud when it cannot answer, but not when the plan is used up', { skip }, async t => {
  const { ask, asked, said } = server(t);
  assert.equal(await ask('codex', 'used'), 75);
  assert.deepEqual(asked, []);
  assert.equal(await ask('codex', 'out'), 0);
  assert.equal(await ask('hermes-local', 'broken'), 0);
  assert.equal(await ask('codex', 'slow', 200), 0);
  assert.deepEqual(asked, ['', '[Hermes Local, answered by Hermes Cloud, text only] ', '']);
  assert.deepEqual(said, []);
});

test('the line uses this route only for Codex and Hermes Local, and only once this server is signed in', { skip }, t => {
  for (const login of [false, true]) {
    const { env } = server(t, { login });
    assert.equal(hasChatgpt(env), login);
    const started = [];
    const recipes = createCloudRecipes(env, (program, args) => { started.push(args.map(a => a.split('/').pop())); return spawn('true'); });
    for (const agent of ['codex', 'hermes-local', 'hermes-cloud']) recipes.start(agent);
    const program = login ? 'cloud-chatgpt.mjs' : 'cloud-hermes.mjs';
    assert.deepEqual(started, [[program, 'codex'], [program, 'hermes-local'], ['cloud-hermes.mjs']]);
  }
});
