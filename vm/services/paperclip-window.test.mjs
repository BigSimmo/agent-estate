import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate, guardPaths, loadConfig, ownerWordsPaths, topPaths } from '../../tools/guard-review/guard-review.mjs';

test('a policy-only PR needs independent review and exact-head owner approval', () => {
  const source = readFileSync(new URL('./install-alert-routes.sh', import.meta.url), 'utf8');
  const path = source.match(/\$sha\/(vm\/services\/[^"]+)"/)?.[1];
  assert.equal(path, 'vm/services/paperclip-window-owner-approval.conf');
  const files = [path];
  const config = loadConfig();
  for (const classify of [guardPaths, topPaths, ownerWordsPaths]) {
    assert.deepEqual(classify(files, config), files);
  }
  const pr = { head: { sha: 'a'.repeat(40) }, user: { login: 'author' }, body: 'AUTHOR-AGENT: author' };
  const result = evaluate({ pr, files, config, comments: [], reviews: [],
    patches: new Map([[path, '@@ -1 +1 @@\n-normal\n+disabled']]) });
  assert.equal(result.state, 'failure');
});
