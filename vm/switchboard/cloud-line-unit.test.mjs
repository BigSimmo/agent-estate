import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UNIT_PATH = path.join(HERE, 'switchboard-cloud-line.service');

test('switchboard-cloud-line.service uses optional secrets ReadOnlyPaths and start-gate backoff', () => {
  const unit = fs.readFileSync(UNIT_PATH, 'utf8');
  assert.match(unit, /^ReadOnlyPaths=-\/run\/switchboard-secrets -\/run\/paperclip-secrets -\/var\/lib\/paperclip-control$/m);
  assert.ok(fs.readFileSync(path.join(HERE, 'cloud-line-files.txt'), 'utf8').split('\n').includes('vm/worker/start-gate.sh'));
  assert.match(unit, /^StartLimitIntervalSec=1h$/m);
  assert.match(unit, /^StartLimitBurst=6$/m);
  assert.match(unit, /^ExecCondition=\+\/bin\/bash \/opt\/switchboard-line\/vm\/worker\/start-gate\.sh$/m);
  assert.match(unit, /^Environment=CLOUD_START_STATE=\/run\/switchboard-cloud-line\.starts$/m);
  assert.match(unit, /^Environment=CLOUD_START_MAX_FAILURES=5$/m);
  assert.match(unit, /^Environment=CLOUD_START_BASE_SEC=30$/m);
  assert.match(unit, /^Environment=CLOUD_START_CAP_SEC=900$/m);
  assert.match(unit, /^Environment="CLOUD_START_LABEL=The Switchboard cloud line"$/m);
  assert.match(unit, /^Environment="CLOUD_START_IMPACT=The Switchboard cloud line will not reconnect until you restart it\."$/m);
  assert.match(unit, /^TimeoutStartSec=20min$/m);
  assert.ok(unit.indexOf('ExecCondition=') < unit.indexOf('ExecStartPre='));
});

test('every file that the install scripts run from the installed line is on its list', () => {
  const read = name => fs.readFileSync(path.join(HERE, name), 'utf8');
  const files = read('cloud-line-files.txt').split('\n');
  const used = [...read('cloud-plans-install.sh').matchAll(/signin="\$LINE\/([^"]+\.mjs)"/g)].map(([, name]) => name);
  assert.deepEqual(used, ['agy-signin.mjs']);
  // Claude's sign-in runs from the checkout, beside the script.
  assert.match(read('cloud-plans-install.sh'), /signin="\$HERE\/claude-signin-quiet\.py"/);
  assert.ok(read('claude-signin-quiet.py'));
  for (const name of [...used, 'claude-answer.mjs', 'agy-answer.mjs']) assert.ok(files.includes(`vm/switchboard/${name}`), name);
  // Everything a listed file loads is listed too.
  for (const file of files.filter(name => name.endsWith('.mjs'))) {
    for (const [, target] of fs.readFileSync(path.join(HERE, '../..', file), 'utf8').matchAll(/['"](\.\.?\/[^'"\s]+\.(?:mjs|py|json))['"]/g)) {
      const needed = path.posix.join(path.posix.dirname(file), target);
      if (needed !== 'vm/switchboard/stub.mjs') assert.ok(files.includes(needed), `${file} needs ${needed}`);
    }
  }
});
