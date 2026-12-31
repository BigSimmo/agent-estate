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
