#!/usr/bin/env node
/**
 * Paperclip handoff and task creation helper.
 * Prevents 409 Conflict checkout-lock errors by running:
 *   annotate -> release an owned lock -> reassign; Paperclip owns the assignment wake.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasExternalSensitiveContent } from '../adapters/paperclip-run-helper.mjs';

const DEFAULT_API_URL = 'https://paperclip-mcp.joshsimpson.me';
const AUTH_SCHEME = ['Bear', 'er'].join('');
const PCP_TOKEN_PREFIX = ['pcp', '_'].join('');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER_RE = /^[A-Z][A-Z0-9]+-\d+$/i;
const HANDOFF_UUID_NAMESPACE = 'a1e1d3e0-7ed8-4e12-9f0a-0c05e11ed8e4';

const FOUR_LINE_RECEIPT_FIELDS = [
  { key: 'changed', label: 'Changed', regex: /^\s*(?:\[[^\]]+\]\s*)?(?:[-*]\s*)?(?:changed|what\s+changed)\s*:/im },
  { key: 'verified', label: 'Verified', regex: /^\s*(?:[-*]\s*)?(?:verified|what\s+was\s+verified)\s*:/im },
  { key: 'remaining', label: 'Remaining', regex: /^\s*(?:[-*]\s*)?(?:remaining|what\s+is\s+left)\s*:/im },
  { key: 'next_owner', label: 'Next owner', regex: /^\s*(?:[-*]\s*)?next\s+owner\s*:/im },
];

export function deterministicUuidV5(namespaceUuid, name) {
  const hex = String(namespaceUuid || HANDOFF_UUID_NAMESPACE).replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID namespace: ${namespaceUuid}`);
  }
  const nsBytes = Buffer.from(hex, 'hex');
  const hash = createHash('sha1').update(Buffer.concat([nsBytes, Buffer.from(String(name ?? ''), 'utf8')])).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const out = bytes.toString('hex');
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20, 32)}`;
}

export function formatFourLineReceipt({ changed = '', verified = '', remaining = '', nextOwner = '' } = {}) {
  const lines = [];
  if (String(changed).trim()) lines.push(`Changed: ${String(changed).trim()}`);
  if (String(verified).trim()) lines.push(`Verified: ${String(verified).trim()}`);
  if (String(remaining).trim()) lines.push(`Remaining: ${String(remaining).trim()}`);
  if (String(nextOwner).trim()) lines.push(`Next owner: ${String(nextOwner).trim()}`);
  return lines.join('\n');
}

export function checkFourLineReceipt(text) {
  const body = String(text || '');
  const missing = FOUR_LINE_RECEIPT_FIELDS.filter((f) => !f.regex.test(body)).map((f) => f.label);
  const ok = missing.length === 0;
  return {
    ok,
    mode: 'warn_only',
    missing,
    warning: ok ? null : `[warn: missing 4-line receipt (${missing.join(', ')})]`,
  };
}

export function buildCreateClientRequestId({ fromAgent, toAgent, projectName, title, parent = '', handoffId = '', explicitId = '' } = {}) {
  if (explicitId) {
    if (!REQUEST_UUID_RE.test(explicitId)) throw new Error('--client-request-id must be a valid UUID');
    return explicitId.toLowerCase();
  }
  if (handoffId) {
    return deterministicUuidV5(HANDOFF_UUID_NAMESPACE, String(handoffId).trim());
  }
  const canonicalKey = JSON.stringify([
    'paperclip-create-v1',
    String(fromAgent || '').trim().toLowerCase(),
    String(toAgent || '').trim().toLowerCase(),
    String(projectName || 'Agent Ops').trim().toLowerCase(),
    String(title || '').trim(),
    String(parent || '').trim(),
  ]);
  return deterministicUuidV5(HANDOFF_UUID_NAMESPACE, canonicalKey);
}

const AGENT_ENV_SUFFIX = {
  'antigravity': 'ANTIGRAVITY',
  'claude-cli': 'CLAUDE_CLI',
  'claude-desktop': 'CLAUDE_DESKTOP',
  'codex': 'CODEX',
  'dot': 'DOT',
  'grokbot': 'GROKBOT',
  'hermes-local': 'HERMES_LOCAL',
  'hermes-cloud': 'HERMES_CLOUD',
  'openclaw-local': 'OPENCLAW_LOCAL',
  'openclaw-cloud': 'OPENCLAW_CLOUD',
};

const NON_RUNNABLE_SEATS = new Set(['claude-desktop']);
const ISSUE_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'cancelled']);

function loadUserEnvFromRegistry(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return '';
  try {
    const out = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = out.match(new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im'));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function resolveEnv(name) {
  return (process.env[name] || '').trim() || loadUserEnvFromRegistry(name);
}

export function normalizeApiBase(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_API_URL).trim().replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

export function expandAgentMentions(text, agents) {
  if (typeof text !== 'string' || !text) return text;
  const byName = new Map();
  for (const a of agents || []) {
    if (a?.name && a?.id) {
      byName.set(String(a.name).toLowerCase(), { name: a.name, id: a.id });
    }
  }
  return text.replace(/(^|[^\[@\w])@([a-z0-9][a-z0-9_-]*)/gi, (full, prefix, rawName) => {
    const hit = byName.get(rawName.toLowerCase());
    if (!hit) return full;
    return `${prefix}[@${hit.name}](agent://${hit.id})`;
  });
}

export function assertSafePayload(fields) {
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value) continue;
    const check = hasExternalSensitiveContent(value);
    if (check.blocked) {
      throw new Error(`Refused outbound Paperclip write (${field}): blocked by safety guard (${check.reason})`);
    }
    if (value.includes(PCP_TOKEN_PREFIX)) {
      throw new Error(`Refused outbound Paperclip write (${field}): token prefix detected`);
    }
  }
}

export function filterBlockingLiveRuns(liveRuns, activeRunId = '') {
  if (!Array.isArray(liveRuns) || liveRuns.some((run) => typeof run?.id !== 'string' || !run.id)) {
    throw new Error('Live-run state could not be verified');
  }
  const callerRunId = String(activeRunId || '').trim();
  return liveRuns.filter((r) => !callerRunId || String(r?.id || '') !== callerRunId);
}

export function assertTargetRunnable(agent, force = false) {
  if (!agent) throw new Error('Target agent not found');
  const nameLower = String(agent.name || '').toLowerCase();
  if (!force && (agent.status === 'paused' || NON_RUNNABLE_SEATS.has(nameLower))) {
    throw new Error(
      `Target agent "${agent.name}" is not runnable (status=${agent.status}). Choose an active seat (codex, claude-cli, antigravity, dot, grokbot, hermes-cloud, hermes-local, openclaw-local, openclaw-cloud) or pass --force.`
    );
  }
}

export function parseCli(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--dry-run' || arg === '--wake' || arg === '--no-wake' || arg === '--force' || arg === '--json' || arg === '--no-prefix') {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        if (i + 1 >= argv.length) throw new Error(`Missing value for flag ${arg}`);
        flags[arg.slice(2)] = argv[++i];
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || '', args: positionals.slice(1), flags };
}

function buildAuthConfig(fromAgent) {
  const normalized = String(fromAgent || 'antigravity').trim().toLowerCase();
  const suffix = AGENT_ENV_SUFFIX[normalized];
  if (!suffix) {
    throw new Error(`Unknown --from agent "${fromAgent}". Expected one of: ${Object.keys(AGENT_ENV_SUFFIX).join(', ')}`);
  }

  const activeRunId = (process.env.PAPERCLIP_RUN_ID || '').trim();
  const activeApiKey = (process.env.PAPERCLIP_API_KEY || '').trim();
  const useRunContext = Boolean(activeRunId && activeApiKey);

  const apiBase = normalizeApiBase(resolveEnv('PAPERCLIP_API_URL') || DEFAULT_API_URL);
  const companyId = resolveEnv('PAPERCLIP_COMPANY_ID');
  const keySlot = suffix === 'CODEX' ? 'PAPERCLIP_AGENT_KEY_CODEX' : `PAPERCLIP_KEY_${suffix}`;
  const apiKey = useRunContext ? activeApiKey : (resolveEnv(keySlot) || resolveEnv(`PAPERCLIP_AGENT_KEY_${suffix}`));

  if (!companyId) throw new Error('Missing PAPERCLIP_COMPANY_ID in env or HKCU\\Environment');
  if (!apiKey) throw new Error(`Missing ${keySlot} in env or HKCU\\Environment`);

  return {
    fromAgent: normalized,
    apiBase,
    companyId,
    apiKey,
    runId: useRunContext ? activeRunId : '',
    useRunContext,
  };
}

async function apiFetch(cfg, method, routePath, body = undefined) {
  const upper = method.toUpperCase();
  const url = `${cfg.apiBase}${routePath.startsWith('/') ? routePath : `/${routePath}`}`;
  const headers = {
    Accept: 'application/json',
    Authorization: `${AUTH_SCHEME} ${cfg.apiKey}`,
    'User-Agent': 'paperclip-handoff-helper/1.0',
  };
  if (cfg.runId && !['GET', 'HEAD'].includes(upper)) {
    headers['X-Paperclip-Run-Id'] = cfg.runId;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method: upper,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errMsg = json?.error || json?.message || text || `HTTP ${res.status}`;
    throw Object.assign(new Error(`${upper} ${routePath} failed (${res.status}): ${errMsg}`), { status: res.status });
  }
  return json;
}

async function resolveIssueId(cfg, ref) {
  if (UUID_RE.test(ref)) return ref;
  if (!IDENTIFIER_RE.test(ref)) throw new Error(`Invalid issue reference "${ref}"`);
  const list = await apiFetch(cfg, 'GET', `/companies/${encodeURIComponent(cfg.companyId)}/issues`);
  const found = (list || []).find((i) => String(i.identifier || '').toLowerCase() === ref.toLowerCase());
  if (!found) throw new Error(`Issue not found: ${ref}`);
  return found.id;
}

function formatComment(fromAgent, body, noPrefix = false) {
  const trimmed = String(body || '').trim();
  if (noPrefix || trimmed.startsWith(`[${fromAgent}]`)) return trimmed;
  return `[${fromAgent}] ${trimmed}`;
}

function issueState(issue, issueId, companyId) {
  if (issue?.id !== issueId || issue.companyId !== companyId ||
      !Number.isSafeInteger(issue.statusVersion) || issue.statusVersion < 0 ||
      !ISSUE_STATUSES.has(issue.status) ||
      typeof issue.updatedAt !== 'string' || Number.isNaN(Date.parse(issue.updatedAt)) ||
      ![issue.assigneeAgentId, issue.assigneeUserId, issue.checkoutRunId, issue.executionRunId, issue.executionLockedAt]
        .every((value) => value === null || (typeof value === 'string' && value.length > 0))) {
    throw new Error('Issue identity, assignment generation or lock state could not be verified');
  }
  return issue;
}

function issueLocked(issue) {
  return Boolean(issue.checkoutRunId || issue.executionRunId || issue.executionLockedAt);
}

function commentAuthorMatches(comment, sourceId) {
  return comment?.authorAgentId === sourceId && !comment.authorUserId;
}

function checkHandoffAnnotation(comment, body, issueId, sourceId, runId, boardAttemptId = null) {
  const authorConfirmed = (commentAuthorMatches(comment, sourceId) &&
      (!runId || comment.createdByRunId === runId)) ||
    (boardAttemptId && comment?.clientRequestId === boardAttemptId && !comment.authorAgentId &&
      typeof comment.authorUserId === 'string' && comment.authorUserId.length > 0);
  if (!comment || !UUID_RE.test(comment.id ?? '') || comment.issueId !== issueId ||
      comment.body !== body || !authorConfirmed) {
    throw new Error('The handoff annotation or its author could not be verified');
  }
  return comment;
}

async function runHandoff(cfg, flags) {
  const { issue: issueRef, to: toAgentName } = flags;
  const hasStructuredReceipt = Boolean(flags.changed || flags.verified || flags.remaining || flags['next-owner']);
  const structuredReceipt = hasStructuredReceipt
    ? formatFourLineReceipt({
        changed: flags.changed || '',
        verified: flags.verified || '',
        remaining: flags.remaining || '',
        nextOwner: flags['next-owner'] || toAgentName || '',
      })
    : '';
  const receiptBlock = [flags.receipt || '', structuredReceipt].filter((s) => String(s).trim()).join('\n');
  const commentText = [flags.comment || '', receiptBlock].filter((s) => String(s).trim()).join('\n\n');
  const nextStatus = flags.status || 'todo';
  const noWake = Boolean(flags['no-wake']);
  const attemptId = flags['attempt-id'] || randomUUID();
  const sourceVersion = flags['source-version'] === undefined ? null : Number(flags['source-version']);
  const resume = flags['source-version'] !== undefined;
  const resumeCommentId = flags['resume-comment-id'];
  const releasedAt = flags['released-at'];
  if (!issueRef || !toAgentName || !commentText) throw new Error('handoff requires --issue, --to, and --comment (or --receipt / --changed)');
  if (!ISSUE_STATUSES.has(nextStatus)) throw new Error('Invalid issue status for handoff');
  if (flags.resume !== undefined) {
    throw new Error('Wake-only recovery is disabled. Verify Paperclip’s assignment wake for this issue and generation.');
  }
  if (!REQUEST_UUID_RE.test(attemptId)) throw new Error('--attempt-id must be a valid UUID');
  if ((resume && (!flags['attempt-id'] || !/^(0|[1-9][0-9]*)$/.test(flags['source-version']) ||
        !Number.isSafeInteger(sourceVersion))) ||
      ((resumeCommentId || releasedAt) && !resume) ||
      (resumeCommentId && !UUID_RE.test(resumeCommentId)) ||
      (releasedAt && Number.isNaN(Date.parse(releasedAt)))) {
    throw new Error('Recovery requires the exact attempt ID and source version from the receipt');
  }
  assertSafePayload({ comment: commentText });

  // An agent link in a comment can queue an early mention before assignment.
  const plainComment = formatComment(cfg.fromAgent, commentText.replace(/\[@?([^\]]+)\]\(agent:\/\/[^)]+\)/gi, '$1')
    .replace(/(^|[^\w@])@([a-z0-9][a-z0-9_-]*)/gi, '$1$2')
    .replace(/agent:\/\//gi, 'agent reference '), Boolean(flags['no-prefix']));
  const receiptCheck = checkFourLineReceipt(plainComment);
  const warnings = [];
  if (!receiptCheck.ok) {
    warnings.push(receiptCheck.warning);
    console.error(receiptCheck.warning);
  }
  if (flags['dry-run']) {
    const target = Object.keys(AGENT_ENV_SUFFIX).find((name) => name === toAgentName.toLowerCase());
    assertTargetRunnable(target && { name: target, status: 'idle' }, Boolean(flags.force));
    return {
      ok: true,
      action: 'handoff',
      dryRun: true,
      issue: issueRef,
      to: target,
      status: nextStatus,
      steps: resume ? ['verify_annotation', 'release', 'patch_assignee'] : ['comment', 'release', 'patch_assignee'],
      wakeup: noWake ? 'defer_on_assignment' : 'managed_by_paperclip',
      expandedComment: plainComment,
      receiptCheck,
      warnings,
    };
  }

  const [issueId, agents] = await Promise.all([
    resolveIssueId(cfg, issueRef),
    apiFetch(cfg, 'GET', `/companies/${encodeURIComponent(cfg.companyId)}/agents`),
  ]);
  if (!UUID_RE.test(issueId ?? '') || !Array.isArray(agents)) throw new Error('Issue or agent identity could not be verified');
  const findAgent = (name) => agents.find((agent) => agent?.name?.toLowerCase() === name.toLowerCase());
  const source = findAgent(cfg.fromAgent);
  const target = findAgent(toAgentName);
  assertTargetRunnable(target, Boolean(flags.force));
  if (!UUID_RE.test(source?.id ?? '') || !UUID_RE.test(target.id ?? '') || source.id === target.id) {
    throw new Error('A handoff needs a verified sender and a different receiving agent');
  }

  if (cfg.useRunContext) {
    const actor = await apiFetch(cfg, 'GET', '/agents/me');
    if (actor?.id !== source.id || actor.companyId !== cfg.companyId) {
      throw new Error('The authenticated agent does not match the sender');
    }
  }

  const issuePath = `/issues/${encodeURIComponent(issueId)}`;
  const commentsPath = `${issuePath}/comments`;
  const readIssue = async () => issueState(await apiFetch(cfg, 'GET', issuePath), issueId, cfg.companyId);
  const assertNoOtherRuns = async () => {
    const runs = await apiFetch(cfg, 'GET', `${issuePath}/live-runs`);
    const blocking = filterBlockingLiveRuns(runs, cfg.runId);
    if (blocking.length) throw new Error(`Issue still has ${blocking.length} live run(s); wait for those runs to finish`);
    if (cfg.runId && runs.some((run) => run.id === cfg.runId && run.agentId !== source.id)) {
      throw new Error('The authenticated run does not belong to the sender');
    }
  };
  const issue = await readIssue();
  const generation = sourceVersion ?? issue.statusVersion;
  const progress = { comment: 'pending', release: 'not_needed', assignment: 'pending', wakeup: 'unverified' };
  const receipt = {
    action: 'handoff',
    issueId,
    identifier: issue.identifier || issueId,
    assignee: agents.find((agent) => agent.id === issue.assigneeAgentId)?.name ?? null,
    status: issue.status,
    requestedAssignee: target.name,
    requestedStatus: nextStatus,
    attemptId,
    sourceVersion: generation,
    progress,
    receiptCheck,
    warnings,
  };
  if (issue.assigneeAgentId === target.id) {
    return { ...receipt, ok: false, outcome: 'already_assigned', error: 'Target already assigned. Verify the assignment and wake in Paperclip.' };
  }
  if (issue.assigneeUserId || (releasedAt
    ? (!resume || !cfg.useRunContext || issue.assigneeAgentId !== null || issue.statusVersion !== generation + 1 ||
        issue.updatedAt !== releasedAt || issueLocked(issue))
    : (issue.assigneeAgentId !== source.id || issue.statusVersion !== generation))) {
    throw new Error('Current assignment is outside this handoff or has changed since its receipt');
  }
  await assertNoOtherRuns();
  if (cfg.useRunContext && [issue.checkoutRunId, issue.executionRunId].some((runId) => runId && runId !== cfg.runId)) {
    throw new Error('The checkout or execution lock is held by a different run');
  }
  const locked = issueLocked(issue);
  const releasedStatus = locked && cfg.useRunContext && issue.status === 'in_progress' ? 'todo' : issue.status;
  if (noWake && nextStatus !== releasedStatus) {
    throw new Error('--no-wake requires an assignment-only update; use the status the issue will have after release');
  }

  const digest = createHash('sha256').update(JSON.stringify([issueId, source.id, target.id, generation,
    nextStatus, noWake, plainComment])).digest('hex');
  const annotation = `<!-- paperclip-handoff:v2:${attemptId}:${digest} -->`;
  const body = `${plainComment}\n\n${annotation}`;
  const comments = resumeCommentId
    ? [await apiFetch(cfg, 'GET', `${commentsPath}/${encodeURIComponent(resumeCommentId)}`)]
    : await apiFetch(cfg, 'GET', commentsPath);
  if (!Array.isArray(comments) || comments.some((entry) => typeof entry?.body !== 'string')) {
    throw new Error('Issue comment state could not be verified');
  }
  if (resume) {
    const existing = comments.find((entry) => entry.body === body);
    receipt.commentId = checkHandoffAnnotation(existing, body, issueId, source.id, cfg.runId).id;
    progress.comment = 'confirmed';
  } else if (comments.some((entry) => entry.body.endsWith(`:${digest} -->`))) {
    throw new Error('An annotation for this assignment and request already exists. Validate the previous receipt before resuming.');
  }

  let current = issue;
  let step = 'comment';
  const checkCurrent = async () => {
    await assertNoOtherRuns();
    const latest = await readIssue();
    const fields = ['assigneeAgentId', 'assigneeUserId', 'statusVersion', 'status', 'checkoutRunId',
      'executionRunId', 'executionLockedAt'];
    if (fields.some((field) => latest[field] !== current[field]) ||
        (receipt.releasedAt && latest.updatedAt !== current.updatedAt)) {
      throw new Error('Assignment or lock changed during handoff');
    }
  };
  try {
    if (!resume) {
      await checkCurrent();
      const posted = await apiFetch(cfg, 'POST', commentsPath, { body, clientRequestId: attemptId });
      receipt.commentId = checkHandoffAnnotation(posted, body, issueId, source.id, cfg.runId, cfg.useRunContext ? null : attemptId).id;
      progress.comment = 'confirmed';
    }
    step = 'release';
    progress.release = locked ? 'pending' : 'not_needed';
    if (locked) {
      await checkCurrent();
      const releasePath = cfg.useRunContext ? `${issuePath}/release` : `${issuePath}/admin/force-release`;
      const response = await apiFetch(cfg, 'POST', releasePath);
      const released = issueState(cfg.useRunContext ? response : response?.issue, issueId, cfg.companyId);
      const releaseOwner = cfg.useRunContext && !['done', 'cancelled'].includes(issue.status) ? null : source.id;
      if (released.assigneeAgentId !== releaseOwner || released.assigneeUserId || issueLocked(released) ||
          released.status !== releasedStatus || released.statusVersion !== generation + (releaseOwner === null ? 1 : 0)) {
        throw new Error('Release did not return the expected ownership transition');
      }
      receipt.releasedAt = released.updatedAt;
      current = released;
      progress.release = 'confirmed';
      receipt.assignee = releaseOwner === null ? null : source.name;
      receipt.status = released.status;
    } else if (releasedAt) {
      receipt.releasedAt = releasedAt;
    }

    step = 'assignment';
    await checkCurrent();
    const change = noWake ? { assigneeAgentId: target.id, deferWakeForGoal: true }
      : { assigneeAgentId: target.id, status: nextStatus };
    // Paperclip's version precondition only supports status-only backlog promotion.
    // Re-read just before PATCH and verify the returned and current issue afterward.
    const updated = issueState(await apiFetch(cfg, 'PATCH', issuePath, change), issueId, cfg.companyId);
    const assigned = await readIssue();
    if (updated.assigneeAgentId !== target.id || updated.assigneeUserId ||
        updated.status !== nextStatus || updated.statusVersion !== current.statusVersion + 1 ||
        assigned.assigneeAgentId !== target.id || assigned.assigneeUserId ||
        assigned.status !== nextStatus || assigned.statusVersion !== updated.statusVersion) {
      throw new Error('Assignment could not be proved from the response and current issue');
    }
    receipt.assignee = target.name;
    receipt.status = assigned.status;
    receipt.assignmentVersion = assigned.statusVersion;
    progress.assignment = 'confirmed';
  } catch (err) {
    progress[step] = 'unconfirmed';
    const mayResume = step !== 'release' && (progress.comment !== 'confirmed' || cfg.useRunContext);
    return {
      ...receipt,
      ok: false,
      outcome: 'incomplete',
      failedStep: step,
      httpStatus: err?.status,
      error: `Handoff ${step} did not complete with a confirmed response`,
      recovery: mayResume
        ? 'Check this attempt in Paperclip before retrying. Resume only a verified annotation and unchanged source or confirmed release. Check the assignment wake separately.'
        : 'Reconcile this attempt in Paperclip before any further mutation. Do not retry an uncertain release or send an extra wake.',
    };
  }
  // The installed issue mutation endpoint schedules assignment wakes. A helper
  // POST here could duplicate an admitted wake or wake a superseding assignment.
  progress.wakeup = noWake ? 'deferred_by_request'
    : ['backlog', 'done', 'cancelled'].includes(nextStatus) ? 'not_scheduled_for_status' : 'managed_by_paperclip';
  return { ...receipt, ok: true, outcome: 'complete', wakeup: progress.wakeup };
}

async function runCreate(cfg, flags) {
  const projectName = flags.project || 'Agent Ops';
  const title = flags.title;
  const hasStructuredReceipt = Boolean(flags.changed || flags.verified || flags.remaining || flags['next-owner']);
  const structuredReceipt = hasStructuredReceipt
    ? formatFourLineReceipt({
        changed: flags.changed || '',
        verified: flags.verified || '',
        remaining: flags.remaining || '',
        nextOwner: flags['next-owner'] || flags.to || '',
      })
    : '';
  const receiptBlock = [flags.receipt || '', structuredReceipt].filter((s) => String(s).trim()).join('\n');
  const description = [flags.description || '', receiptBlock].filter((s) => String(s).trim()).join('\n\n');
  const toAgentName = flags.to;
  const priority = flags.priority || 'medium';
  if (!title || !toAgentName) {
    throw new Error('create requires --title and --to (and optional --project, --description, --receipt, --changed, --verified, --remaining, --next-owner, --parent, --priority, --client-request-id, --handoff-id, --wake)');
  }

  assertSafePayload({ title, description });
  const clientRequestId = buildCreateClientRequestId({
    fromAgent: cfg.fromAgent,
    toAgent: toAgentName,
    projectName,
    title,
    parent: flags.parent || '',
    handoffId: flags['handoff-id'] || '',
    explicitId: flags['client-request-id'] || '',
  });
  const receiptCheck = checkFourLineReceipt(description);
  const warnings = [];
  if (!receiptCheck.ok) {
    warnings.push(receiptCheck.warning);
    console.error(receiptCheck.warning);
  }

  if (flags['dry-run']) {
    const mockAgents = Object.keys(AGENT_ENV_SUFFIX).map((name, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      name,
      status: 'idle',
    }));
    const target = mockAgents.find((a) => a.name === toAgentName.toLowerCase());
    assertTargetRunnable(target, Boolean(flags.force));
    return {
      ok: true,
      dryRun: true,
      action: 'create',
      project: projectName,
      title,
      to: target.name,
      priority,
      clientRequestId,
      wake: Boolean(flags.wake),
      expandedDescription: expandAgentMentions(description, mockAgents),
      receiptCheck,
      warnings,
    };
  }

  const [agents, projects] = await Promise.all([
    apiFetch(cfg, 'GET', `/companies/${encodeURIComponent(cfg.companyId)}/agents`),
    apiFetch(cfg, 'GET', `/companies/${encodeURIComponent(cfg.companyId)}/projects`),
  ]);
  const target = (agents || []).find((a) => String(a.name || '').toLowerCase() === toAgentName.toLowerCase());
  assertTargetRunnable(target, Boolean(flags.force));

  const proj = (projects || []).find((p) => String(p.name || '').toLowerCase() === projectName.toLowerCase());
  if (!proj) throw new Error(`Project not found: ${projectName}`);

  let parentId = undefined;
  if (flags.parent) {
    parentId = await resolveIssueId(cfg, flags.parent);
  }

  const created = await apiFetch(cfg, 'POST', `/companies/${encodeURIComponent(cfg.companyId)}/issues`, {
    title,
    description: expandAgentMentions(description, agents),
    projectId: proj.id,
    priority,
    status: 'todo',
    assigneeAgentId: target.id,
    clientRequestId,
    ...(parentId ? { parentId } : {}),
  });

  if (!UUID_RE.test(created?.id ?? '') || created.assigneeAgentId !== target.id || created.status !== 'todo') {
    throw new Error('Creation or assignment was not confirmed. Check Paperclip before retrying.');
  }

  return {
    ok: true,
    action: 'create',
    issueId: created?.id,
    identifier: created?.identifier,
    project: proj.name,
    assignee: target.name,
    clientRequestId,
    wakeup: 'managed_by_paperclip',
    receiptCheck,
    warnings,
  };
}

function printUsage() {
  console.log([
    'Usage:',
    '  node paperclip-handoff.mjs handoff --from <agent> --to <agent> --issue <id|JOSA-N> --comment "<text>" [--status todo] [--dry-run] [--force]',
    '  Paperclip schedules the assignment wake. Verify it there if uncertain.',
    '  For verified pre-assignment recovery in the same sender run, repeat the arguments with --attempt-id <uuid> --source-version <n> [--resume-comment-id <id>].',
    '  If the authenticated run released its assignment, also pass --released-at <exact timestamp from the receipt>.',
    '  --no-wake requires an assignment-only update and preserves the post-release status.',
    '  create --wake is accepted for existing callers. Paperclip already schedules the assignment wake.',
    '  node paperclip-handoff.mjs create  --from <agent> --to <agent> --title "<title>" [--project "Agent Ops"] [--description "<text>"] [--parent <id>] [--priority medium] [--wake] [--dry-run] [--force]',
  ].join('\n'));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function withHandoffLock(lockKey, fn, timeoutMs = 15000) {
  const safeKey = String(lockKey || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  const lockDir = path.join(os.homedir(), '.paperclip', 'instances', 'default', 'run');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `handoff-${safeKey}.lock`);
  const deadline = Date.now() + Math.max(500, timeoutMs);
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 60000) {
          let holderPid = 0;
          try {
            holderPid = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid || 0);
          } catch {}
          if (!holderPid || !isPidAlive(holderPid)) {
            fs.unlinkSync(lockPath);
            continue;
          }
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Paperclip handoff lock (${lockPath})`);
      }
      await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 40)));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

async function main() {
  const { command, flags } = parseCli(process.argv.slice(2));
  if (flags.help || !command) {
    printUsage();
    process.exitCode = flags.help ? 0 : 2;
    return;
  }

  let cfg;
  if (flags['dry-run']) {
    cfg = {
      fromAgent: String(flags.from || 'antigravity').toLowerCase(),
      apiBase: normalizeApiBase(DEFAULT_API_URL),
      companyId: '00000000-0000-4000-8000-000000000000',
      apiKey: 'dry-run',
      runId: '',
      useRunContext: false,
    };
  } else {
    cfg = buildAuthConfig(flags.from || 'antigravity');
  }

  let result;
  if (command === 'handoff') {
    result = flags['dry-run']
      ? await runHandoff(cfg, flags)
      : await withHandoffLock(`issue-${flags.issue || 'global'}`, () => runHandoff(cfg, flags));
  } else if (command === 'create') {
    result = flags['dry-run']
      ? await runCreate(cfg, flags)
      : await withHandoffLock('create', () => runCreate(cfg, flags));
  } else {
    throw new Error(`Unknown command "${command}" (expected handoff or create)`);
  }
  if (result.ok) console.log(JSON.stringify(result));
  else {
    console.error(JSON.stringify(result));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(process.argv[1]).href.toLowerCase()) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  });
}
