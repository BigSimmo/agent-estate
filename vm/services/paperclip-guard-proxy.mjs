#!/usr/bin/env node
// Paperclip State-Aware Guard Proxy (127.0.0.1:3101 -> 127.0.0.1:3100)
// Node 24 ESM, zero external npm dependencies.

import http from 'node:http';
import net from 'node:net';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  readEstop, estopFile, requireStrongSecret, textHasValidProof, findStoredAssigneeProof, commentsSinceCheckout,
  storedAssigneeProofRefusal, isCompletionProof, terminalStatusRefusal, TERMINAL_ISSUE_STATUSES,
} from './paperclip-ops-common.mjs';
import { redactObjectPatientData } from './vendor/patient-filter.mjs';
import { checkPaperclipPhi, checkSecrets } from './paperclip-phi.mjs';

// The proof validators live in ops-common so the sweeper can use them without the patient filter.
export { textHasValidProof, findStoredAssigneeProof, commentsSinceCheckout, storedAssigneeProofRefusal, isCompletionProof };

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3101;
const DEFAULT_UPSTREAM_HOST = '127.0.0.1';
const DEFAULT_UPSTREAM_PORT = 3100;
const SSE_TIMEOUT_MS = 3600 * 1000;
const ME_CACHE_TTL_MS = 10_000;
const PROJECT_CACHE_TTL_MS = 30_000;

// Exact isApprovalReviewComment semantics from @paperclipai/server routes/issues.js:1202-1219
const APPROVAL_NEGATION_REGEX =
  /\b(?:NOT|REJECT(?:ED|ING|S)?|DENY|DENIED|DENYING|BLOCK(?:ED|ING|S)?|CHANGES?\s+REQUESTED)\b/i;

export function isApprovalReviewComment(body) {
  if (typeof body !== 'string') return false;
  const normalized = body.replace(/\r\n?/g, '\n');
  const headingMatch = normalized.match(/(?:^|\n)##\s*Review:\s*([^\n]*)/i);
  if (headingMatch) {
    const headingText = headingMatch[1];
    if (/\bAPPROVED\b/i.test(headingText) && !APPROVAL_NEGATION_REGEX.test(headingText)) {
      return true;
    }
  }
  return (
    /^[ \t]*kind[ \t]*:[ \t]*review[ \t]*\n[ \t]*decision[ \t]*:[ \t]*approved[ \t]*$/im.test(normalized) ||
    /^[ \t]*decision[ \t]*:[ \t]*approved[ \t]*\n[ \t]*kind[ \t]*:[ \t]*review[ \t]*$/im.test(normalized)
  );
}

const RESTRICTED_NON_BOARD_PATTERNS = [
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?tools\/policies(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?tools\/profiles(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?tools\/connections(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?trust-rules(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?board-api-keys(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?approvals\/[^/]+\/(?:approve|chat-approve|reject)(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?agents\/[^/]+\/permissions(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?members\/[^/]+\/permissions(?:\/|$)/i,
  /^\/(?:api\/)?cli-auth\/challenges\/[^/]+\/approve(?:\/|$)/i,
  /^\/(?:api\/)?setup-secret(?:\/|$)/i,
];

const ATTACHMENT_PATH_RE =
  /^\/(?:api\/)?(?:(?:companies\/[^/]+\/)?(?:issues\/[^/]+\/)?attachments|cases\/[^/]+\/attachments|assets)(?:\/|$)/i;

const AUTOMATION_ALLOWED_FIELDS = new Set(['assigneeAgentId', 'assigneeUserId', 'status']);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBodyBuffer(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifyGithubWebhook(req, rawBody, secret) {
  // Fail closed if secret is unset — never trust header-only spoofing
  if (!secret) return false;
  const sig = String(
    req.headers['x-paperclip-signature-256'] || req.headers['x-hub-signature-256'] || '',
  );
  if (!sig.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function upstreamRequest(upstreamHost, upstreamPort, method, path, headers = {}, body, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: upstreamHost, port: upstreamPort, method, path, headers, signal },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json
          }
          resolve({ statusCode: res.statusCode || 500, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function isRestrictedNonBoardRoute(method, pathname) {
  if (method === 'DELETE' && /^\/(?:api\/)?(?:companies\/[^/]+\/)?(?:issues|projects)(?:\/|$)/i.test(pathname)) {
    return true;
  }
  return RESTRICTED_NON_BOARD_PATTERNS.some((re) => re.test(pathname));
}

function isAutomationAllowedRoute(method, pathname, parsedBody) {
  if (method === 'GET' || method === 'HEAD') return true;
  if (method === 'POST') {
    if (
      /^\/(?:api\/)?issues\/[^/]+\/(?:checkout|release|force-release|admin\/force-release)(?:\/|$)/i.test(
        pathname,
      )
    ) {
      return true;
    }
    if (/^\/(?:api\/)?admin\/force-release(?:\/|$)/i.test(pathname)) {
      return true;
    }
    return false;
  }
  if (method === 'PATCH') {
    if (/^\/(?:api\/)?issues\/[^/]+$/i.test(pathname) && parsedBody && typeof parsedBody === 'object') {
      const keys = Object.keys(parsedBody);
      return keys.length > 0 && keys.every((k) => AUTOMATION_ALLOWED_FIELDS.has(k));
    }
    return false;
  }
  return false;
}

async function fetchIssueContext(upstreamHost, upstreamPort, issueId, reqHeaders) {
  const fwdHeaders = {};
  if (reqHeaders.authorization) fwdHeaders.authorization = reqHeaders.authorization;
  if (reqHeaders.cookie) fwdHeaders.cookie = reqHeaders.cookie;
  if (reqHeaders['x-paperclip-agent-id']) fwdHeaders['x-paperclip-agent-id'] = reqHeaders['x-paperclip-agent-id'];

  const [issueRes, commentsRes, childrenRes] = await Promise.all([
    upstreamRequest(upstreamHost, upstreamPort, 'GET', `/api/issues/${encodeURIComponent(issueId)}`, fwdHeaders),
    upstreamRequest(upstreamHost, upstreamPort, 'GET', `/api/issues/${encodeURIComponent(issueId)}/comments`, fwdHeaders),
    upstreamRequest(upstreamHost, upstreamPort, 'GET', `/api/issues/${encodeURIComponent(issueId)}/children`, fwdHeaders),
  ]);

  const issue =
    issueRes.statusCode < 400 && issueRes.json && typeof issueRes.json === 'object' ? issueRes.json : null;
  const comments = Array.isArray(commentsRes.json)
    ? commentsRes.json
    : Array.isArray(commentsRes.json?.comments)
      ? commentsRes.json.comments
      : Array.isArray(issue?.comments)
        ? issue.comments
        : [];
  const children = Array.isArray(childrenRes.json)
    ? childrenRes.json
    : Array.isArray(childrenRes.json?.children)
      ? childrenRes.json.children
      : Array.isArray(issue?.children)
        ? issue.children
        : [];

  return { issue, comments, children, issueStatus: issueRes.statusCode };
}

function hasNonSelfPendingReviewPolicy(issue, caller) {
  if (!issue || issue.status === 'in_review') return false;
  const policy = issue.executionPolicy;
  if (!policy || !Array.isArray(policy.stages)) return false;

  const completed = new Set(issue.executionState?.completedStageIds ?? []);
  const nextStage = policy.stages.find(
    (s) => s && !completed.has(s.id) && (s.type === 'review' || s.type === 'approval'),
  );
  if (!nextStage) return false;

  const participants = Array.isArray(nextStage.participants) ? nextStage.participants : [];
  if (participants.length === 0) return false;

  return participants.some((p) => {
    if (caller.agentId && p.agentId) return p.agentId !== caller.agentId;
    if (caller.userId && p.userId) return p.userId !== caller.userId;
    return true;
  });
}

function checkIssueWideProofAndChildren(context, requestBody, caller) {
  const isVerifiedWebhook = caller.role === 'github-webhook';
  const candidateTexts = [];

  if (requestBody && typeof requestBody === 'object') {
    for (const key of ['proof', 'comment', 'body', 'resolutionNote', 'description']) {
      if (typeof requestBody[key] === 'string') {
        candidateTexts.push({ text: requestBody[key], allowWebhookProof: isVerifiedWebhook });
      }
    }
  }
  if (typeof context.issue?.description === 'string') {
    candidateTexts.push({ text: context.issue.description, allowWebhookProof: false });
  }
  for (const c of context.comments) {
    if (typeof c?.body === 'string') {
      const commentFromWebhook =
        c.authorType === 'github-webhook' ||
        c.metadata?.verifiedGithubWebhook === true ||
        c.verifiedGithubWebhook === true;
      candidateTexts.push({
        text: c.body,
        allowWebhookProof: isVerifiedWebhook || commentFromWebhook,
      });
    }
  }

  let hasValidProof = false;
  let sawForgedWebhook = false;
  for (const item of candidateTexts) {
    const res = textHasValidProof(item.text, { allowWebhookProof: item.allowWebhookProof });
    if (res.valid) {
      hasValidProof = true;
      break;
    }
    if (res.forgedWebhookProof) sawForgedWebhook = true;
  }

  if (!hasValidProof) {
    return {
      ok: false,
      error: sawForgedWebhook ? 'forged_pr_merged_url_proof' : 'missing_issue_wide_proof',
      message: sawForgedWebhook
        ? 'pr_merged_url/[github-webhook] proof can only be supplied by an HMAC-verified github-webhook caller'
        : 'Final close requires structured issue-wide [PROOF] evidence (command=... and exit_code=0 or verified_at=...)',
    };
  }

  const openChildren = (context.children || []).filter(
    (ch) => ch && !['done', 'cancelled'].includes(String(ch.status || '').toLowerCase()),
  );
  if (openChildren.length > 0) {
    return {
      ok: false,
      error: 'open_child_issues',
      message: `Cannot close issue while ${openChildren.length} child issue(s) remain open`,
      openChildIds: openChildren.map((c) => c.id),
    };
  }

  return { ok: true };
}

function forwardToUpstream(req, rawBody, res, opts) {
  const isSse =
    String(req.headers.accept || '').includes('text/event-stream') ||
    /\/(?:events|stream)(?:$|\?)/i.test(req.url || '');

  const headers = { ...req.headers };
  delete headers.host;
  // Strip spoofable actor headers before forwarding upstream
  delete headers['x-paperclip-actor-role'];
  delete headers['x-github-webhook-verified'];

  if (rawBody.length > 0) {
    headers['content-length'] = String(rawBody.length);
  }
  headers['x-forwarded-host'] = req.headers.host || `${opts.host}:${opts.port}`;
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';

  const upReq = http.request(
    {
      hostname: opts.upstreamHost,
      port: opts.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
      timeout: isSse ? SSE_TIMEOUT_MS : 0,
    },
    (upRes) => {
      if (isSse) {
        res.setTimeout(SSE_TIMEOUT_MS);
      }
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'upstream_error', message: err.message });
    } else {
      res.destroy();
    }
  });
  if (rawBody.length > 0) upReq.write(rawBody);
  upReq.end();
}

export function createGuardProxyServer(userOptions = {}) {
  const opts = {
    host: userOptions.host ?? DEFAULT_HOST,
    port: userOptions.port ?? DEFAULT_PORT,
    upstreamHost: userOptions.upstreamHost ?? DEFAULT_UPSTREAM_HOST,
    upstreamPort: userOptions.upstreamPort ?? DEFAULT_UPSTREAM_PORT,
    automationKey: userOptions.automationKey ?? process.env.PAPERCLIP_AUTOMATION_KEY ?? '',
    estopFile: userOptions.estopFile ?? estopFile(),
    boardKey: userOptions.boardKey ?? process.env.PAPERCLIP_BOARD_KEY ?? '',
    githubWebhookSecret:
      userOptions.githubWebhookSecret ?? process.env.PAPERCLIP_GITHUB_WEBHOOK_SECRET ?? '',
  };

  // Short-lived cache for :3100 /api/me lookups keyed by Cookie/Authorization
  const meCache = new Map();
  // Short-lived cache for :3100 project metadata (visibility / privacy check)
  const projectCache = new Map();

  async function fetchProjectInfo(projectId, companyId, reqHeaders) {
    if (!projectId) return null;
    const now = Date.now();
    const cached = projectCache.get(projectId);
    if (cached && cached.expiresAt > now) {
      return cached.project;
    }

    const fwdHeaders = {};
    if (opts.automationKey) {
      fwdHeaders.authorization = `Bearer ${opts.automationKey}`;
    } else {
      if (reqHeaders?.authorization) fwdHeaders.authorization = reqHeaders.authorization;
      if (reqHeaders?.cookie) fwdHeaders.cookie = reqHeaders.cookie;
    }

    try {
      const single = await upstreamRequest(
        opts.upstreamHost,
        opts.upstreamPort,
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}`,
        fwdHeaders,
      );
      if (single.statusCode < 400 && single.json && typeof single.json === 'object' && single.json.id) {
        const proj = single.json.project || single.json;
        projectCache.set(proj.id, { project: proj, expiresAt: now + PROJECT_CACHE_TTL_MS });
        return proj;
      }
      if (companyId) {
        const listRes = await upstreamRequest(
          opts.upstreamHost,
          opts.upstreamPort,
          'GET',
          `/api/companies/${encodeURIComponent(companyId)}/projects`,
          fwdHeaders,
        );
        const list = Array.isArray(listRes.json)
          ? listRes.json
          : Array.isArray(listRes.json?.projects)
            ? listRes.json.projects
            : [];
        for (const p of list) {
          if (p && p.id) {
            projectCache.set(p.id, { project: p, expiresAt: now + PROJECT_CACHE_TTL_MS });
          }
        }
        return projectCache.get(projectId)?.project || null;
      }
    } catch {
      // Fail open to upstream Paperclip authorization if project lookup cannot be completed.
    }
    return null;
  }

  async function inspectPrivateProjectAssignment(method, pathname, bodyObj, reqHeaders, existingIssue = null) {
    if (!bodyObj || typeof bodyObj !== 'object') return null;

    const createMatch =
      method === 'POST' && pathname.match(/^\/(?:api\/)?(?:companies\/([^/]+)\/)?issues$/i);
    const patchMatch =
      method === 'PATCH' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)$/i);
    if (!createMatch && !patchMatch) return null;

    const hasProjectField = bodyObj.projectId !== undefined || bodyObj.project_id !== undefined;
    const hasAssigneeField =
      bodyObj.assigneeAgentId !== undefined || bodyObj.assignee_agent_id !== undefined;
    if (patchMatch && !hasProjectField && !hasAssigneeField) return null;

    const effectiveProjectId = hasProjectField
      ? bodyObj.projectId ?? bodyObj.project_id
      : existingIssue?.projectId ?? existingIssue?.project_id ?? null;
    const effectiveAssigneeAgentId = hasAssigneeField
      ? bodyObj.assigneeAgentId ?? bodyObj.assignee_agent_id
      : existingIssue?.assigneeAgentId ?? existingIssue?.assignee_agent_id ?? null;

    if (!effectiveProjectId || !effectiveAssigneeAgentId) return null;

    const companyId =
      (createMatch && createMatch[1] ? decodeURIComponent(createMatch[1]) : null) ??
      bodyObj.companyId ??
      bodyObj.company_id ??
      existingIssue?.companyId ??
      existingIssue?.company_id ??
      null;

    const project = await fetchProjectInfo(String(effectiveProjectId), companyId ? String(companyId) : null, reqHeaders);
    if (!project || project.visibility !== 'private') return null;

    const members = Array.isArray(project.accessMembers)
      ? project.accessMembers
      : Array.isArray(project.members)
        ? project.members
        : null;
    const agentIdStr = String(effectiveAssigneeAgentId);
    const hasAccess = Boolean(
      members &&
        members.some((m) => m === agentIdStr || m?.agentId === agentIdStr || m?.id === agentIdStr),
    );
    if (hasAccess) return null;

    return {
      status: 422,
      payload: {
        error: 'private_project_agent_blocked',
        projectId: String(effectiveProjectId),
        projectName: project.name || null,
        assigneeAgentId: agentIdStr,
        suggestedProject: 'Agent Ops',
        message: `Cannot assign agent to private project "${project.name || effectiveProjectId}" (agent has no access). Use an open project such as "Agent Ops" or leave unassigned.`,
      },
    };
  }

  async function resolveCaller(req, rawBody) {
    // (a) HMAC-verified github-webhook (fail closed if secret unset)
    if (verifyGithubWebhook(req, rawBody, opts.githubWebhookSecret)) {
      return { role: 'github-webhook', agentId: null, userId: 'github-webhook' };
    }

    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

    // (b) Dedicated automation key
    if (opts.automationKey && token && token === opts.automationKey) {
      return { role: 'paperclip-automation', agentId: null, userId: 'paperclip-automation' };
    }
    if (opts.boardKey && token && token === opts.boardKey) {
      return { role: 'board', agentId: null, userId: 'board' };
    }

    // (c) Better Auth cookie / token lookup via :3100 /api/me (never trust X-Paperclip-Actor-Role!)
    const cookie = String(req.headers.cookie || '');
    const cacheKey = `${auth}|${cookie}`;
    if (auth || cookie) {
      const cached = meCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.caller;
      }
      try {
        const fwd = {};
        if (auth) fwd.authorization = auth;
        if (cookie) fwd.cookie = cookie;
        let meRes = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET', '/api/me', fwd);
        if (meRes.statusCode !== 200) {
          const sessRes = await upstreamRequest(
            opts.upstreamHost,
            opts.upstreamPort,
            'GET',
            '/api/auth/get-session',
            fwd,
          );
          if (sessRes.statusCode === 200 && sessRes.json && typeof sessRes.json === 'object') {
            const uid = sessRes.json.user?.id || sessRes.json.session?.userId || null;
            if (uid) {
              meRes = { statusCode: 200, json: { role: 'board', actorType: 'user', userId: uid } };
            }
          }
        }
        if (meRes.statusCode !== 200) {
          const agRes = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET', '/api/agents/me', fwd);
          if (agRes.statusCode === 200 && agRes.json?.id) {
            meRes = { statusCode: 200, json: { actorType: 'agent', agentId: agRes.json.id } };
          }
        }
        if (meRes.statusCode === 200 && meRes.json && typeof meRes.json === 'object') {
          const me = meRes.json;
          let caller;
          if (me.role === 'board' || me.actorType === 'user' || me.type === 'board' || me.isBoard === true) {
            caller = { role: 'board', agentId: null, userId: me.userId || me.id || 'board' };
          } else if (me.actorType === 'agent' || me.agentId) {
            caller = { role: 'agent', agentId: me.agentId || me.id || null, userId: null };
          } else {
            caller = { role: 'unknown', agentId: null, userId: null };
          }
          meCache.set(cacheKey, { caller, expiresAt: Date.now() + ME_CACHE_TTL_MS });
          return caller;
        }
      } catch {
        // fail closed to unknown/agent
      }
    }

    const agentId = req.headers['x-paperclip-agent-id']
      ? String(req.headers['x-paperclip-agent-id'])
      : null;
    return {
      role: agentId ? 'agent' : 'unknown',
      agentId,
      userId: null,
    };
  }

  function terminalStatusResponse(issueId, caller, reason, currentStatus, requested) {
    const who = caller.agentId || caller.role;
    console.warn(`[paperclip-guard-proxy] refused ${who} status change on issue ${issueId}: ${reason} ` +
      `(current=${currentStatus ?? 'unknown'}, requested=${requested})`);
    const messages = {
      issue_terminal_status: 'This issue is cancelled or done. Only a board user can reopen it; post a comment instead.',
      human_terminal_status: 'A board user last set this issue to cancelled or done. Only a board user can change its status now; post a comment instead.',
      issue_status_unverified: 'The issue status could not be verified, so the status change was not applied. Retry or post a comment instead.',
    };
    return { status: 409, payload: { error: 'status_change_refused', reason, currentStatus: currentStatus ?? null, message: messages[reason] } };
  }

  async function nonBoardStatusRefusal(issueId, issue, requestedStatus, reqHeaders, caller) {
    let reason = terminalStatusRefusal(issue, requestedStatus);
    if (!reason && issue && String(requestedStatus ?? '').toLowerCase() !== String(issue.status || '').toLowerCase()) {
      // Read activity with the board key when configured, so agent-key read scope cannot turn this into a refusal.
      const fwd = {};
      if (opts.boardKey) fwd.authorization = `Bearer ${opts.boardKey}`;
      else {
        if (reqHeaders.authorization) fwd.authorization = reqHeaders.authorization;
        if (reqHeaders.cookie) fwd.cookie = reqHeaders.cookie;
      }
      const res = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
        `/api/issues/${encodeURIComponent(issueId)}/activity`, fwd).catch(() => null);
      const events = res?.statusCode === 200
        ? (Array.isArray(res.json) ? res.json : Array.isArray(res.json?.items) ? res.json.items : null)
        : null;
      reason = terminalStatusRefusal(issue, requestedStatus, events);
    }
    return reason ? terminalStatusResponse(issueId, caller, reason, issue?.status, requestedStatus) : null;
  }

  async function inspectIssueMutation(method, pathname, bodyObj, caller, reqHeaders) {
    const createIssueMatch =
      method === 'POST' && pathname.match(/^\/(?:api\/)?(?:companies\/[^/]+\/)?issues$/i);
    if (createIssueMatch && bodyObj && typeof bodyObj === 'object') {
      const privErr = await inspectPrivateProjectAssignment(method, pathname, bodyObj, reqHeaders, null);
      if (privErr) return privErr;
    }

    const patchIssueMatch = method === 'PATCH' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)$/i);
    if (patchIssueMatch && bodyObj && typeof bodyObj === 'object') {
      const issueId = decodeURIComponent(patchIssueMatch[1]);
      const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, reqHeaders);

      const privErr = await inspectPrivateProjectAssignment(method, pathname, bodyObj, reqHeaders, ctx.issue);
      if (privErr) return privErr;

      const existingChat =
        ctx.issue?.originating_chat ?? ctx.issue?.metadata?.originating_chat ?? null;
      const incomingChat =
        bodyObj.originating_chat !== undefined
          ? bodyObj.originating_chat
          : bodyObj.metadata?.originating_chat;
      if (
        existingChat !== null &&
        existingChat !== undefined &&
        incomingChat !== undefined &&
        incomingChat !== existingChat
      ) {
        return {
          status: 422,
          payload: {
            error: 'immutable_originating_chat',
            message: 'originating_chat cannot be modified once set',
          },
        };
      }

      if (bodyObj.status === 'done') {
        if (caller.role === 'paperclip-automation') {
          // Only ACK and proof posted since the latest checkout or reassignment count, as in the sweeper,
          // and the proof must be scoped to the whole assignment (scope=assignment, JOSA-543 format).
          const activity = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}/activity`, { authorization: reqHeaders.authorization });
          if (activity.statusCode !== 200 || !Array.isArray(activity.json)) {
            return { status: 422, payload: { error: 'issue_activity_unavailable' } };
          }
          const currentComments = commentsSinceCheckout(ctx.issue, activity.json, ctx.comments);
          const statusOnly = Object.keys(bodyObj).length === 1;
          const proof = statusOnly && findStoredAssigneeProof(ctx.issue, currentComments);
          if (!proof) {
            return {
              status: 422,
              payload: {
                error: 'missing_stored_assignee_proof',
                reason: statusOnly
                  ? storedAssigneeProofRefusal(ctx.issue, currentComments, ctx.comments)
                  : 'status_only_close_required',
                message: 'Automation requires a status-only close of a blocked issue with a stored assignee ACK and a [PROOF] line ending in scope=assignment, both posted since the latest checkout or reassignment',
              },
            };
          }
          if (hasNonSelfPendingReviewPolicy(ctx.issue, caller)) {
            return { status: 422, payload: { error: 'pending_issue_review' } };
          }
          // The live API exposes children through the company list, not the legacy children route.
          const { companyId, id } = ctx.issue;
          if (!companyId || !id) return { status: 422, payload: { error: 'issue_children_unavailable' } };
          const children = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/companies/${encodeURIComponent(companyId)}/issues?view=rows&parentIds=${encodeURIComponent(id)}&status=backlog,todo,in_progress,in_review,blocked`,
            { authorization: reqHeaders.authorization });
          if (children.statusCode !== 200 || !Array.isArray(children.json)) {
            return { status: 422, payload: { error: 'issue_children_unavailable' } };
          }
          const proofCheck = checkIssueWideProofAndChildren(
            { comments: [], children: children.json }, { proof }, caller);
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
          // Upstream has no conditional update, so re-read the issue last to keep the window before
          // the forwarded PATCH as short as possible. Refuse if it was reassigned, re-checked-out or unblocked.
          const recheck = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}`, { authorization: reqHeaders.authorization });
          const fresh = recheck.statusCode === 200 && recheck.json && typeof recheck.json === 'object' ? recheck.json : null;
          if (!fresh || fresh.status !== 'blocked' || fresh.assigneeAgentId !== ctx.issue.assigneeAgentId ||
              (fresh.executionLockedAt ?? null) !== (ctx.issue.executionLockedAt ?? null)) {
            return { status: 409, payload: { error: 'issue_changed_during_close' } };
          }
        } else if (!hasNonSelfPendingReviewPolicy(ctx.issue, caller)) {
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller);
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        }
      }

      // JOSA-804: only a board user may change the status of a cancelled/done issue, or override a
      // human's latest cancelled/done decision (a comment wake can move it to in_progress in core).
      // Fails closed for the status field only: if the issue or its activity cannot be read, the
      // status change is refused (409) and the agent can retry or comment instead.
      if (caller.role !== 'board' && Object.hasOwn(bodyObj, 'status')) {
        const refusal = await nonBoardStatusRefusal(issueId, ctx.issue, bodyObj.status, reqHeaders, caller);
        if (refusal) return refusal;
      }
    }

    const checkoutMatch = method === 'POST' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/checkout$/i);
    if (checkoutMatch && caller.role !== 'board') {
      const issueId = decodeURIComponent(checkoutMatch[1]);
      const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, reqHeaders);
      if (ctx.issue && TERMINAL_ISSUE_STATUSES.has(String(ctx.issue.status || '').toLowerCase())) {
        return terminalStatusResponse(issueId, caller, 'issue_terminal_status', ctx.issue.status, 'checkout');
      }
    }

    const commentMatch =
      method === 'POST' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/comments$/i);
    if (commentMatch && bodyObj && typeof bodyObj === 'object') {
      if (isApprovalReviewComment(bodyObj.body)) {
        const issueId = decodeURIComponent(commentMatch[1]);
        const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, reqHeaders);
        // Fail closed: unknown/missing issue is treated like in_review (no upstream 404 leak, no proof => 422)
        if (!ctx.issue || ctx.issue?.status === 'in_review') {
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller);
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        }
      }
    }

    const recoveryMatch =
      method === 'POST' &&
      pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/recovery-actions(?:\/[^/]+)?\/resolve$/i);
    if (recoveryMatch && bodyObj && typeof bodyObj === 'object') {
      if (bodyObj.outcome === 'resolved' || bodyObj.sourceIssueStatus === 'done') {
        const issueId = decodeURIComponent(recoveryMatch[1]);
        const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, reqHeaders);
        const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller);
        if (!proofCheck.ok) return { status: 422, payload: proofCheck };
      }
    }

    return null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'paperclip-guard-proxy' });
      }

      if (
        method === 'GET' &&
        (String(req.headers.accept || '').includes('text/event-stream') ||
          /\/(?:events|stream)$/i.test(pathname))
      ) {
        return forwardToUpstream(req, Buffer.alloc(0), res, opts);
      }

      if (['POST', 'PUT'].includes(method) && ATTACHMENT_PATH_RE.test(pathname)) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (
          ct.includes('multipart/form-data') ||
          ct.includes('application/pdf') ||
          ct.includes('application/octet-stream') ||
          !ct.includes('application/json')
        ) {
          req.resume();
          return sendJson(res, 422, {
            error: 'attachment_upload_blocked',
            message: 'Unvetted binary/PDF attachment uploads are blocked at :3101',
          });
        }
      }

      const rawBody = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
        ? await readBodyBuffer(req)
        : Buffer.alloc(0);

      const caller = await resolveCaller(req, rawBody);

      // Forged webhook-identity headers without a valid HMAC are rejected (403) BEFORE any upstream call.
      const claimsWebhook =
        String(req.headers['x-paperclip-actor-role'] || '').toLowerCase() === 'github-webhook' ||
        req.headers['x-github-webhook-verified'] !== undefined ||
        req.headers['x-paperclip-github-webhook'] !== undefined;
      if (claimsWebhook && caller.role !== 'github-webhook') {
        return sendJson(res, 403, {
          error: 'forged_webhook_identity',
          message: 'github-webhook identity requires a valid x-paperclip-signature-256 HMAC',
        });
      }

      // Cloud ESTOP: freeze all non-board writes. Humans (board) keep full access so they can
      // inspect and fix things; automation may only hand work back (release/force-release).
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && caller.role !== 'board') {
        const estop = readEstop(opts.estopFile);
        if (estop.active) {
          const isRelease = /\/(?:release|force-release|admin\/force-release)(?:\/|$)/i.test(pathname);
          if (!(caller.role === 'paperclip-automation' && isRelease)) {
            req.resume?.();
            return sendJson(res, 423, { error: 'estop_active', reason: estop.reason, since: estop.since });
          }
        }
      }

      let parsedBody = null;
      let forwardBody = rawBody;
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (rawBody.length > 0 && contentType.includes('application/json')) {
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'invalid_json' });
        }
      }

      // 1. Non-board caller restrictions (403)
      if (caller.role !== 'board') {
        if (isRestrictedNonBoardRoute(method, pathname)) {
          return sendJson(res, 403, {
            error: 'forbidden_non_board_route',
            message: `Caller role '${caller.role}' cannot access ${method} ${pathname}`,
          });
        }
      }

      // 2. Scoped paperclip-automation allow-list (403)
      if (caller.role === 'paperclip-automation') {
        if (!isAutomationAllowedRoute(method, pathname, parsedBody)) {
          return sendJson(res, 403, {
            error: 'forbidden_automation_scope',
            message: 'paperclip-automation is restricted to checkout, release, force-release, assign, and status only',
          });
        }
      }

      // 3. /mcp JSON-RPC inspection (PHI, secrets, route 403s, and [PROOF] 422s)
      if (method === 'POST' && /^\/mcp(?:\/|$)/i.test(pathname) && parsedBody && typeof parsedBody === 'object') {
        if (parsedBody.method === 'tools/call') {
          const toolName = String(parsedBody.params?.name || '');
          const args = parsedBody.params?.arguments || {};

          if (caller.role !== 'board' && toolName === 'paperclipApprovalDecision') {
            return sendJson(res, 403, {
              error: 'forbidden_mcp_approval_decision',
              message: 'Non-board callers cannot invoke paperclipApprovalDecision',
            });
          }

          // Inspect paperclipApiRequest / API-wrapping MCP tools
          if (toolName === 'paperclipApiRequest' && typeof args.path === 'string') {
            const subMethod = String(args.method || 'GET').toUpperCase();
            const subPath = new URL(args.path, 'http://127.0.0.1').pathname;
            const subBody = args.body && typeof args.body === 'object' ? args.body : null;
            if (caller.role !== 'board' && isRestrictedNonBoardRoute(subMethod, subPath)) {
              return sendJson(res, 403, {
                error: 'forbidden_non_board_route',
                message: `MCP ${toolName} cannot access ${subMethod} ${subPath}`,
              });
            }
            if (caller.role === 'paperclip-automation' && !isAutomationAllowedRoute(subMethod, subPath, subBody)) {
              return sendJson(res, 403, {
                error: 'forbidden_automation_scope',
                message: `MCP ${toolName} exceeds paperclip-automation allow-list`,
              });
            }
            const mcpMutationErr = await inspectIssueMutation(subMethod, subPath, subBody, caller, req.headers);
            if (mcpMutationErr) return sendJson(res, mcpMutationErr.status, mcpMutationErr.payload);
          }

          // Inspect paperclipCreateIssue / create_issue MCP tools
          if (/create_?issue/i.test(toolName) && args && typeof args === 'object') {
            const createPath = args.companyId
              ? `/api/companies/${encodeURIComponent(args.companyId)}/issues`
              : '/api/issues';
            const mcpCreateErr = await inspectIssueMutation('POST', createPath, args, caller, req.headers);
            if (mcpCreateErr) return sendJson(res, mcpCreateErr.status, mcpCreateErr.payload);
          }

          // Inspect paperclip_update_issue / updateIssue MCP tools
          if (/update_?issue/i.test(toolName) && (args.issueId || args.id)) {
            const targetId = args.issueId || args.id;
            const mcpMutationErr = await inspectIssueMutation(
              'PATCH',
              `/api/issues/${encodeURIComponent(targetId)}`,
              args,
              caller,
              req.headers,
            );
            if (mcpMutationErr) return sendJson(res, mcpMutationErr.status, mcpMutationErr.payload);
          }

          const secretRes = checkSecrets(parsedBody.params);
          if (secretRes.blocked) {
            return sendJson(res, 422, { error: 'secret_blocked', reasons: secretRes.reasons });
          }
          // Shared patient rule (ai-rules patient-filter): mask name+UMRN, refuse if masking can't clear it.
          const maskRes = redactObjectPatientData(parsedBody.params);
          if (maskRes.blocked) {
            return sendJson(res, 422, { error: 'phi_blocked', tier: 'paperclip_write', reasons: maskRes.reasons || [] });
          }
          if (maskRes.changed) {
            parsedBody.params = maskRes.value;
            forwardBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
            res.setHeader('x-paperclip-patient-masked', '1');
          }
          const phiRes = checkPaperclipPhi(parsedBody.params);
          if (phiRes.blocked) {
            return sendJson(res, 422, { error: 'phi_blocked', tier: 'paperclip', reasons: phiRes.reasons });
          }
        }
      }

      // 4. REST POST/PATCH/PUT PHI & Secret check (Option A dedicated `paperclip` tier)
      if (['POST', 'PATCH', 'PUT'].includes(method) && parsedBody !== null) {
        const secretRes = checkSecrets(parsedBody);
        if (secretRes.blocked) {
          return sendJson(res, 422, { error: 'secret_blocked', reasons: secretRes.reasons });
        }
        const maskRes = redactObjectPatientData(parsedBody);
        if (maskRes.blocked) {
          return sendJson(res, 422, { error: 'phi_blocked', tier: 'paperclip_write', reasons: maskRes.reasons || [] });
        }
        if (maskRes.changed) {
          parsedBody = maskRes.value;
          forwardBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
          res.setHeader('x-paperclip-patient-masked', '1');
        }
        const phiRes = checkPaperclipPhi(parsedBody);
        if (phiRes.blocked) {
          return sendJson(res, 422, { error: 'phi_blocked', tier: 'paperclip', reasons: phiRes.reasons });
        }
      }

      // 5. State-aware checks on Issue mutations
      const mutationErr = await inspectIssueMutation(method, pathname, parsedBody, caller, req.headers);
      if (mutationErr) {
        return sendJson(res, mutationErr.status, mutationErr.payload);
      }

      return forwardToUpstream(req, forwardBody, res, opts);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, {
          error: 'guard_proxy_error',
          message: err.message,
        });
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;

  server.on('upgrade', (req, socket, head) => {
    const upSocket = net.connect(opts.upstreamPort, opts.upstreamHost, () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upSocket.write(headerLines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) upSocket.write(head);
      socket.pipe(upSocket);
      upSocket.pipe(socket);
    });
    upSocket.on('error', () => socket.destroy());
    socket.on('error', () => upSocket.destroy());
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PAPERCLIP_GUARD_PORT || DEFAULT_PORT);
  const host = process.env.PAPERCLIP_GUARD_HOST || DEFAULT_HOST;
  try {
    requireStrongSecret('PAPERCLIP_AUTOMATION_KEY', process.env.PAPERCLIP_AUTOMATION_KEY);
  } catch (err) {
    console.error(`[paperclip-guard-proxy] FATAL: ${err.message}`);
    process.exit(78);
  }
  const server = createGuardProxyServer({ host, port });
  server.listen(port, host, () => {
    console.log(`[paperclip-guard-proxy] listening on http://${host}:${port}`);
  });
}
