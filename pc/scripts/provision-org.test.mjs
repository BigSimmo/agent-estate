import test from 'node:test';
import assert from 'node:assert/strict';
import { ORG_DEFINITION } from './provision-org.mjs';

test('new process agents have time for their wrapper and reporting', () => {
  const specs = ORG_DEFINITION.buildAgentSpecs('synthetic-ceo');
  const budgets = new Map(specs.map(agent => [agent.name, agent.adapterConfig.timeoutSec]));
  for (const agent of ['hermes-local', 'codex', 'antigravity']) {
    assert.equal(budgets.get(agent), 1800, agent);
  }
  assert.equal(budgets.get('hermes-cloud'), 600);
});
