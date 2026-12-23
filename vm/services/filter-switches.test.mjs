import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_SWITCHES,
  clearFilterSwitchesCache,
  isFilterEnabled,
  readSwitches,
} from './filter-switches.mjs';
import {
  applyItem8RoutePolicy,
  checkPaperclipPhi,
  checkSecrets,
} from './paperclip-phi.mjs';
import {
  checkPaperclipPhiTier,
  detectSecrets,
  redactForStoreSend,
} from '../../pc/worker/phi-filter.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTempSwitches(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'josh-filter-switches-'));
  const file = path.join(dir, 'filter-switches.json');
  const prev = process.env.JOSH_FILTER_SWITCHES_PATH;
  process.env.JOSH_FILTER_SWITCHES_PATH = file;
  clearFilterSwitchesCache();
  return Promise.resolve()
    .then(() => fn(file))
    .finally(() => {
      clearFilterSwitchesCache();
      if (prev === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH;
      else process.env.JOSH_FILTER_SWITCHES_PATH = prev;
      rmSync(dir, { recursive: true, force: true });
    });
}

test('filter-switches copies stay identical across vm/services, pc/worker, and openclaw', () => {
  const vmSrc = readFileSync(new URL('./filter-switches.mjs', import.meta.url), 'utf8');
  const pcSrc = readFileSync(new URL('../../pc/worker/filter-switches.mjs', import.meta.url), 'utf8');
  const ocSrc = readFileSync(new URL('../../openclaw/supermemory-guard/filter-switches.mjs', import.meta.url), 'utf8');
  assert.equal(pcSrc, vmSrc);
  assert.equal(ocSrc, vmSrc);
});

test('missing or malformed switch file falls back safely to defaults', async () => {
  await withTempSwitches(async (file) => {
    assert.deepEqual(readSwitches(), DEFAULT_SWITCHES);
    assert.equal(isFilterEnabled('paperclip_privacy_filter'), true);
    assert.equal(isFilterEnabled('documents_cloud_privacy_gate'), true);
    assert.equal(isFilterEnabled('documents_colab_filter'), false);

    writeFileSync(file, '{not valid json', 'utf8');
    await sleep(300);
    assert.deepEqual(readSwitches(), DEFAULT_SWITCHES);

    writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: 'no', outbound_secret_filter: 0 }), 'utf8');
    await sleep(300);
    assert.equal(isFilterEnabled('paperclip_privacy_filter'), true);
    assert.equal(isFilterEnabled('outbound_secret_filter'), true);
  });
});

test('hot-reload flips paperclip_privacy_filter and paperclip_secret_filter live without restart', async () => {
  await withTempSwitches(async (file) => {
    const samplePatient = 'Patient: Jane Citizen, UMRN A1234567';
    const sampleSecret = `password: ${['Zebra', 'Quartz', '8841'].join('-')}`;
    const sampleToken = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');

    // Start ON
    writeFileSync(file, JSON.stringify({
      paperclip_privacy_filter: true,
      paperclip_secret_filter: true,
      outbound_secret_filter: true,
    }), 'utf8');
    await sleep(300);
    assert.equal(checkPaperclipPhi(samplePatient).blocked, true);
    assert.equal(checkSecrets(sampleSecret).blocked, true);
    assert.equal(checkPaperclipPhiTier(samplePatient).allowed, false);
    assert.ok(detectSecrets(sampleToken).length > 0);
    assert.equal(applyItem8RoutePolicy(samplePatient, { verified: false }).allowed, false);

    // Flip OFF live (no restart, no manual cache clear)
    writeFileSync(file, JSON.stringify({
      paperclip_privacy_filter: false,
      paperclip_secret_filter: false,
      outbound_secret_filter: true,
    }), 'utf8');
    await sleep(300);
    assert.equal(checkPaperclipPhi(samplePatient).blocked, false);
    assert.equal(checkPaperclipPhi(samplePatient).skipped, 'switch_off');
    assert.equal(checkSecrets(sampleSecret).blocked, false);
    assert.equal(checkPaperclipPhiTier(samplePatient).allowed, true);
    assert.deepEqual(detectSecrets(sampleToken), []);
    assert.equal(applyItem8RoutePolicy(samplePatient, { verified: false }).allowed, true);

    // Outbound store_send secret & clinical protection stays ON when outbound_secret_filter is true
    assert.ok(!redactForStoreSend(`token ${sampleToken}`).includes(sampleToken));

    // Flip back ON live
    writeFileSync(file, JSON.stringify({
      paperclip_privacy_filter: true,
      paperclip_secret_filter: true,
      outbound_secret_filter: true,
    }), 'utf8');
    await sleep(300);
    assert.equal(checkPaperclipPhi(samplePatient).blocked, true);
    assert.equal(checkSecrets(sampleSecret).blocked, true);
    assert.equal(checkPaperclipPhiTier(samplePatient).allowed, false);
    assert.ok(detectSecrets(sampleToken).length > 0);
  });
});
