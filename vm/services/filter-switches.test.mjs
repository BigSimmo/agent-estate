import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_SWITCHES,
  HARDLINE_SWITCHES,
  clearFilterSwitchesCache,
  isFilterEnabled,
  readSwitches,
} from './filter-switches.mjs';
import { applyItem8RoutePolicy, checkPaperclipPhi, checkSecrets, hidePrivate } from './paperclip-phi.mjs';
import {
  applyItem8RoutePolicy as pcApplyItem8RoutePolicy,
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

// The shared table (pr-fixes 2026-12-23 shared-filter-switch-spec.md, ai-rules STANDING-DECISIONS #12, #31, #40).
const SPEC_TABLE = {
  paperclip_privacy_filter: false,
  paperclip_secret_filter: false,
  paperclip_upload_scan: false,
  memory_auto_capture: true,
  memory_patient_filter: true,
  documents_cloud_privacy_gate: true,
  documents_unlabelled_strict: false,
  documents_colab_filter: false,
  mail_wa_health_draft_only: true,
  outbound_secret_filter: true,
};

const future = () => Date.now() + 60_000;
const ownAgent = () => ({ verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: future() });
const pcOwnAgent = () => ({ verified: true, verificationMethod: 'upstream_agents_me', agentId: 'hermes-cloud', expiresAt: future() });
const unverified = { verified: false };
const samplePatient = 'Patient: Jane Citizen, UMRN A1234567';
const sampleSecret = `password: ${['Zebra', 'Quartz', '8841'].join('-')}`;
const sampleToken = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');
// Made-up secrets that only the Paperclip scanners know (the shared core filter, which always runs, does not flag them).
const vmOnlySecret = `key ${['pcp', 'abcdef123456'].join('_')}`;
const pcOnlySecret = `tok ${['eyJ' + 'abcdefghijk', 'abcdefghijkl', 'abcdefghijkl'].join('.')}`;

test('DEFAULT_SWITCHES is exactly the shared table, Paperclip filters off', () => {
  assert.deepEqual({ ...DEFAULT_SWITCHES }, SPEC_TABLE);
  assert.deepEqual([...HARDLINE_SWITCHES].sort(), ['mail_wa_health_draft_only', 'outbound_secret_filter']);
});

test('a missing or malformed switch file means the shared defaults', async () => {
  await withTempSwitches(async (file) => {
    assert.deepEqual({ ...readSwitches() }, SPEC_TABLE);
    assert.equal(isFilterEnabled('paperclip_privacy_filter'), false);
    assert.equal(isFilterEnabled('paperclip_secret_filter'), false);
    assert.equal(isFilterEnabled('paperclip_upload_scan'), false);
    assert.equal(isFilterEnabled('memory_auto_capture'), true);
    assert.equal(isFilterEnabled('documents_cloud_privacy_gate'), true);
    assert.equal(isFilterEnabled('documents_colab_filter'), false);

    for (const bad of ['{not valid json', '[]', 'null', '"on"']) {
      writeFileSync(file, bad, 'utf8');
      await sleep(300);
      assert.deepEqual({ ...readSwitches() }, SPEC_TABLE, bad);
    }

    writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: 'yes', memory_auto_capture: 0 }), 'utf8');
    await sleep(300);
    assert.equal(isFilterEnabled('paperclip_privacy_filter'), false);
    assert.equal(isFilterEnabled('memory_auto_capture'), true);
  });
});

test('hard lines always read true, whatever the file says', async () => {
  await withTempSwitches(async (file) => {
    writeFileSync(file, JSON.stringify({ mail_wa_health_draft_only: false, outbound_secret_filter: false, paperclip_secret_filter: true }), 'utf8');
    await sleep(300);
    const values = readSwitches();
    assert.equal(values.mail_wa_health_draft_only, true);
    assert.equal(values.outbound_secret_filter, true);
    assert.equal(values.paperclip_secret_filter, true, 'ordinary switches still follow the file');
    assert.equal(isFilterEnabled('mail_wa_health_draft_only'), true);
    assert.equal(isFilterEnabled('outbound_secret_filter'), true);
    assert.throws(() => { values.outbound_secret_filter = false; });
  });
});

test('detectors never read the switches: the masking and route guards keep their full checks', async () => {
  await withTempSwitches(async (file) => {
    writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: false, paperclip_secret_filter: false }), 'utf8');
    await sleep(300);
    assert.equal(checkPaperclipPhi(samplePatient).blocked, true);
    assert.equal(checkSecrets(sampleSecret).blocked, true);
    assert.equal(checkPaperclipPhiTier(samplePatient).allowed, false);
    assert.ok(detectSecrets(sampleToken).length > 0);
  });
});

// The VM rule is light (1 Jan 2027): every caller gets labelled numbers, Medicare numbers and passwords hidden and the
// write goes on, whatever the patient and secret switches say. The one refusal left is a raw key saved into a setting.
const vmHidden = (secret) => `${secret.slice(0, secret.indexOf(' '))} [password hidden]`;

test('VM Item 8 with the Paperclip switches off (the default): every caller gets the same light rule', async () => {
  await withTempSwitches(async () => {
    for (const caller of [ownAgent(), unverified, null]) {
      const secret = applyItem8RoutePolicy(`deploy note ${vmOnlySecret}`, caller);
      assert.deepEqual([secret.allowed, secret.outcome, secret.value], [true, 'masked', `deploy note ${vmHidden(vmOnlySecret)}`]);
      const patient = applyItem8RoutePolicy({ title: 'Review', body: samplePatient }, caller);
      assert.deepEqual([patient.allowed, patient.outcome, patient.masked], [true, 'masked', true]);
      assert.deepEqual(patient.value, { title: 'Review', body: 'Patient: Jane Citizen, UMRN [patient number hidden]' });
      const password = applyItem8RoutePolicy(`deploy note ${sampleSecret}`, caller);
      assert.equal(password.value, 'deploy note password: [password hidden]');
    }
  });
});

test('VM Item 8 hot-reloads paperclip_secret_filter for own agents only (a raw key in a setting)', async () => {
  await withTempSwitches(async (file) => {
    const setting = { adapterConfig: { env: { API_KEY: sampleToken } } };
    writeFileSync(file, JSON.stringify({ paperclip_secret_filter: true }), 'utf8');
    await sleep(300);
    assert.equal(applyItem8RoutePolicy(setting, ownAgent()).outcome, 'blocked_secret');

    writeFileSync(file, JSON.stringify({ paperclip_secret_filter: false, outbound_secret_filter: false }), 'utf8');
    await sleep(300);
    const own = applyItem8RoutePolicy(setting, ownAgent());
    assert.deepEqual([own.allowed, own.value], [true, setting]);
    const other = applyItem8RoutePolicy(setting, unverified);
    assert.deepEqual([other.allowed, other.outcome, other.value], [false, 'blocked_secret', null], 'hard line holds');
    assert.equal(applyItem8RoutePolicy(`deploy note ${vmOnlySecret}`, ownAgent()).value, `deploy note ${vmHidden(vmOnlySecret)}`);
  });
});

test('VM Item 8 hides the number whatever paperclip_privacy_filter says', async () => {
  await withTempSwitches(async (file) => {
    for (const on of [true, false]) {
      writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: on }), 'utf8');
      await sleep(300);
      for (const caller of [ownAgent(), unverified, null, { ...ownAgent(), agentId: 'not-listed' }, { ...ownAgent(), expiresAt: Date.now() - 1 }]) {
        const res = applyItem8RoutePolicy(samplePatient, caller);
        assert.deepEqual([res.allowed, res.value], [true, 'Patient: Jane Citizen, UMRN [patient number hidden]']);
      }
    }
  });
});

for (const [label, apply, own, onlySecret] of [
  ['PC', pcApplyItem8RoutePolicy, pcOwnAgent, pcOnlySecret],
]) {
  test(`${label} Item 8 with the Paperclip switches off (the default): own agents pass unmasked, every other guard stays on`, async () => {
    await withTempSwitches(async () => {
      // Own agent: the Paperclip secret scanner and patient masking are off (Josh #12), and the shared core filter
      // (secrets, card, bank, TFN, Medicare, passport) still refuses what it knows.
      const ownSecret = apply(`deploy note ${onlySecret}`, own());
      assert.equal(ownSecret.allowed, true);
      assert.equal(ownSecret.outcome, 'pass_filter_off');
      const payload = { title: 'Review', body: samplePatient };
      const ownPatient = apply(payload, own());
      assert.equal(ownPatient.allowed, true);
      assert.equal(ownPatient.outcome, 'pass_filter_off');
      assert.equal(ownPatient.masked, false);
      assert.deepEqual(ownPatient.value, payload);
      assert.equal(apply(`deploy note ${sampleSecret}`, own()).outcome, 'blocked_core');
      // Public, external or unverified caller: secrets blocked, patient items hidden.
      assert.equal(apply(`deploy note ${onlySecret}`, unverified).outcome, 'blocked_secret');
      assert.equal(apply(samplePatient, unverified).outcome, 'hidden_unverified_caller');
    });
  });

  test(`${label} Item 8 hot-reloads paperclip_secret_filter for own agents only`, async () => {
    await withTempSwitches(async (file) => {
      writeFileSync(file, JSON.stringify({ paperclip_secret_filter: true }), 'utf8');
      await sleep(300);
      assert.equal(apply(`deploy note ${onlySecret}`, own()).outcome, 'blocked_secret');

      writeFileSync(file, JSON.stringify({ paperclip_secret_filter: false, outbound_secret_filter: false }), 'utf8');
      await sleep(300);
      assert.equal(apply(`deploy note ${onlySecret}`, own()).outcome, 'pass_filter_off');
      assert.equal(apply(`deploy note ${onlySecret}`, unverified).outcome, 'blocked_secret', 'hard line holds');
      assert.equal(apply(samplePatient, unverified).outcome, 'hidden_unverified_caller');
    });
  });

  test(`${label} Item 8 hot-reloads paperclip_privacy_filter for own agents only`, async () => {
    await withTempSwitches(async (file) => {
      writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: true }), 'utf8');
      await sleep(300);
      const masked = apply({ title: 'Review', body: samplePatient }, own());
      assert.equal(masked.outcome, 'masked_own_agent');
      assert.ok(!JSON.stringify(masked.value).includes('A1234567'));

      writeFileSync(file, JSON.stringify({ paperclip_privacy_filter: false }), 'utf8');
      await sleep(300);
      assert.equal(apply(samplePatient, own()).outcome, 'pass_filter_off');
      for (const caller of [unverified, null, { ...own(), agentId: 'not-listed' }, { ...own(), expiresAt: Date.now() - 1 }]) {
        assert.equal(apply(samplePatient, caller).outcome, 'hidden_unverified_caller');
      }
    });
  });
}

test('outbound store_send masking ignores the switch file (outbound_secret_filter is a hard line)', async () => {
  await withTempSwitches(async (file) => {
    writeFileSync(file, JSON.stringify({ outbound_secret_filter: false, paperclip_secret_filter: false, paperclip_privacy_filter: false }), 'utf8');
    await sleep(300);
    assert.ok(!redactForStoreSend(`token ${sampleToken}`).includes(sampleToken));
    assert.ok(!redactForStoreSend(samplePatient).includes('A1234567'));
  });
});

test('the patient filter off switch: numbers pass, passwords stay hidden, anything unclear means on', async () => {
  const text = 'Jane Example UMRN A1234567, lithium 400 mg, password: Hunter2abc!x';
  const old = process.env.JOSH_FILTER_SWITCHES_PATH;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'light-switch-'));
  const file = path.join(dir, 'switches.json');
  process.env.JOSH_FILTER_SWITCHES_PATH = file;
  try {
    for (const [setting, off] of [[null, false], ['{', false], ['{"light_filter": "false"}', false], ['{"light_filter": true}', false], ['{"light_filter": false}', true]]) {
      if (setting === null) rmSync(file, { force: true }); else writeFileSync(file, setting, 'utf8');
      await sleep(2100); // the filter reads the file at most every two seconds
      for (const out of [JSON.stringify(hidePrivate({ body: text }).value), redactForStoreSend(text)]) {
        assert.equal(out.includes('A1234567'), off, String(setting));
        assert.ok(out.includes('lithium 400 mg') && !out.includes('Hunter2abc'), String(setting));
      }
    }
  } finally {
    if (old === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH; else process.env.JOSH_FILTER_SWITCHES_PATH = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
