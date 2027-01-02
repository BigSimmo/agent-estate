import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, copyFileSync, constants, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const shared = 'paperclip-completion-evidence.mjs';
const source = name => new URL(`./vm/services/${name}`, import.meta.url);
function stage(label, files) {
  const dir = mkdtempSync(join(tmpdir(), `${label}-`));
  for (const [name, src] of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    copyFileSync(src, join(dir, name), constants.COPYFILE_EXCL);
  }
  return name => pathToFileURL(join(dir, name));
}

// Every local module the installed sweeper loads, found by following its "./" imports. A hand-kept list here went
// stale each time the sweeper gained an import (paperclip-b10-gate.mjs, then paperclip-discipline.mjs), and the
// README install rows went stale with it, so a deploy that followed the README would leave the sweeper unable to start.
function sweeperModules() {
  const seen = new Set();
  const visit = name => {
    if (seen.has(name)) return;
    seen.add(name);
    const text = readFileSync(source(name), 'utf8');
    for (const [, dep] of text.matchAll(/^(?:import|export)\b[^;]*?from ['"]\.\/([\w.-]+\.mjs)['"]/gm)) visit(dep);
  };
  visit('paperclip-sweeper.mjs');
  return [...seen];
}

test('detached Windows adapter and VM sweeper both load the shipped evidence parser, not a repository fallback', async () => {
  const helper = 'paperclip-run-helper.mjs';
  const pc = stage('adapters', [[helper,new URL(`./pc/adapters/${helper}`, import.meta.url)], ['run-budget.mjs',new URL('./pc/adapters/run-budget.mjs', import.meta.url)], [shared,source(shared)]]);
  // paperclip-phi.mjs loads the patient filter from ./vendor/ beside it (/opt/paperclip/services/vendor/ on the VM)
  // and only falls back to the repository copy when run from a checkout, so the staged folder carries it too.
  const vendor = ['light-filter.mjs', 'light-finder.mjs', 'patient-filter.mjs', 'sensitive-patterns.json']
    .map(name => [`vendor/${name}`, new URL(`./pc/worker/vendor/${name}`, import.meta.url)]);
  const vm = stage('services', [...sweeperModules().map(name=>[name,source(name)]), ...vendor]);
  assert.deepEqual(readFileSync(pc(shared)),readFileSync(vm(shared)));
  const { completionProof } = await import(pc(helper));
  const { hasAssigneeProofSinceCheckout } = await import(vm('paperclip-sweeper.mjs'));
  const issue = { id:'test', status:'blocked', title:'Check one result', assigneeAgentId:'a', checkoutRunId:'r' };
  const receipt = '[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment';
  const activity = [{ action:'issue.checked_out', details:{checkoutRunId:'r'}, createdAt:'2026-01-01T00:00:00Z' }];
  const proof = body => hasAssigneeProofSinceCheckout(issue, activity, [{authorAgentId:'a', createdByRunId:'r',createdAt:'2026-01-01T00:01:00Z', body}]);
  assert.ok(completionProof(receipt,issue));
  // A board run with no lock time must not be inferred from activity alone.
  assert.equal(proof(receipt),false);
  issue.executionLockedAt = activity[0].createdAt;
  assert.equal(proof(receipt),true);
  const pending = `Status: pending\n${receipt}`;
  assert.ok(!completionProof(pending,issue));
  assert.equal(proof(pending),false);
  activity[0].details.checkoutRunId = 'prior';
  assert.equal(proof(receipt),false);
});

test('the VM cloud worker install puts the evidence parser beside its copy of the run helper', async () => {
  // Stage exactly what vm/worker/install-worker.sh copies into /opt/paperclip/worker/adapters/, then load the helper
  // from there: the repository fallback (../../vm/services) does not exist under /opt.
  const script = readFileSync(new URL('./vm/worker/install-worker.sh', import.meta.url), 'utf8');
  const shared = script.match(/^for f in ([^;]+); do\n\s+run install -m 0644 "\$ROOT\/pc\/adapters\/\$f" "\$W\/adapters\/"/m);
  assert.ok(shared, 'install-worker.sh lists the shared PC adapters it copies');
  const files = shared[1].trim().split(/\s+/).map(name => [name, new URL(`./pc/adapters/${name}`, import.meta.url)]);
  const services = [...script.matchAll(/^run install -m 0644 "\$ROOT\/vm\/services\/([\w.-]+)" "\$W\/adapters\/"$/gm)].map(m => m[1]);
  assert.deepEqual(services, ['paperclip-completion-evidence.mjs']);
  files.push(...services.map(name => [name, source(name)]));
  const worker = stage('worker-adapters', files);
  const { completionProof } = await import(worker('paperclip-run-helper.mjs'));
  assert.ok(completionProof('[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment',
    { id: 'test', status: 'blocked', title: 'Check one result', assigneeAgentId: 'a', checkoutRunId: 'r' }));
});

test('Windows worker entry can run Hermes Cloud without replacing the live shared helper', () => {
  const pc = stage('hermes-cloud-entry', [
    ['run-hermes-cloud.mjs', new URL('./pc/adapters/hermes-cloud-pc-entry.mjs', import.meta.url)],
  ]);
  const bundle = new URL('./hermes-cloud-release/', pc('run-hermes-cloud.mjs'));
  mkdirSync(bundle);
  for (const name of ['run-hermes-cloud.mjs', 'paperclip-run-helper.mjs', 'run-budget.mjs', 'codex-api-lane.mjs', 'cloud-dispatch-journal.mjs', 'dispatch-guard-retry.mjs',
    'owner-approval.mjs', 'board-notice.mjs', 'hermes-cloud-evidence.mjs', 'out-of-usage.mjs']) {
    copyFileSync(new URL(`./pc/adapters/${name}`, import.meta.url), new URL(name, bundle));
  }
  copyFileSync(source(shared), new URL(shared, bundle));
  // These remain in place for the other installed seats. The entry must not load this file.
  copyFileSync(new URL('./pc/adapters/hermes-cloud-pc-entry.mjs', import.meta.url), pc('paperclip-run-helper.mjs'));
  const stdout = execFileSync(process.execPath, [fileURLToPath(pc('run-hermes-cloud.mjs')), '--dry-run'], { encoding: 'utf8' });
  const result = JSON.parse(stdout);
  assert.equal(result.wrapper, 'run-hermes-cloud');
});

test('every local module the installed cloud adapters import is in the install list', () => {
  const script = readFileSync(new URL('./vm/worker/install-worker.sh', import.meta.url), 'utf8');
  const listed = new Set(script.match(/[\w.-]+\.mjs/g));
  for (const name of [...listed].filter(file => existsSync(new URL(`./pc/adapters/${file}`, import.meta.url)))) {
    const text = readFileSync(new URL(`./pc/adapters/${name}`, import.meta.url), 'utf8');
    for (const [, dep] of text.matchAll(/^(?:import|export)\b[^;]*?from "\.\/([\w.-]+\.mjs)"/gm)) {
      assert.ok(listed.has(dep), `${name} imports ${dep}, which install-worker.sh does not copy`);
    }
  }
});

test('every local module the sweeper imports has a README install row under /opt/paperclip/services', () => {
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const modules = sweeperModules();
  assert.ok(modules.includes(shared), 'the sweeper loads the shared evidence parser');
  for (const name of modules) {
    assert.ok(readme.includes(`| \`vm/services/${name}\` | \`/opt/paperclip/services/${name}\``),
      `the sweeper loads ${name}, which README.md does not list for /opt/paperclip/services`);
  }
});

test('every local module the installed cloud worker imports is copied beside it', () => {
  const script = readFileSync(new URL('./vm/worker/install-worker.sh', import.meta.url), 'utf8');
  const beside = new Set([...script.matchAll(/^run install .*"\$W\/"$/gm)].flatMap(([line]) => line.match(/[\w.-]+\.mjs/g) ?? []));
  const text = readFileSync(new URL('./vm/worker/paperclip-cloud-worker.mjs', import.meta.url), 'utf8');
  const deps = [...text.matchAll(/^import\b[^;]*?from "\.\/([\w.-]+\.mjs)"/gm)].map(([, dep]) => dep);
  assert.ok(deps.includes('hub-checkin.mjs'));
  for (const dep of deps) assert.ok(beside.has(dep), `paperclip-cloud-worker.mjs imports ${dep}, which install-worker.sh does not copy`);
});

test('every local module the installed lease sidecar imports is copied to /opt/paperclip/services/', () => {
  const script = readFileSync(new URL('./vm/worker/install-worker.sh', import.meta.url), 'utf8');
  // $SVC is the folder in the install lines; it is only overridden by tests, so its default must be the live path.
  assert.match(script, /^SVC="\$\{SERVICES_INSTALL_DIR:-\/opt\/paperclip\/services\}"$/m);
  const installed = new Set([...script.matchAll(/^run install .*"\$SVC\/"$/gm)].flatMap(([line]) => line.match(/[\w.-]+\.mjs/g) ?? []));
  assert.ok(installed.has('paperclip-lease-sidecar.mjs'));
  const seen = new Set();
  const visit = name => {
    if (seen.has(name)) return;
    seen.add(name);
    const text = readFileSync(source(name), 'utf8');
    for (const [, dep] of text.matchAll(/^(?:import|export)\b[^;]*?from ['"]\.\/([\w.-]+\.mjs)['"]/gm)) visit(dep);
  };
  visit('paperclip-lease-sidecar.mjs');
  for (const dep of seen) {
    assert.ok(installed.has(dep), `paperclip-lease-sidecar.mjs imports ${dep}, which install-worker.sh does not copy to /opt/paperclip/services/`);
  }
});
