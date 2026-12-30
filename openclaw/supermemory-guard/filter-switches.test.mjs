import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEAD_URL, REAL_URL, installGuard } from './supermemory-guard.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('openclaw supermemory-guard hot-reloads memory_auto_capture and memory_patient_filter', async () => {
  const pfDir = process.env.PATIENT_FILTER_DIR || 'C:\\Users\\joshs\\ai-rules';
  const dir = mkdtempSync(path.join(os.tmpdir(), 'oc-sw-hotreload-'));
  const guardDir = path.join(dir, 'guard');
  const switchesFile = path.join(dir, 'filter-switches.json');
  const prevEnv = process.env.JOSH_FILTER_SWITCHES_PATH;
  process.env.JOSH_FILTER_SWITCHES_PATH = switchesFile;
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(guardDir);
    copyFileSync(path.join(pfDir, 'patient-filter.mjs'), path.join(guardDir, 'patient-filter.mjs'));
    copyFileSync(path.join(pfDir, 'sensitive-patterns.json'), path.join(guardDir, 'sensitive-patterns.json'));

    class FakeClient {
      constructor(_k, _t, _u) {}
      async addMemory(text) { return { saved: text }; }
      async search(query) { return [query]; }
      async getProfile() { return {}; }
    }
    const wrapped = installGuard({
      Client: FakeClient,
      parseConfig: (raw) => ({ autoCapture: raw?.autoCapture ?? true, baseUrl: raw?.baseUrl ?? REAL_URL, debug: true }),
      buildCaptureHandler: () => async () => 'captured',
      register: () => {},
      folder: guardDir,
      warn: () => {},
    });
    const client = new wrapped.Client('k', 't', REAL_URL);
    const handler = wrapped.buildCaptureHandler();
    const patient = 'Patient: Jane Citizen, UMRN A1234567';

    // ON + ON
    writeFileSync(switchesFile, JSON.stringify({ memory_auto_capture: true, memory_patient_filter: true }));
    await sleep(300);
    assert.equal(wrapped.parseConfig({ baseUrl: DEAD_URL }).autoCapture, true);
    assert.equal(await handler({ messages: [{ role: 'user', content: 'hi' }] }, {}), 'captured');
    await assert.rejects(() => client.addMemory(patient));

    // Auto-capture OFF live
    writeFileSync(switchesFile, JSON.stringify({ memory_auto_capture: false, memory_patient_filter: true }));
    await sleep(300);
    assert.equal(wrapped.parseConfig({ baseUrl: DEAD_URL }).autoCapture, false);
    assert.equal(await handler({ messages: [{ role: 'user', content: 'hi' }] }, {}), undefined);

    // Patient filter OFF live
    writeFileSync(switchesFile, JSON.stringify({ memory_auto_capture: true, memory_patient_filter: false }));
    await sleep(300);
    assert.equal((await client.addMemory(patient)).saved, patient);
    // Secrets (outbound_secret_filter, a hard line) still stop the text. A lone Medicare number is a notice only
    // (Josh, 30 Dec 2026), so it is saved.
    await assert.rejects(() => client.addMemory(['password: ', 'Zebra', '-Quartz', '-8841'].join('')));
    const medicare = `{"medicare": "${['2', '123', '45670', '1'].join('')}"}`;
    assert.equal((await client.addMemory(medicare)).saved, medicare);

    // Back ON live
    writeFileSync(switchesFile, JSON.stringify({ memory_auto_capture: true, memory_patient_filter: true }));
    await sleep(300);
    await assert.rejects(() => client.addMemory(patient));
  } finally {
    if (prevEnv === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH;
    else process.env.JOSH_FILTER_SWITCHES_PATH = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
