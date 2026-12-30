import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { DEFAULT_SWITCHES } from './filter-switches.mjs';
import {
  HUB_AGENT_ID,
  PAPERCLIP_SWITCHES,
  REQUIRED_ON_SWITCHES,
  checkFilterSwitches,
  reportHub,
} from './paperclip-filter-health.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT = new URL('./paperclip-filter-health.mjs', import.meta.url).pathname;

function withTempFile(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'filter-health-test-'));
  const file = path.join(dir, 'filter-switches.json');
  return Promise.resolve().then(() => fn(file)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('missing or corrupt filter-switches.json fails closed', async () => {
  await withTempFile(async (file) => {
    const missing = checkFilterSwitches({ filePath: file });
    assert.equal(missing.status, 'fail');
    assert.equal(missing.fileStatus, 'missing');

    for (const bad of ['{broken', '[]', 'null', '"text"', '42']) {
      writeFileSync(file, bad, 'utf8');
      const r = checkFilterSwitches({ filePath: file });
      assert.equal(r.status, 'fail', bad);
      assert.equal(r.fileStatus, 'corrupt', bad);
    }
  });
});

test('healthy DEFAULT_SWITCHES passes with paperclip_* marked intentional_off_per_josh_12', async () => {
  await withTempFile(async (file) => {
    writeFileSync(file, JSON.stringify({ ...DEFAULT_SWITCHES }), 'utf8');
    const r = checkFilterSwitches({ filePath: file });
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.violations, []);
    for (const name of REQUIRED_ON_SWITCHES) {
      assert.equal(r.requiredSwitches[name].rawValue, true);
      assert.equal(r.requiredSwitches[name].effectiveValue, true);
      assert.equal(r.requiredSwitches[name].state, 'ok');
    }
    for (const name of PAPERCLIP_SWITCHES) {
      assert.equal(r.paperclipSwitches[name].rawValue, false);
      assert.equal(r.paperclipSwitches[name].state, 'intentional_off_per_josh_12');
    }
  });
});

test('any hardline or core expected-on filter set false in raw file fails', async () => {
  await withTempFile(async (file) => {
    for (const name of REQUIRED_ON_SWITCHES) {
      writeFileSync(file, JSON.stringify({ ...DEFAULT_SWITCHES, [name]: false }), 'utf8');
      const r = checkFilterSwitches({ filePath: file });
      assert.equal(r.status, 'fail', name);
      assert.ok(r.violations.includes(name), `expected ${name} in violations`);
      if (name === 'mail_wa_health_draft_only' || name === 'outbound_secret_filter') {
        assert.equal(r.requiredSwitches[name].rawValue, false);
        assert.equal(r.requiredSwitches[name].effectiveValue, true);
        assert.equal(r.requiredSwitches[name].state, 'hardline_tampered_false');
      } else {
        assert.equal(r.requiredSwitches[name].state, 'disabled');
      }
    }

    writeFileSync(file, JSON.stringify({ ...DEFAULT_SWITCHES, memory_patient_filter: 'true' }), 'utf8');
    const badType = checkFilterSwitches({ filePath: file });
    assert.equal(badType.status, 'fail');
    assert.ok(badType.violations.includes('memory_patient_filter:invalid_type'));
  });
});

test('paperclip_* default off fails only when --require-paperclip-filters or PAPERCLIP_REQUIRE_FILTERS=1', async () => {
  await withTempFile(async (file) => {
    writeFileSync(file, JSON.stringify({ ...DEFAULT_SWITCHES }), 'utf8');

    const envReq = checkFilterSwitches({ filePath: file, env: { PAPERCLIP_REQUIRE_FILTERS: '1' } });
    assert.equal(envReq.status, 'fail');
    assert.equal(envReq.violations.length, 3);
    for (const name of PAPERCLIP_SWITCHES) {
      assert.equal(envReq.paperclipSwitches[name].state, 'required_but_off');
    }

    let exitCode = 0;
    let stdout = '';
    try {
      await execFileAsync(process.execPath, [SCRIPT, '--path', file, '--json', '--require-paperclip-filters']);
    } catch (err) {
      exitCode = err.code;
      stdout = err.stdout;
    }
    assert.equal(exitCode, 1);
    assert.equal(JSON.parse(stdout).status, 'fail');

    writeFileSync(file, JSON.stringify({
      ...DEFAULT_SWITCHES,
      paperclip_privacy_filter: true,
      paperclip_secret_filter: true,
      paperclip_upload_scan: true,
    }), 'utf8');
    const { stdout: okOut } = await execFileAsync(process.execPath, [SCRIPT, '--path', file, '--json', '--require-paperclip-filters']);
    const okJson = JSON.parse(okOut);
    assert.equal(okJson.status, 'ok');
    assert.ok(Object.values(okJson.paperclipSwitches).every((s) => s.state === 'enabled'));
  });
});

test('uses JOSH_FILTER_SWITCHES_PATH by default and reports cleanly to Edge Hub mock', async () => {
  await withTempFile(async (file) => {
    writeFileSync(file, JSON.stringify({ ...DEFAULT_SWITCHES }), 'utf8');
    const canaryKey = 'hub_filter_canary_11223344';
    const received = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const { stdout } = await execFileAsync(process.execPath, [SCRIPT, '--json', '--report-hub'], {
        env: {
          ...process.env,
          JOSH_FILTER_SWITCHES_PATH: file,
          EDGE_HUB_CHECKIN_URL: `http://127.0.0.1:${port}/api/checkin`,
          EDGE_HUB_CHECKIN_KEY: canaryKey,
        },
      });
      assert.ok(!stdout.includes(canaryKey));
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.hubCheckin.sent, true);
      assert.equal(received.length, 1);
      assert.equal(received[0].url, '/api/checkin');
      assert.equal(received[0].auth, `Bearer ${canaryKey}`);
      assert.equal(received[0].body.agent, HUB_AGENT_ID);
      assert.equal(received[0].body.kind, 'service');
      assert.equal(received[0].body.status, 'ok');
      assert.ok(received[0].body.note.length <= 200);
      assert.ok(!received[0].body.note.includes(canaryKey));
      assert.match(received[0].body.note, /josh12_off/);

      let seenInit = null;
      await reportHub(parsed, {
        env: { EDGE_HUB_CHECKIN_URL: 'http://127.0.0.1:9/api/checkin', EDGE_HUB_CHECKIN_KEY: canaryKey },
        fetchFn: async (_u, init) => { seenInit = init; return { ok: true, status: 200, body: { cancel: async () => {} } }; },
      });
      assert.equal(seenInit.redirect, 'error');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
