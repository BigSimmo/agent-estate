import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { calendarHasMatch, planSync, runSync, todoistHasMatch } from './sync-personal-renewals.mjs';

test('deduplicates Todoist tasks by marker and distinguishes Claude Duet Pro vs Ultra', () => {
  const openTasks = [
    { content: 'Check Apple Telegram Premium renewal (28 Dec)', description: '' },
    { content: 'Check Apple Claude Duet Pro renewal (12 Jan)', description: '[renewal:claude-pro-apple-plan]' },
  ];
  assert.equal(todoistHasMatch({ id: 'telegram-premium-apple-plan', name: 'Telegram Premium (Apple)' }, openTasks), true);
  assert.equal(todoistHasMatch({ id: 'claude-pro-apple-plan', name: 'Claude Pro (Apple)' }, openTasks), true);
  assert.equal(todoistHasMatch({ id: 'claude-ultra-apple-plan', name: 'Claude Ultra (Apple)' }, openTasks), false);
});

test('deduplicates Calendar events by marker, summary, or existing token match within 1 day', () => {
  const events = [
    { summary: 'Review · Telegram Premium (Apple)', start: { dateTime: '2026-12-28T09:00:00+08:00' }, description: '' },
    { summary: 'Check plan overlap · Claude Ultra (Apple)', start: { dateTime: '2027-01-13T09:00:00+08:00' }, description: '' },
    { summary: 'Custom label', start: { date: '2027-01-10' }, description: 'note [renewal:onepassword-individual-plan]' },
  ];
  assert.equal(calendarHasMatch({ id: 'telegram-premium-apple-plan', name: 'Telegram Premium (Apple)', expiresOn: '2026-12-28' }, events), true);
  assert.equal(calendarHasMatch({ id: 'claude-ultra-apple-plan', name: 'Claude Ultra (Apple)', expiresOn: '2027-01-12' }, events), true);
  assert.equal(calendarHasMatch({ id: 'claude-pro-apple-plan', name: 'Claude Pro (Apple)', expiresOn: '2027-01-12' }, events), false);
  assert.equal(calendarHasMatch({ id: 'onepassword-individual-plan', name: '1Password Individual', expiresOn: '2027-01-10' }, events), true);
  assert.equal(calendarHasMatch({ id: 'onepassword-individual-plan', name: '1Password Individual', expiresOn: '2027-12-10' }, events), false);
});

test('planSync emits date-only Todoist tasks within 30d and quiet all-day Calendar markers up to 400d', () => {
  const renewals = [
    { id: 'soon-plan', name: 'Soon Plan', expiresOn: '2027-01-10' },
    { id: 'far-domain', name: 'Far Domain', expiresOn: '2027-06-15' },
    { id: 'way-far', name: 'Way Far', expiresOn: '2028-11-12' },
    { id: 'old-expired', name: 'Old Expired', expiresOn: '2026-12-01' },
  ];
  const plan = planSync({ renewals, openTasks: [], events: [], asOf: '2026-12-30', state: {} });
  assert.equal(plan.todoistCreates.length, 1);
  assert.equal(plan.todoistCreates[0].payload.due_date, '2026-12-30');
  assert.equal(plan.todoistCreates[0].payload.due_datetime, undefined);
  assert.deepEqual(plan.calendarCreates.map((c) => c.item.id), ['soon-plan', 'far-domain']);
  assert.equal(plan.calendarCreates[0].event.end, '2027-01-11');
});

test('runSync honours ESTOP on --apply and is read-only on --dry-run', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'renewals-sync-'));
  mkdirSync(path.join(tmp, 'registry', 'renewals'), { recursive: true });
  writeFileSync(path.join(tmp, 'registry', 'renewals', 'demo-sub.json'), JSON.stringify({
    name: 'Demo Sub', source: 'test', owner: 'josh', kind: 'subscription', expiresOn: '2027-01-05',
  }));
  const estopFile = path.join(tmp, 'ESTOP');
  writeFileSync(estopFile, JSON.stringify({ active: true }));
  const calls = [];
  const dry = runSync(
    { apply: false, asOf: '2026-12-30', extraDates: null, statePath: path.join(tmp, 'state.json') },
    {
      repoRoot: tmp,
      env: { HERMES_ESTOP_PATH: estopFile },
      composioExec: (slug) => { calls.push(slug); return { data: { tasks: [] } }; },
      gcalList: () => [],
      gcalCreate: () => { throw new Error('should not write on dry run'); },
    },
  );
  assert.equal(dry.todoistPlanned, 1);
  assert.equal(dry.calendarPlanned, 1);
  assert.deepEqual(calls, ['TODOIST_GET_ALL_TASKS']);
  assert.throws(() => runSync(
    { apply: true, asOf: '2026-12-30', extraDates: null, statePath: path.join(tmp, 'state.json') },
    { repoRoot: tmp, env: { HERMES_ESTOP_PATH: estopFile }, composioExec: () => ({ data: { tasks: [] } }), gcalList: () => [], gcalCreate: () => {} },
  ), /ESTOP/);
});

test('rechecks ESTOP immediately before each live write (Codex review P1)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'renewals-estop-'));
  mkdirSync(path.join(tmp, 'registry', 'renewals'), { recursive: true });
  writeFileSync(path.join(tmp, 'registry', 'renewals', 'demo-sub.json'), JSON.stringify({
    name: 'Demo Sub', source: 'test', owner: 'josh', kind: 'subscription', expiresOn: '2027-01-05',
  }));
  const estopFile = path.join(tmp, 'ESTOP');
  let todoistWrites = 0;
  let calWrites = 0;
  assert.throws(() => runSync(
    { apply: true, asOf: '2026-12-30', extraDates: null, statePath: path.join(tmp, 'state.json') },
    {
      repoRoot: tmp,
      env: { HERMES_ESTOP_PATH: estopFile },
      composioExec: (slug) => {
        if (slug === 'TODOIST_GET_ALL_TASKS') {
          writeFileSync(estopFile, JSON.stringify({ active: true }));
          return { data: { tasks: [] } };
        }
        todoistWrites += 1;
        return {};
      },
      gcalList: () => [],
      gcalCreate: () => { calWrites += 1; },
    },
  ), /ESTOP/);
  assert.equal(todoistWrites, 0);
  assert.equal(calWrites, 0);
});

test('requires renewal-specific identity and excludes other-renewal markers (Codex review P2)', () => {
  const openTasks = [
    { content: 'Check Google Workspace (stoicable.com) renewal', description: '[renewal:google-workspace-stoicable-plan]' },
    { content: 'Check Google Workspace (stoicable.com) renewal', description: '' },
  ];
  assert.equal(
    todoistHasMatch({ id: 'stoicable-com-domain-plan', name: 'stoicable.com domain (Bluehost)' }, openTasks),
    false,
  );
  assert.equal(
    todoistHasMatch({ id: 'stoicable-com-domain-plan', name: 'stoicable.com domain (Bluehost)' }, [
      { content: 'Check Bluehost stoicable.com domain renewal', description: '' },
    ]),
    true,
  );
  assert.equal(
    todoistHasMatch({ id: 'other-renewal', name: 'Stoicable Bluehost' }, [
      { content: 'Check Bluehost stoicable.com domain renewal', description: '[renewal:stoicable-com-domain-plan]' },
    ]),
    false,
  );
  assert.equal(
    todoistHasMatch({ id: 'railway-custom-domain-plan', name: 'Railway custom domain' }, [
      { content: 'Check Railway usage billing renewal (8 Jan)', description: '' },
    ]),
    false,
  );
  assert.equal(
    todoistHasMatch({ id: 'avant-indemnity', name: 'Avant medical indemnity renewal' }, [
      { content: 'Confirm Avant automatic renewal and 2027 indemnity cover', description: '' },
    ]),
    true,
  );
  assert.equal(
    todoistHasMatch({ id: 'cpd-2026', name: '2026 CPD annual requirement' }, [
      { content: 'Complete and upload 2026 CPD activities', description: '' },
    ]),
    true,
  );
  assert.equal(
    todoistHasMatch({ id: 'nous-hermes-plus-plan', name: 'Nous Research Hermes Plus' }, [
      { content: 'Nous Plus (Hermes Cloud) renews 6 Jan 2027', description: '' },
    ]),
    true,
  );
});
