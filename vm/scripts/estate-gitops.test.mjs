import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateManifest } from './drift-check.mjs';

function runAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CAPTURE_SH = path.join(HERE, 'capture-live-config.sh');
const DRIFT_MJS = path.join(HERE, 'drift-check.mjs');
const DEPLOY_SH = path.join(HERE, 'deploy-and-record.sh');

const SECRET_NAME_RE =
  /(TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|URL|DSN|WEBHOOK|CLIENT_ID)/i;
const SYNTHETIC_SECRET = [
  'SYNTHETIC',
  'DO',
  'NOT',
  'LEAK',
  ['9f8e', '7d6c', '5b4a'].join(''),
].join('_');
const SYNTHETIC_JWT = [
  Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: 'synthetic' })).toString('base64url'),
  ['synthetic', 'Sig', 'Value', '12345'].join(''),
].join('.');
const FULL_SHA = '0123456789abcdef0123456789abcdef01234567';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
}

function parseSystemdIni(text, fileName) {
  const sections = new Set();
  let current = null;
  for (const [idx, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([A-Za-z]+)\]$/);
    if (secMatch) {
      current = secMatch[1];
      sections.add(current);
      continue;
    }
    assert.ok(current, `${fileName}:${idx + 1} directive outside INI section: ${line}`);
    assert.match(line, /^[A-Za-z][A-Za-z0-9]*=.*$/, `${fileName}:${idx + 1} invalid directive: ${line}`);
    assert.ok(!line.includes(' # NEEDS-LIVE-CONFIRMATION'), `${fileName}:${idx + 1} inline comment inside directive value`);
  }
  return sections;
}

test('F6: vm/systemd units have valid INI sections, no secrets, and safe dependency direction', () => {
  const dir = path.join(REPO_ROOT, 'vm', 'systemd');
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, [
    'paperclip-drift-check.service',
    'paperclip-drift-check.timer',
    'paperclip-guard-proxy.service',
    'paperclip-lease-sidecar.service',
    'paperclip-sweeper.service',
    'paperclip-sweeper.timer',
    'paperclip-watchdog.service',
    'paperclip-watchdog.timer',
    'paperclip.service',
  ]);

  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const sections = parseSystemdIni(text, file);
    assert.ok(sections.has('Unit'), `${file} missing [Unit]`);
    if (file.endsWith('.service')) {
      assert.ok(sections.has('Service'), `${file} missing [Service]`);
    } else {
      assert.ok(sections.has('Timer'), `${file} missing [Timer]`);
      assert.ok(sections.has('Install'), `${file} missing [Install]`);
    }
    assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text), `${file} contains JWT-like token`);
    assert.ok(!/\b(?:ghp_|sk-|xoxb-)/i.test(text), `${file} contains secret prefix`);
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*Environment=([^=]+)=(.*)$/);
      if (m && SECRET_NAME_RE.test(m[1])) {
        assert.equal(m[2].trim(), '', `${file} populates secret env ${m[1]}`);
      }
    }
  }

  const paperclipUnit = fs.readFileSync(path.join(dir, 'paperclip.service'), 'utf8');
  assert.ok(!paperclipUnit.includes('paperclip-lease-sidecar'), 'paperclip.service must not depend on lease sidecar');
  assert.match(paperclipUnit, /ExecStartPre=/, 'paperclip.service should include ExecStartPre patch chain');
});

test('F6: vm/env templates contain zero secret values and document live WIP=4 overrides', () => {
  const dir = path.join(REPO_ROOT, 'vm', 'env');
  const NON_SECRET_FLAGS = new Set(['PAPERCLIP_WORKER_TOKEN_DISABLED', 'PAPERCLIP_KEY_WARNING']);
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, [
    'paperclip-guard-proxy.env.example',
    'paperclip-lease-sidecar.env.example',
    'paperclip-sweeper.env.example',
    'paperclip.env.example',
  ]);

  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [idx, raw] of text.split(/\r?\n/).entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      assert.ok(m, `${file}:${idx + 1} invalid env line: ${line}`);
      if (SECRET_NAME_RE.test(m[1]) && !NON_SECRET_FLAGS.has(m[1])) {
        assert.equal(m[2], '', `${file}:${idx + 1} secret var ${m[1]} must be empty`);
      }
    }
  }

  const sidecarEnv = fs.readFileSync(path.join(dir, 'paperclip-lease-sidecar.env.example'), 'utf8');
  assert.match(sidecarEnv, /^PAPERCLIP_PC_GLOBAL_WIP=4$/m);
  assert.match(sidecarEnv, /^PAPERCLIP_PROJECT_WIP=4$/m);
  assert.match(sidecarEnv, /code default.*2/i);
});

test('F6: vm/cloudflared template is non-secret and routes paperclip.joshsimpson.me to loopback', () => {
  const file = path.join(REPO_ROOT, 'vm', 'cloudflared', 'config.yml.example');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /hostname:\s*paperclip\.joshsimpson\.me/);
  assert.match(text, /service:\s*http:\/\/127\.0\.0\.1:\d+/);
  assert.match(text, /# NEEDS-LIVE-CONFIRMATION/);
  assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text));
  assert.ok(!/tunnel-token\s*:/i.test(text));
});

test('F7: capture-live-config.sh defaults to dry-run and redacts secrets while keeping numeric WIP vars', () => {
  const tmp = mkTmp('m3-capture-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outDry = path.join(tmp, 'out-dry');
    const outApply = path.join(tmp, 'out-apply');

    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip-lease-sidecar.service'),
      '[Unit]\nDescription=Sidecar\n[Service]\nExecStart=/usr/bin/node /opt/paperclip/services/paperclip-lease-sidecar.mjs\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip-sweeper.timer'),
      '[Unit]\nDescription=Sweeper timer\n[Timer]\nOnUnitActiveSec=30min\n[Install]\nWantedBy=timers.target\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/cloudflared.service'),
      `[Unit]\nDescription=cloudflared\n[Service]\nEnvironment="TUNNEL_TOKEN=${SYNTHETIC_JWT}"\nExecStart=/usr/bin/cloudflared tunnel run --token ${SYNTHETIC_JWT}\n`,
    );
    writeFile(path.join(liveRoot, 'etc/systemd/system/sshd.service'), '[Unit]\nDescription=SSH\n');
    writeFile(
      path.join(liveRoot, 'etc/paperclip/paperclip-lease-sidecar.env'),
      [
        '# sensitive comment with ' + SYNTHETIC_SECRET,
        'PAPERCLIP_SIDECAR_PORT=3102',
        'PAPERCLIP_PC_GLOBAL_WIP=4',
        'PAPERCLIP_PROJECT_WIP=4',
        'PAPERCLIP_SIDECAR_STATE_FILE=/var/lib/paperclip-lease-sidecar/state.json',
        `PAPERCLIP_AUTOMATION_KEY=${SYNTHETIC_SECRET}`,
        `PAPERCLIP_WORKER_TOKEN="${SYNTHETIC_SECRET}"`,
        `CUSTOM_SECRET="${SYNTHETIC_SECRET}_line1\nline2_${SYNTHETIC_SECRET}"`,
        `MY_PASSWORD=${SYNTHETIC_SECRET}`,
        `DB_PASS=${SYNTHETIC_SECRET}`,
        `OAUTH_AUTH=${SYNTHETIC_SECRET}`,
        `API_CREDENTIAL=${SYNTHETIC_SECRET}`,
        `HEALTHCHECKS_URL=https://hc-ping.com/${SYNTHETIC_SECRET}`,
        `DATABASE_DSN=postgres://u:${SYNTHETIC_SECRET}@127.0.0.1/db`,
        `ALERT_WEBHOOK=https://example.invalid/${SYNTHETIC_SECRET}`,
        `GOOGLE_CLIENT_ID=${SYNTHETIC_SECRET}`,
        `UNLISTED_OPAQUE=${SYNTHETIC_SECRET}`,
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/cloudflared/config.yml'),
      [
        `tunnel: ${SYNTHETIC_JWT}`,
        'credentials-file: /etc/cloudflared/11111111-2222-3333-4444-555555555555.json',
        `tunnel-token: ${SYNTHETIC_SECRET}`,
        'ingress:',
        '  - hostname: paperclip.joshsimpson.me',
        '    service: http://127.0.0.1:3101',
        '  - service: http_status:404',
      ].join('\n') + '\n',
    );
    writeFile(path.join(liveRoot, 'etc/cloudflared/11111111-2222-3333-4444-555555555555.json'), `{"TunnelSecret":"${SYNTHETIC_SECRET}"}\n`);

    // Default dry-run creates nothing and never prints secrets.
    const dry = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outDry], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.existsSync(outDry), false);
    assert.ok(!dry.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!dry.stdout.includes(SYNTHETIC_JWT));

    // Safe flag wins when both --apply and --dry-run are supplied.
    const both = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outDry, '--apply', '--dry-run'], { encoding: 'utf8' });
    assert.equal(both.status, 0, both.stderr);
    assert.equal(fs.existsSync(outDry), false);

    // Apply captures units and redacts secrets.
    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!run.stdout.includes(SYNTHETIC_JWT));
    assert.ok(!run.stderr.includes(SYNTHETIC_SECRET));

    assert.ok(fs.existsSync(path.join(outApply, 'systemd/paperclip-lease-sidecar.service')));
    assert.ok(fs.existsSync(path.join(outApply, 'systemd/paperclip-sweeper.timer')));
    assert.ok(!fs.existsSync(path.join(outApply, 'systemd/sshd.service')));
    assert.ok(!fs.existsSync(path.join(outApply, 'cloudflared/11111111-2222-3333-4444-555555555555.json')));

    const capturedEnv = fs.readFileSync(path.join(outApply, 'env/paperclip-lease-sidecar.env.example'), 'utf8');
    assert.match(capturedEnv, /^PAPERCLIP_SIDECAR_PORT=3102$/m);
    assert.match(capturedEnv, /^PAPERCLIP_PC_GLOBAL_WIP=4$/m);
    assert.match(capturedEnv, /^PAPERCLIP_PROJECT_WIP=4$/m);
    assert.ok(!capturedEnv.includes(SYNTHETIC_SECRET));
    assert.ok(!capturedEnv.includes('line2_'));
    assert.match(capturedEnv, /^PAPERCLIP_AUTOMATION_KEY=$/m);
    assert.match(capturedEnv, /^GOOGLE_CLIENT_ID=$/m);
    assert.match(capturedEnv, /^UNLISTED_OPAQUE=$/m);

    const capturedCf = fs.readFileSync(path.join(outApply, 'cloudflared/config.yml.example'), 'utf8');
    assert.match(capturedCf, /^credentials-file: \/etc\/cloudflared\/11111111-2222-3333-4444-555555555555\.json$/m);
    assert.ok(!capturedCf.includes(SYNTHETIC_JWT));
    assert.ok(!capturedCf.includes(SYNTHETIC_SECRET));

    const capturedCfUnit = fs.readFileSync(path.join(outApply, 'systemd/cloudflared.service'), 'utf8');
    assert.ok(!capturedCfUnit.includes(SYNTHETIC_JWT));
    assert.match(capturedCfUnit, /--token <REDACTED>/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7: drift-check.mjs generates deterministic manifests, classifies drift states, and posts Edge Hub check-in', async () => {
  const tmp = mkTmp('m3-drift-');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const repoDir = path.join(tmp, 'repo');
    const liveRoot = path.join(tmp, 'live');
    const manifestPath = path.join(tmp, 'manifest.json');

    writeFile(path.join(repoDir, 'vm/services/same.mjs'), 'export const same = 1;\n');
    writeFile(path.join(repoDir, 'vm/services/drifted.mjs'), 'export const v = 1;\n');
    writeFile(path.join(repoDir, 'vm/services/ignored.test.mjs'), '// test\n');
    writeFile(path.join(repoDir, 'vm/worker/worker.mjs'), 'export const w = 1;\n');
    writeFile(path.join(repoDir, 'vm/systemd/paperclip.service'), '[Unit]\nDescription=p\n');

    // Deterministic across runs & excludes *.test.mjs.
    const m1 = JSON.stringify(generateManifest(repoDir), null, 2);
    const m2 = execFileSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', repoDir], { encoding: 'utf8' }).trim();
    assert.equal(m1, m2);
    assert.ok(!m1.includes('ignored.test.mjs'));
    execFileSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', repoDir, '--out', manifestPath], { encoding: 'utf8' });

    // Clean live root -> ok, exit 0, Hub check-in ok.
    writeFile(path.join(liveRoot, 'opt/paperclip/services/same.mjs'), 'export const same = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/drifted.mjs'), 'export const v = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/worker/worker.mjs'), 'export const w = 1;\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/paperclip.service'), '[Unit]\nDescription=p\n');

    const cleanRun = await runAsync(
      process.execPath,
      [
        DRIFT_MJS,
        '--check',
        '--manifest', manifestPath,
        '--live-root', liveRoot,
        '--fail-on-drift',
        '--json',
        '--report-hub',
        '--hub-url', `http://127.0.0.1:${port}/api/checkin`,
      ],
      { env: { ...process.env, EDGE_HUB_CHECKIN_KEY: SYNTHETIC_SECRET } },
    );
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    const cleanJson = JSON.parse(cleanRun.stdout);
    assert.equal(cleanJson.ok, true);
    assert.deepEqual(cleanJson.counts, { identical: 4, drifted: 0, live_only: 0, missing_live: 0 });
    assert.equal(cleanJson.hubReport.sent, true);
    assert.ok(!cleanRun.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!cleanRun.stderr.includes(SYNTHETIC_SECRET));

    // Mutate live root: drift one file, remove one file, add live-only service and unit.
    writeFile(path.join(liveRoot, 'opt/paperclip/services/drifted.mjs'), 'export const v = 2;\n');
    fs.rmSync(path.join(liveRoot, 'opt/paperclip/worker/worker.mjs'));
    writeFile(path.join(liveRoot, 'opt/paperclip/services/extra.mjs'), 'export const x = 1;\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/paperclip-extra.service'), '[Unit]\nDescription=extra\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/sshd.service'), '[Unit]\nDescription=os-unit\n');

    const driftRun = await runAsync(
      process.execPath,
      [
        DRIFT_MJS,
        '--check',
        '--manifest', manifestPath,
        '--live-root', liveRoot,
        '--fail-on-drift',
        '--json',
        '--report-hub',
        '--hub-url', `http://127.0.0.1:${port}/api/checkin`,
      ],
      { env: { ...process.env, EDGE_HUB_CHECKIN_KEY: SYNTHETIC_SECRET } },
    );
    assert.equal(driftRun.status, 1);
    const driftJson = JSON.parse(driftRun.stdout);
    assert.equal(driftJson.ok, false);
    assert.deepEqual(driftJson.counts, { identical: 2, drifted: 1, live_only: 2, missing_live: 1 });
    assert.ok(!driftRun.stdout.includes(SYNTHETIC_SECRET));

    // Verify Edge Hub POST payload shape and secret hygiene.
    assert.equal(received.length, 2);
    for (const [idx, req] of received.entries()) {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/checkin');
      assert.equal(req.auth, `Bearer ${SYNTHETIC_SECRET}`);
      assert.equal(req.body.agent, 'paperclip-vm-drift');
      assert.equal(req.body.kind, 'service');
      assert.equal(req.body.status, idx === 0 ? 'ok' : 'warn');
      assert.equal(req.body.lane, 'system');
      assert.equal(typeof req.body.interval_min, 'number');
      assert.ok(req.body.interval_min >= 1 && req.body.interval_min <= 1440);
      assert.equal(typeof req.body.host, 'string');
      assert.ok(req.body.note.length <= 200);
      assert.ok(!JSON.stringify(req.body).includes(SYNTHETIC_SECRET));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8: deploy-and-record.sh dry-run, guard gate, backup+verify+gh record, rollback, and undo', () => {
  const tmp = mkTmp('m3-deploy-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const ghLog = path.join(tmp, 'gh-calls.jsonl');
    const fakeGh = path.join(tmp, 'fake-gh.sh');

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/added.mjs'), 'export const added = true;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-guard-proxy.mjs'), 'export const guard = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-phi.mjs'), 'export const phi = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-upload-scan.mjs'), 'export const scan = 2;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');

    writeFile(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
GH_STDIN=""
if [[ "$*" == *"--input -"* ]]; then
  GH_STDIN="$(cat)"
fi
GH_STDIN="$GH_STDIN" node -e 'const fs=require("fs"); fs.appendFileSync(process.argv[1], JSON.stringify({args:process.argv.slice(2), stdin:process.env.GH_STDIN||""})+"\\n");' "${ghLog}" "$@"
if [[ "$*" == *"/statuses"* ]]; then
  echo '{}'
else
  echo '424242'
fi
`,
      0o755,
    );

    // 1. Dry-run makes zero changes and never calls gh.
    const dry = spawnSync('bash', [
      DEPLOY_SH,
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs',
      '--commit', FULL_SHA,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(ghLog), false);

    // 2. Guard/safety files are refused without --confirm-guard-approval.
    for (const guardFile of ['paperclip-guard-proxy.mjs', 'paperclip-phi.mjs', 'paperclip-upload-scan.mjs']) {
      const refused = spawnSync('bash', [
        DEPLOY_SH,
        '--apply',
        '--src-root', srcRoot,
        '--live-root', liveRoot,
        '--files', `vm/services/${guardFile}`,
      ], { encoding: 'utf8' });
      assert.notEqual(refused.status, 0, `${guardFile} must be refused`);
      assert.match(refused.stderr, /--confirm-guard-approval/);
      assert.equal(fs.existsSync(path.join(liveRoot, `opt/paperclip/services/${guardFile}`)), false);
    }

    // 3. Failing --verify-cmd triggers automatic rollback and does NOT call gh.
    const failVerify = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs',
      '--commit', FULL_SHA,
      '--verify-cmd', 'exit 1',
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(failVerify.status, 0);
    assert.match(failVerify.stderr, /ROLLED BACK/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(ghLog), false);

    // 4. Passing --apply + --verify-cmd + --signin-check-cmd + --record-github backs up, installs, prints undo, and records deployment verbatim.
    const okDeploy = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--verify-cmd', 'test -f "$DEPLOY_LIVE_ROOT/opt/paperclip/services/added.mjs"',
      '--signin-check-cmd', 'test -f "$DEPLOY_LIVE_ROOT/opt/paperclip/services/paperclip-guard-proxy.mjs"',
      '--gh-bin', fakeGh,
      '--confirm-guard-approval',
      '--activate-cmd', 'true',
      '--record-github',
      '--description', 'installed on vm: m3 test',
    ], { encoding: 'utf8' });
    assert.equal(okDeploy.status, 0, okDeploy.stderr);
    assert.match(okDeploy.stdout, /SIGN-IN CHECK OK/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs'), 'utf8'), 'export const added = true;\n');
    assert.match(okDeploy.stdout, /Undo in one step: .*--undo /);

    const backupMatch = okDeploy.stdout.match(/^BACKUP (.+)$/m);
    assert.ok(backupMatch, 'expected BACKUP path output');
    const bkDir = backupMatch[1].trim();

    const calls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args[0], 'api');
    assert.equal(calls[0].args[1], 'repos/BigSimmo/agent-estate/deployments');
    const createBody = JSON.parse(calls[0].stdin);
    assert.deepEqual(createBody, {
      ref: FULL_SHA,
      environment: 'production',
      auto_merge: false,
      required_contexts: [],
      description: 'installed on vm: m3 test',
    });
    assert.deepEqual(calls[1].args, [
      'api',
      'repos/BigSimmo/agent-estate/deployments/424242/statuses',
      '-f', 'state=success',
      '-f', 'environment=production',
    ]);

    // 5a. Explicit --dry-run with --undo previews actions and leaves all files untouched.
    const undoDry = spawnSync('bash', [
      DEPLOY_SH,
      '--live-root', liveRoot,
      '--dry-run',
      '--undo', bkDir,
    ], { encoding: 'utf8' });
    assert.equal(undoDry.status, 0, undoDry.stderr);
    assert.match(undoDry.stdout, /WOULD RESTORE opt\/paperclip\/services\/app\.mjs/);
    assert.match(undoDry.stdout, /WOULD REMOVE opt\/paperclip\/services\/added\.mjs/);
    assert.match(undoDry.stdout, /WOULD REMOVE opt\/paperclip\/services\/paperclip-guard-proxy\.mjs/);
    assert.match(undoDry.stdout, /DRY RUN: nothing was changed/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), true);
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs')), true);

    // 5b. One-step undo restores previous file and removes newly added files.
    const undo = spawnSync('bash', [DEPLOY_SH, '--live-root', liveRoot, '--undo', bkDir], { encoding: 'utf8' });
    assert.equal(undo.status, 0, undo.stderr);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7 regression: capture-live-config.sh redacts every assignment in multi-assignment and continued systemd Environment= directives', () => {
  const tmp = mkTmp('m3-capture-env-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outApply = path.join(tmp, 'out');
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip.service'),
      [
        '[Unit]',
        'Description=Paperclip',
        '[Service]',
        `Environment=PORT=3100 "API_KEY=${SYNTHETIC_SECRET}"`,
        `Environment="A=1" "TOKEN=${SYNTHETIC_SECRET}"`,
        `Environment=HOST=127.0.0.1 PASS=${SYNTHETIC_SECRET} 'AUTH=${SYNTHETIC_SECRET}'`,
        `Environment=LOG=info SECRET_VAL="space ${SYNTHETIC_SECRET}"`,
        `Environment="CUSTOM_HEADER=${SYNTHETIC_JWT}"`,
        `Environment="TUNNEL_TOKEN=${SYNTHETIC_JWT}"`,
        'Environment=KEEP=ok \\',
        `  "CLIENT_SECRET=${SYNTHETIC_SECRET}"`,
        'Environment="API_KEY=part1 \\',
        `  ${SYNTHETIC_SECRET}" "KEEP_Q=ok"`,
        'Environment=TOKEN="part1 \\',
        `  ${SYNTHETIC_SECRET}"`,
        'Environment="AUTH_KEY=part1 \\',
        '# inline continuation comment',
        `  ${SYNTHETIC_SECRET}"`,
        'Environment=SECRET_VAL=part1\\',
        `${SYNTHETIC_SECRET} KEEP_U=ok`,
        'ExecStart=/usr/bin/node /opt/paperclip/server.mjs',
      ].join('\n') + '\n',
    );

    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!run.stdout.includes(SYNTHETIC_JWT));

    const unit = fs.readFileSync(path.join(outApply, 'systemd/paperclip.service'), 'utf8');
    assert.ok(!unit.includes(SYNTHETIC_SECRET), 'secret leaked in captured systemd unit');
    assert.ok(!unit.includes(SYNTHETIC_JWT), 'JWT leaked in captured systemd unit');
    assert.ok(!unit.includes('part1'), 'secret continuation prefix leaked in captured systemd unit');
    assert.match(unit, /^Environment=PORT=3100 "API_KEY="$/m);
    assert.match(unit, /^Environment="A=1" "TOKEN="$/m);
    assert.match(unit, /^Environment=HOST=127\.0\.0\.1 PASS= 'AUTH='$/m);
    assert.match(unit, /^Environment=LOG=info SECRET_VAL=$/m);
    assert.match(unit, /^Environment="CUSTOM_HEADER=<REDACTED>"$/m);
    assert.match(unit, /^Environment="TUNNEL_TOKEN="$/m);
    assert.match(unit, /^Environment=KEEP=ok "CLIENT_SECRET="$/m);
    assert.match(unit, /^Environment="API_KEY=" "KEEP_Q=ok"$/m);
    assert.match(unit, /^Environment=TOKEN=$/m);
    assert.match(unit, /^Environment="AUTH_KEY="$/m);
    assert.match(unit, /^Environment=SECRET_VAL= KEEP_U=ok$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh propagates manifest parser failures before installing any files', () => {
  const tmp = mkTmp('m3-manifest-fail-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const badJson = path.join(tmp, 'bad.json');
    const partialManifest = path.join(tmp, 'partial.json');

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/added.mjs'), 'export const added = true;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');

    writeFile(badJson, '{not valid json\n');
    const resBad = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--manifest', badJson,
    ], { encoding: 'utf8' });
    assert.notEqual(resBad.status, 0);
    assert.match(resBad.stderr, /invalid manifest/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);

    writeFile(
      partialManifest,
      JSON.stringify({
        entries: [
          { repoPath: 'vm/services/app.mjs', livePath: 'opt/paperclip/services/app.mjs' },
          { repoPath: 'vm/services/added.mjs' },
        ],
      }),
    );
    const resPartial = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--manifest', partialManifest,
    ], { encoding: 'utf8' });
    assert.notEqual(resPartial.status, 0);
    assert.match(resPartial.stderr, /invalid manifest/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh requires activation and sign-in check for guard-proxy deploys and reactivates on rollback', () => {
  const tmp = mkTmp('m3-guard-signin-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const ghLog = path.join(tmp, 'gh-calls.jsonl');
    const phaseLog = path.join(tmp, 'phases.log');
    const runningFile = path.join(tmp, 'running.mjs');
    const fakeGh = path.join(tmp, 'fake-gh.sh');
    const activateCmd = `echo "$DEPLOY_PHASE" >> "${phaseLog}" && cp "$DEPLOY_LIVE_ROOT/opt/paperclip/services/paperclip-guard-proxy.mjs" "${runningFile}"`;

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-guard-proxy.mjs'), 'export const guard = 2;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'export const guard = 1;\n');
    writeFile(runningFile, 'export const guard = 1;\n');
    writeFile(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"--input -"* ]]; then
  cat >/dev/null
fi
echo "$@" >> "${ghLog}"
echo '424242'
`,
      0o755,
    );

    // 0. Missing --activate-cmd is refused in both dry-run and apply without touching files.
    for (const modeArgs of [['--dry-run'], ['--apply']]) {
      const noActivate = spawnSync('bash', [
        DEPLOY_SH,
        ...modeArgs,
        '--src-root', srcRoot,
        '--live-root', liveRoot,
        '--files', 'vm/services/paperclip-guard-proxy.mjs',
        '--confirm-guard-approval',
      ], { encoding: 'utf8' });
      assert.notEqual(noActivate.status, 0);
      assert.match(noActivate.stderr, /--activate-cmd/);
      assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');
    }

    // 1. Failing --signin-check-cmd rolls back, reactivates v1 with DEPLOY_PHASE=rollback, and does NOT record a GitHub deployment.
    const failCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--signin-check-cmd', `grep -q "guard = 2" "${runningFile}" && exit 1`,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(failCheck.status, 0);
    assert.match(failCheck.stderr, /sign-in check failed/);
    assert.match(failCheck.stderr, /ROLLED BACK: previous files restored and reactivated/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 1;\n');
    assert.deepEqual(fs.readFileSync(phaseLog, 'utf8').trim().split('\n'), ['activate', 'rollback']);
    assert.equal(fs.existsSync(ghLog), false);

    // 2. Failing reactivation on rollback reports ROLLBACK INCOMPLETE.
    const failRollbackActivate = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/paperclip-guard-proxy.mjs',
      '--confirm-guard-approval',
      '--activate-cmd', 'test "$DEPLOY_PHASE" = "activate"',
      '--signin-check-cmd', 'exit 1',
    ], { encoding: 'utf8' });
    assert.notEqual(failRollbackActivate.status, 0);
    assert.match(failRollbackActivate.stderr, /ROLLBACK INCOMPLETE/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');

    // 3. Missing vm/scripts/check-signin-passes.mjs (with no override) rolls back and does NOT record a GitHub deployment.
    const missingCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(missingCheck.status, 0);
    assert.match(missingCheck.stderr, /missing required sign-in check script/);
    assert.match(missingCheck.stderr, /ROLLED BACK: previous files restored and reactivated/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 1;\n');
    assert.equal(fs.existsSync(ghLog), false);

    // 4. Passing activation + sign-in check verifies the newly activated version 2 and records GitHub deployment.
    const passCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--signin-check-cmd', `grep -q "guard = 2" "${runningFile}"`,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.equal(passCheck.status, 0, passCheck.stderr);
    assert.match(passCheck.stdout, /ACTIVATE OK/);
    assert.match(passCheck.stdout, /SIGN-IN CHECK OK/);
    assert.match(passCheck.stdout, /--activate-cmd/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 2;\n');
    assert.equal(fs.existsSync(ghLog), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh maps existing systemd unit and drop-in sources to etc/systemd/system and rejects invalid unit paths', () => {
  const tmp = mkTmp('m3-unit-map-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const unitFiles = [
      'vm/services/paperclip-cloud-schedule-list.service',
      'vm/services/paperclip-cloud-schedule-list.timer',
      'vm/services/paperclip-hub-estop-relay.service.d/agent-socket.conf',
      'vm/worker/systemd/paperclip-cloud-worker.service',
    ];
    for (const rel of unitFiles) {
      writeFile(path.join(srcRoot, rel), '[Unit]\nDescription=unit\n');
    }
    writeFile(path.join(srcRoot, 'vm/worker/systemd/cloud-worker.env.example'), 'FOO=bar\n');

    const dry = spawnSync('bash', [
      DEPLOY_SH,
      '--dry-run',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', unitFiles.join(','),
    ], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /vm\/services\/paperclip-cloud-schedule-list\.service -> etc\/systemd\/system\/paperclip-cloud-schedule-list\.service/);
    assert.match(dry.stdout, /vm\/services\/paperclip-cloud-schedule-list\.timer -> etc\/systemd\/system\/paperclip-cloud-schedule-list\.timer/);
    assert.match(dry.stdout, /vm\/services\/paperclip-hub-estop-relay\.service\.d\/agent-socket\.conf -> etc\/systemd\/system\/paperclip-hub-estop-relay\.service\.d\/agent-socket\.conf/);
    assert.match(dry.stdout, /vm\/worker\/systemd\/paperclip-cloud-worker\.service -> etc\/systemd\/system\/paperclip-cloud-worker\.service/);

    const badEnv = spawnSync('bash', [
      DEPLOY_SH,
      '--dry-run',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/worker/systemd/cloud-worker.env.example',
    ], { encoding: 'utf8' });
    assert.notEqual(badEnv.status, 0);
    assert.match(badEnv.stderr, /unsupported file under vm\/worker\/systemd\//);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
