import test from 'node:test';
import assert from 'node:assert/strict';
import { localOutcome } from './run-hermes-local.mjs';
const proof = '[PROOF] command=verify exit_code=0 scope=issue issue=synthetic';
const done = `Status: done
${proof}`;
for (const [name, text, expected] of [
  ['explicit completion', done, 'done'], ['heartbeat', `Heartbeat only
${proof}`, 'in_review'],
  ['diagnostic', `JOSA-701 — blocked, not recovered.
${proof}`, 'blocked'],
  ['incomplete', `**Status: partly done**
${proof}`, 'blocked'],
  ['conflict', `Status: blocked
${done}`, 'blocked'], ['empty', '', 'blocked'],
  ['dry run', `${done} scope=dry-run`, 'in_review'], ['missing proof', 'Status: done', 'in_review'],
  ['redacted', 'output withheld', 'in_review'], ['failed proof', done.replace('=0','=1'), 'in_review'],
  ['unfinished', `Remaining: repair delivery
${done}`, 'in_review'],
  ['wrong task', done.replace('synthetic', 'other'), 'in_review'],
  ['unscoped', done.replace('scope=issue', ''), 'in_review'],
  ['quoted', `> ${done}`, 'in_review'], ['partial proof', `${done} scope=diagnostic`, 'in_review'],
]) test(name, () => assert.equal(localOutcome(text, 'synthetic'), expected));
