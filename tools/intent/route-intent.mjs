#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkSecrets } from '../../vm/services/paperclip-phi.mjs';
import { draftFromText, loadRegistry } from './intent-to-task.mjs';

const GUARDED_API = 'https://paperclip-mcp.joshsimpson.me/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BYTES = 8192;
const ESTATE_PROJECTS = new Set(['agent-estate', 'ai-rules', 'cloudflare-edge-hub']);
const INTAKE_PROJECTS = new Set(['agent-ops', 'caring-contacts', 'communication', 'psychsift', 'ward-flow']);

export async function routeIntent(text, requestId, { env = process.env, fetchIssue = fetch, reconcileOnly = false } = {}) {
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
    requestId: clientRequestId,
  };
  const digest = createHash('sha256').update(JSON.stringify([body.title, body.description]), 'utf8').digest('hex');
  const unconfirmed = { outcome: 'unconfirmed', requestId: clientRequestId };
  const endpoint = GUARDED_API + '/companies/' + companyId + '/plain-english-intake';
  const headers = {
    Accept: 'application/json',
    Authorization: 'Bearer ' + apiKey,
    'X-Paperclip-Run-Id': runId,
    'X-Paperclip-Intake-Digest': digest,
  };
  const receipt = (issue) => {
    if (!UUID.test(issue?.id ?? '') || issue.companyId !== companyId || issue.projectId !== projectId ||
        issue.originKind !== 'plain_english_intake' || issue.originId !== clientRequestId ||
        issue.originRunId !== runId || issue.visibility !== 'private' || issue.status !== 'backlog' ||
        issue.intakeDigest !== digest || issue.parentId !== null || issue.assigneeAgentId !== null || issue.assigneeUserId !== null) return unconfirmed;
    return { outcome: 'filed', issueId: issue.id, project: projectKey, requestId: clientRequestId };
  };
  if (!reconcileOnly) {
    try {
      const response = await fetchIssue(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if ([400, 401, 403, 404, 409, 422, 423].includes(response.status)) {
        return { outcome: 'refused', reason: 'paperclip_rejected', httpStatus: response.status };
      }
      if (response.ok) {
        const result = receipt(await response.json());
        if (result.outcome === 'filed') return result;
      }
    } catch {
      // The server may have committed the issue before the receipt failed.
    }
  }
  try {
    const response = await fetchIssue(endpoint + '/' + clientRequestId + '?projectId=' + projectId, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers,
    });
    return response.ok ? receipt(await response.json()) : unconfirmed;
  } catch {
    return unconfirmed;
  }
}

async function main() {
  const { values } = parseArgs({
    options: { 'request-id': { type: 'string' }, reconcile: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('Usage: <request on stdin> | node tools/intent/route-intent.mjs --request-id <UUID> [--reconcile]');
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
  const result = await routeIntent(Buffer.concat(chunks).toString('utf8'), values['request-id'], { reconcileOnly: values.reconcile });
  console.log(JSON.stringify(result));
  if (result.outcome !== 'filed') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Intent intake could not complete.');
    process.exitCode = 1;
  });
}
