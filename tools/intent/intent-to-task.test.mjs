import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  draftFromText,
  loadRegistry,
  parseArgs,
  toPaperclipBody,
} from './intent-to-task.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'intent-to-task.mjs');
const registry = loadRegistry();

function runCli(args, stdin = '') {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    input: stdin,
    timeout: 10000,
  });
}

test('registry loads project ids and agent ids from disk', () => {
  assert.ok(registry.projects.some((item) => item.id === 'agent-estate'));
  assert.ok(registry.projects.some((item) => item.id === 'psychsift'));
  assert.ok(registry.agents.some((item) => item.id === 'codex'));
  assert.ok(registry.agents.some((item) => item.id === 'hermes-cloud'));
});

test('plain build request drafts a task and does not need owner yes', () => {
  const draft = draftFromText('Please add a short README for the intent tool in agent-estate.', registry);
  assert.equal(draft.kind, 'build');
  assert.equal(draft.suggestedProject, 'agent-estate');
  assert.equal(draft.suggestedAgent, 'codex');
  assert.equal(draft.needsOwnerYes, false);
  assert.equal(typeof draft.title, 'string');
  assert.ok(draft.title.length > 0);
  assert.match(draft.description, /Draft only/);
  assert.ok(Array.isArray(draft.reasons));
  assert.ok(draft.reasons.some((reason) => /never creates a task/.test(reason)));
});

test('research request is classified as research', () => {
  const draft = draftFromText('Research how the registry status view is generated.', registry);
  assert.equal(draft.kind, 'research');
  assert.equal(draft.suggestedAgent, 'hermes-cloud');
});

test('ops request is classified as ops and routes cloud work to hermes-cloud', () => {
  const draft = draftFromText('Check the cloud backup timer status on the VM.', registry);
  assert.equal(draft.kind, 'ops');
  assert.equal(draft.suggestedAgent, 'hermes-cloud');
});

test('PC-bound ops route to hermes-local', () => {
  const draft = draftFromText('Restart the local Paperclip worker on the PC.', registry);
  assert.equal(draft.suggestedAgent, 'hermes-local');
});

test('named registry agent wins over the route ladder', () => {
  const draft = draftFromText('Ask grok-cli to review the agent-estate docs.', registry);
  assert.equal(draft.suggestedAgent, 'grok-cli');
});

test('PsychSift and Ward Flow stay on their own projects', () => {
  assert.equal(draftFromText('Fix a synthetic fixture in PsychSift.', registry).suggestedProject, 'psychsift');
  assert.equal(draftFromText('Add a Ward Flow unit test with synthetic data.', registry).suggestedProject, 'ward-flow');
});

test('needsOwnerYes is true for money, secrets, deletion, deploys, mail and clinical wording', () => {
  const cases = [
    ['Please renew the subscription payment.', 'needsOwnerYes:money'],
    ['Rotate the API key in the vault.', 'needsOwnerYes:keys_or_secrets'],
    ['Delete the unused backup folder.', 'needsOwnerYes:deletion'],
    ['Deploy the guard proxy to the VM.', 'needsOwnerYes:deploy'],
    ['Send an email about the weekly summary.', 'needsOwnerYes:mail_sending'],
    ['Send the email about the weekly backup.', 'needsOwnerYes:mail_sending'],
    ['Email the weekly summary to the team.', 'needsOwnerYes:mail_sending'],
    ['Email Alex our weekly summary', 'needsOwnerYes:mail_sending'],
    ['Summarise the clinical guideline wording.', 'needsOwnerYes:clinical_content'],
  ];
  for (const [text, reason] of cases) {
    const draft = draftFromText(text, registry);
    assert.equal(draft.needsOwnerYes, true, text);
    assert.ok(draft.reasons.includes(reason), `${text} -> ${draft.reasons.join(',')}`);
  }
});

test('mail wording routes to joshmail and still needs owner yes', () => {
  const draft = draftFromText('Send an email from the mailbox about the backup.', registry);
  assert.equal(draft.suggestedAgent, 'joshmail');
  assert.equal(draft.needsOwnerYes, true);
});

test('common mail-sending wording still needs owner yes', () => {
  for (const text of [
    'Send the email about the weekly backup.',
    'Email the weekly summary to the team.',
    'Email Alex our weekly summary',
    'Send an email about the weekly backup.',
  ]) {
    const draft = draftFromText(text, registry);
    assert.equal(draft.needsOwnerYes, true, text);
    assert.ok(draft.reasons.includes('needsOwnerYes:mail_sending'), text);
    assert.equal(draft.suggestedAgent, 'joshmail', text);
    const body = toPaperclipBody(draft, registry);
    assert.equal(body.kvLabels.needsOwnerYes, 'true', text);
  }
});

test('paperclip body uses registry paperclip ids and never includes a send action', () => {
  const draft = draftFromText('Ask codex to fix a unit test in agent-ops.', registry);
  const body = toPaperclipBody(draft, registry);
  assert.equal(body.title, draft.title);
  assert.equal(body.kvLabels.draftOnly, 'true');
  assert.equal(body.assigneeAgentId, '5ba497e4-5334-44ca-b6bc-d3edd50d2e87');
  assert.equal(body.projectId, '1b13d837-f873-485f-8cf1-6908672beaea');
  assert.equal('requestId' in body, false);
  assert.equal('companyId' in body, false);
});

test('CLI --text prints the draft JSON', () => {
  const result = runCli(['--text', 'Please add a note to the agent-estate README.']);
  assert.equal(result.status, 0, result.stderr);
  const draft = JSON.parse(result.stdout);
  assert.equal(draft.kind, 'build');
  assert.equal(draft.suggestedProject, 'agent-estate');
  assert.deepEqual(Object.keys(draft).sort(), [
    'description',
    'kind',
    'needsOwnerYes',
    'reasons',
    'suggestedAgent',
    'suggestedProject',
    'title',
  ]);
});

test('CLI reads one request from stdin', () => {
  const result = runCli([], 'Research the deferred project list.\n');
  assert.equal(result.status, 0, result.stderr);
  const draft = JSON.parse(result.stdout);
  assert.equal(draft.kind, 'research');
  assert.equal(draft.suggestedProject, 'deferred');
});

test('CLI --paperclip-json prints a create-task body and does not send it', () => {
  const result = runCli(['--paperclip-json', '--text', 'Ask hermes-cloud to check the VM timer.']);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(typeof body.title, 'string');
  assert.equal(typeof body.description, 'string');
  assert.equal(body.kvLabels.draftOnly, 'true');
  assert.equal(body.assigneeAgentId, 'c0ae8356-0fcb-4a9e-b0ee-261aac71383c');
});

test('CLI refuses synthetic patient details with exit 2', () => {
  const result = runCli(['--text', 'Patient name: Tavi Marnell UMRN Q7654321 needs a follow-up letter.']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /patient details/);
  assert.equal(result.stdout, '');
});

test('draftFromText throws on the same synthetic patient details', () => {
  assert.throws(
    () => draftFromText('Patient name: Tavi Marnell UMRN Q7654321 needs a follow-up letter.', registry),
    (error) => error.code === 'PHI',
  );
  // Light rule: a name with an unlabelled code is not one of the three hidden kinds, so it is drafted as written.
  const draft = draftFromText('Look up the synthetic record Q7654321 for Tavi Marnell.', registry);
  assert.match(JSON.stringify(draft), /Q7654321 for Tavi Marnell/);
});

test('empty request is rejected', () => {
  const result = runCli(['--text', '   ']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /empty request/);
});

test('parseArgs accepts --text= and --paperclip-json', () => {
  assert.deepEqual(parseArgs(['--text=hello', '--paperclip-json']), {
    text: 'hello',
    paperclipJson: true,
    help: false,
  });
});

test('tool source never calls the network, a model, or Paperclip create-task', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  for (const banned of [
    'fetch(',
    'node:http',
    'node:https',
    'node:net',
    'paperclip_create_task',
    'openai',
    'anthropic',
  ]) {
    assert.equal(source.includes(banned), false, banned);
  }
  assert.match(source, /checkPaperclipPhi/);
  assert.match(source, /paperclip-phi\.mjs/);
});
