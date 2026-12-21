#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkSecrets } from '../../vm/services/paperclip-phi.mjs';
import { draftFromText, loadRegistry } from './intent-to-task.mjs';

const GUARDED_API = 'https://paperclip-mcp.joshsimpson.me/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BYTES = 8192;
const ESTATE_PROJECTS = new Set(['agent-estate', 'ai-rules', 'cloudflare-edge-hub']);
const INTAKE_PROJECTS = new Set(['agent-ops', 'caring-contacts', 'communication', 'psychsift', 'ward-flow']);

export async function routeIntent(text, requestId, { env = process.env, fetchIssue = fetch } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) {
    return { outcome: 'refused', reason: 'invalid_request_size' };
  }
  if (!UUID.test(requestId ?? '')) return { outcome: 'refused', reason: 'invalid_request_id' };
  const clientRequestId = requestId.toLowerCase();
  const request = text.replace(/\s+/g, ' ').trim();
  if (checkSecrets(text).blocked || checkSecrets(request).blocked) {
    return { outcome: 'refused', reason: 'sensitive_content' };
  }

  const registry = loadRegistry();
  let draft;
  try {
    draft = draftFromText(request, registry);
  } catch (error) {
    if (error.code === 'PHI') return { outcome: 'refused', reason: 'sensitive_content' };
    if (error.code === 'EMPTY') return { outcome: 'refused', reason: 'empty_request' };
    throw error;
  }
  if (draft.needsOwnerYes) {
    return { outcome: 'held', reason: 'protected_request', requestId: clientRequestId };
  }

  const projectKey = ESTATE_PROJECTS.has(draft.suggestedProject) ? 'agent-ops' : draft.suggestedProject;
  const projectId = registry.projects.find(({ id }) => id === projectKey)?.paperclipId;
  if (!INTAKE_PROJECTS.has(projectKey) || !UUID.test(projectId ?? '')) {
    return { outcome: 'held', reason: 'project_requires_routing_review', requestId: clientRequestId };
  }

  const { PAPERCLIP_COMPANY_ID: companyId, PAPERCLIP_RUN_ID: runId, PAPERCLIP_API_KEY: apiKey } = env;
  if (!UUID.test(companyId ?? '') || !UUID.test(runId ?? '') || !apiKey?.trim()) {
    return { outcome: 'refused', reason: 'paperclip_run_context_required' };
  }

  const body = {
    title: `Plain-English intake (${draft.kind})`,
    description: [
      'Unverified request for coordinator triage. Verify its source and scope before assignment.',
      'Follow the standing approval and guard requirements before any action.',
      `Intake request ID: ${clientRequestId}`,
      `Source run ID: ${runId}`,
      `Suggested project: ${draft.suggestedProject}. Suggested agent: ${draft.suggestedAgent ?? 'unspecified'}.`,
      '',
      // Keep user text in a Markdown code block and disable Paperclip mention links.
      `    ${request.replace(/agent:\/\//gi, 'agent∶//')}`,
    ].join('\n'),
    projectId,
    visibility: 'private',
    status: 'backlog',
    clientRequestId,
  };
  const unconfirmed = { outcome: 'unconfirmed', requestId: clientRequestId };
  try {
    const response = await fetchIssue(`${GUARDED_API}/companies/${companyId}/issues`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Paperclip-Run-Id': runId,
      },
      body: JSON.stringify(body),
    });
    if ([400, 401, 403, 404, 422, 423].includes(response.status)) {
      return { outcome: 'refused', reason: 'paperclip_rejected', httpStatus: response.status };
    }
    if (!response.ok) return unconfirmed;
    const issue = await response.json();
    if (!UUID.test(issue?.id ?? '') || issue.companyId !== companyId || issue.projectId !== projectId ||
        issue.visibility !== 'private' || issue.status !== 'backlog' ||
        issue.assigneeAgentId !== null || issue.assigneeUserId !== null ||
        issue.description !== body.description) return unconfirmed;
    return { outcome: 'filed', issueId: issue.id, project: projectKey, requestId: clientRequestId };
  } catch {
    return unconfirmed;
  }
}

async function main() {
  const { values } = parseArgs({
    options: { 'request-id': { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('Usage: <request on stdin> | node tools/intent/route-intent.mjs --request-id <UUID>');
    return;
  }
  if (!UUID.test(values['request-id'] ?? '') || process.stdin.isTTY) {
    console.error('Provide a request on stdin and a stable --request-id UUID.');
    process.exitCode = 1;
    return;
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) {
      console.error('Request exceeds the 8192-byte limit.');
      process.exitCode = 1;
      return;
    }
    chunks.push(chunk);
  }
  const result = await routeIntent(Buffer.concat(chunks).toString('utf8'), values['request-id']);
  console.log(JSON.stringify(result));
  if (result.outcome !== 'filed') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Intent intake could not complete.');
    process.exitCode = 1;
  });
}
