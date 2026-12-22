#!/usr/bin/env node
// guard-review: commit status `guard-review` on a PR head sha.
//   success: no guard files changed and no RISK: high/top line (scope "guard", the default; no self-review needed),
//   or an independent `REVIEW: APPROVE <exact head sha>` exists.
//   With config scope "all", every PR needs that approval except authors listed in exemptAuthors (bots), unless guard files changed.
//   failure: guard files changed and no valid independent approval for the current head.
// Mirrors BigSimmo/ai-rules scripts/agent_approved_merge.py (parse_approval, approved_for_head).
// Every agent shares one GitHub login, so independence is honour-based: the PR body declares
// `AUTHOR-AGENT: <name>`, the approval comment declares `REVIEWER: <name>` on its own line, and they must differ.
// AUTHOR-AGENT, REVIEWER, RISK: high and SELF-REVIEW: PASS match case-insensitively and allow trailing text
// on the marker line. REVIEW: APPROVE stays exact (full sha, no trailing text); CHANGES still cancels approvals.
// Review cap (JOSA-1658): after two reviewer rounds, a non-safety REVIEW: CHANGES does not cancel an approval
// of the exact head. The author records one FOLLOW-UP. A reviewer SAFETY mark (phi, secret, key, estop,
// approval, identity, top) or RISK: top on that changes request still blocks. The author's own mark does not.
// A comment or review from a DIFFERENT GitHub login is accepted without the declarations.
// Hardened 20 Dec 2026 (Antigravity review of PR 269): the approval line must be exactly
// `REVIEW: APPROVE <full 40-char sha>` (no trailing text, no indentation); a later trusted
// `REVIEW: CHANGES` comment cancels earlier approvals; a PR with no author login and a truncated
// API listing both fail closed.
// Runs from the default branch only (see .github/workflows/guard-review.yml); PR code is never executed.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const CONTEXT = 'guard-review';
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const APPROVE_RE = /^REVIEW(?:ER)?: APPROVE ([0-9a-fA-F]{40})[ \t]*$/;
const SELF_REVIEW_RE = /^SELF-REVIEW: PASS ([0-9a-fA-F]{40})(?![0-9a-fA-F])/i;
// Owner override (Josh, 21 Dec 2026 20:39 AWST, card "Keep the review" as the default): when Josh says in chat that
// he overrides the agent review on a named PR, the author agent posts a column-0 `OWNER-OVERRIDE: <full head sha>`
// and `JOSH-WORDS: "<his words>" (<time> AWST)` in the same comment. It replaces only the agent review; the author's
// self-review is still required and a standing REVIEW: CHANGES still blocks. Never write one without Josh's words.
const OWNER_OVERRIDE_RE = /^OWNER-OVERRIDE: ([0-9a-fA-F]{40})$/;
const JOSH_WORDS_RE = /^JOSH-WORDS: "[^"]{3,}" \(.+AWST\)$/;
// `REVIEW: CHANGES` with no sha, or with any sha (a reviewer flagging the head or an older head) cancels approvals posted before it.
const CHANGES_RE = /^REVIEW(?:ER)?: (?:CHANGES|REQUEST[ _-]CHANGES|REJECT)\b/i;
export const PAGE_LIMIT = 30;
// Case-insensitive; trailing commentary on the marker line is ignored. The name is still a single token.
const AUTHOR_AGENT_RE = /^AUTHOR-AGENT:[ \t]*([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/im;
const REVIEWER_RE = /^REVIEWER:[ \t]*([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/im;

export function loadConfig(path = join(dirname(fileURLToPath(import.meta.url)), 'guard-review.config.json')) {
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

// A structurally wrong config must fail closed, never read as "no guard files" (an empty object would otherwise
// match nothing and pass every PR). The guard list needs at least one path and one word; every list is strings.
export function validateConfig(config) {
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('guard-review config is not an object');
  for (const key of ['paths', 'words']) {
    if (!strings(config[key]) || config[key].length === 0) throw new Error(`guard-review config "${key}" must be a non-empty list of strings`);
  }
  for (const key of ['prefixes', 'basenames', 'exemptAuthors', 'topPaths', 'topPrefixes']) {
    if (config[key] !== undefined && !strings(config[key])) throw new Error(`guard-review config "${key}" must be a list of strings`);
  }
  if (config.phiBasenameWord !== undefined && typeof config.phiBasenameWord !== 'boolean') throw new Error('guard-review config "phiBasenameWord" must be true or false');
  if (config.scope !== undefined && config.scope !== 'guard' && config.scope !== 'all') throw new Error(`guard-review config scope "${config.scope}" is not "guard" or "all"`);
  return config;
}

// Whole-segment matching (Josh, 21 Dec 2026, friction item 22): a path is split into tokens on `/`, `.`, `_` and `-`,
// and an entry matches only when its own hyphen-separated tokens appear as a contiguous run of whole tokens
// ("guard-proxy" matches paperclip-guard-proxy.mjs; "key" no longer matches monkey.mjs or keyboard.md).
export const pathTokens = (low) => low.replace(/_/g, '-').split(/[/.-]+/).filter(Boolean);
export function hasPhrase(tokens, phrase) {
  const want = pathTokens(phrase.toLowerCase());
  if (!want.length) return false;
  for (let i = 0; i + want.length <= tokens.length; i++) if (want.every((w, j) => tokens[i + j] === w)) return true;
  return false;
}

export function guardPaths(files, config) {
  const words = (config.words || []).map((w) => w.toLowerCase());
  const prefixes = (config.prefixes || []).map((p) => p.toLowerCase());
  const paths = new Set((config.paths || []).map((p) => p.toLowerCase()));
  const basenames = new Set((config.basenames || []).map((p) => p.toLowerCase()));
  const hit = new Set();
  for (const f of files) {
    const low = f.toLowerCase();
    const base = low.split('/').pop();
    if (
      paths.has(low) ||
      basenames.has(base) ||
      prefixes.some((p) => low.startsWith(p)) ||
      words.some((w) => hasPhrase(pathTokens(low), w)) ||
      (config.phiBasenameWord && /(^|[^a-z])phi([^a-z]|$)/.test(base))
    ) hit.add(f);
  }
  return [...hit].sort();
}

// Lines are matched from column 0 (trailing spaces allowed): an indented or quoted line is not a verdict.
const lines = (body) => String(body || '').replace(/\r/g, '').split('\n').map((l) => l.replace(/[ \t]+$/, ''));

export function parseApproval(body) {
  for (const line of lines(body)) {
    const m = APPROVE_RE.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

export const requestsChanges = (body) => lines(body).some((l) => CHANGES_RE.test(l));

// `head` may be one sha or a list: the current head plus earlier heads whose PR diff is byte-for-byte the same
// (see sameDiffHeads), so a merge from the base that leaves the PR's own change untouched keeps its verdicts.
export function shaMatches(approved, head) {
  if (Array.isArray(head)) return head.some((h) => shaMatches(approved, h));
  return Boolean(approved) && approved.length === 40 && Boolean(head) && head.toLowerCase() === approved.toLowerCase();
}

// Carry-over (Josh, 21 Dec 2026 21:00 AWST: "fix the issue that means push needs a fresh approval... this is causing
// repeated cycles"). A verdict for an earlier head S still counts at the current head H when the PR's diff against
// the current base is identical at both: same files, same status, same resulting blob and the same patch text. An
// identical patch plus an identical result means an identical starting text, so the reviewed change is exactly what
// would merge. Any difference, a missing patch (binary or huge file), or 300+ files fails closed to exact-head only.
export const diffSignature = (files) => {
  if (!Array.isArray(files) || files.length >= 300) return null;
  const rows = [];
  for (const f of files) {
    if (typeof f.patch !== 'string' && f.status !== 'removed' && f.status !== 'renamed') return null;
    rows.push([f.filename, f.previous_filename || '', f.status, f.sha || '', f.patch || ''].join('\u0000'));
  }
  return rows.sort().join('\u0001');
};

// Every 40-char sha named by a verdict line (approval, self-review or owner override) in a trusted comment,
// plus the commit of each trusted formal APPROVED review.
export function citedShas(comments, reviews = []) {
  const out = new Set();
  for (const r of reviews) {
    if (r.state === 'APPROVED' && TRUSTED_ASSOCIATIONS.has(r.author_association) && /^[0-9a-f]{40}$/i.test(r.commit_id || '')) out.add(r.commit_id.toLowerCase());
  }
  for (const c of comments) {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) continue;
    for (const l of lines(c.body)) {
      const m = APPROVE_RE.exec(l) || SELF_REVIEW_RE.exec(l) || OWNER_OVERRIDE_RE.exec(l);
      if (m) out.add(m[1].toLowerCase());
    }
  }
  return [...out];
}

export function declared(text, re) {
  const m = re.exec(String(text || '').replace(/\r/g, ''));
  return m ? m[1].toLowerCase() : null;
}

export const authorAgentOf = (body) => declared(body, AUTHOR_AGENT_RE);

// Low-risk path (risk-based review, 21 Dec 2026): the declared author agent's own column-0
// `SELF-REVIEW: PASS <full head sha>` plus `REVIEWER: <that agent>`, from the PR author's trusted login.
// Every agent shares one login, so the PR body must declare AUTHOR-AGENT and the names must match.
export function selfReviewed(comments, head, author, authorAgent) {
  if (!head || !author || !authorAgent) return false;
  return comments.some((c) => {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) return false;
    if ((c.user?.login || '').toLowerCase() !== author.toLowerCase()) return false;
    if (declared(c.body, REVIEWER_RE) !== authorAgent) return false;
    return lines(c.body).some((l) => {
      const m = SELF_REVIEW_RE.exec(l);
      return Boolean(m) && shaMatches(m[1].toLowerCase(), head);
    });
  });
}

export function ownerOverride(comments, head, author) {
  if (!head || !author) return false;
  return comments.some((c) => {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) return false;
    if ((c.user?.login || '').toLowerCase() !== author.toLowerCase()) return false;
    const ls = lines(c.body);
    if (!ls.some((l) => JOSH_WORDS_RE.test(l))) return false;
    return ls.some((l) => {
      const m = OWNER_OVERRIDE_RE.exec(l);
      return Boolean(m) && shaMatches(m[1].toLowerCase(), head);
    });
  });
}

// Two levels (Josh, 21 Dec 2026 18:02 AWST card "Two levels"): top-level files (config topWords/topSegments, or a
// PR marked `RISK: top`) always need an agent approval; other guard files may pass on a clean automatic Codex
// review of the exact head plus the author's self-review.
export function topPaths(files, config) {
  const words = (config.topWords || []).map((w) => w.toLowerCase());
  const segs = new Set((config.topSegments || []).map((w) => w.toLowerCase()));
  const explicit = new Set((config.topPaths || []).map((p) => p.toLowerCase()));
  const prefixes = (config.topPrefixes || []).map((p) => p.toLowerCase());
  return files.filter((f) => {
    const low = f.toLowerCase();
    const tokens = pathTokens(low); // owner_approval.py and owner-approval.mjs are the same thing
    // Guard code is where ESTOP, the patient filter and hard lines are enforced, often under generic names;
    // any guard/protect code file is top level, docs about guards are not.
    const codeGuard = !/\.(md|txt|rst)$/.test(low) && (config.topCodeWords || []).some((w) => hasPhrase(tokens, w));
    return codeGuard || explicit.has(low) || prefixes.some((p) => low.startsWith(p))
      || words.some((w) => hasPhrase(tokens, w)) || tokens.some((p) => segs.has(p))
      || (config.phiBasenameWord && /(^|[^a-z])phi([^a-z]|$)/.test(low.split('/').pop()));
  }).sort();
}
const RISK_TOP_RE = /^RISK:[ \t]*top$/i;
export function declaredTopRisk(body, comments = []) {
  if (lines(body).some((l) => RISK_TOP_RE.test(l))) return true;
  return comments.some((c) => TRUSTED_ASSOCIATIONS.has(c.author_association) && lines(c.body).some((l) => RISK_TOP_RE.test(l)));
}
// Only the real GitHub App account counts: `[bot]` logins cannot be taken by people or other apps.
export const CODEX_BOT = 'chatgpt-codex-connector[bot]';
// Any state marker counts, well-formed or not, so a malformed newest state fails closed instead of being skipped.
const CODEX_STATE_PREFIX_G = /<!--\s*codex-review-state:v1/g;
export function codexClean(comments, head) {
  if (!head) return false;
  let latest = null;
  for (const c of comments) {
    if (c.user?.login !== CODEX_BOT || c.user?.type !== 'Bot') continue;
    // The bot appends its state marker last; take the last match so text the bot quotes can't stand in for it.
    // The newest marker prefix is chosen before its end is checked, so a truncated newest state fails closed.
    const body = String(c.body || '');
    const starts = [...body.matchAll(CODEX_STATE_PREFIX_G)];
    if (!starts.length) continue;
    const last = starts[starts.length - 1];
    const from = last.index + last[0].length;
    const end = body.indexOf('-->', from);
    const when = effectiveAt(c);
    if (!latest || when >= latest.when) latest = { when, raw: end < 0 ? null : body.slice(from, end) };
  }
  if (!latest || latest.raw === null) return false;
  // The newest genuine state is chosen first; if it cannot be read, fail closed (an older clean state never counts).
  try { latest.st = JSON.parse(String(latest.raw).trim()); } catch { return false; }
  if (!latest.st || typeof latest.st !== 'object' || Array.isArray(latest.st)) return false;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const str = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
  const code = obj(latest.st.code_review);
  const sec = obj(latest.st.security_review);
  if (str(code.commit_sha) !== head.toLowerCase() || code.status !== 'completed') return false;
  if (code.has_unresolved_findings !== false) return false;
  // A security review on this head must have finished clean; one still running or failed holds the PR.
  if (str(sec.commit_sha) === head.toLowerCase() && (sec.status !== 'completed' || sec.has_unresolved_findings !== false)) return false;
  return true;
}

// Risk-based review (21 Dec 2026): a column-0 `RISK: high` line in the PR body or any trusted comment
// (author or reviewer) makes the PR need an independent approval even when no guard path matched.
// Path lists miss behaviour risk (deleting branches, live reassignment); nothing lowers a PR's risk.
const RISK_HIGH_RE = /^RISK:[ \t]*high\b/i;
export function declaredHighRisk(body, comments = []) {
  if (lines(body).some((l) => RISK_HIGH_RE.test(l))) return true;
  return comments.some((c) => TRUSTED_ASSOCIATIONS.has(c.author_association) && lines(c.body).some((l) => RISK_HIGH_RE.test(l)));
}

// A comment's verdict takes effect when it was last written: an edit moves it in the timeline.
const effectiveAt = (c) => c.updated_at || c.created_at || '';
const byEffectiveTime = (comments) => [...comments].sort((a, b) => (effectiveAt(a) < effectiveAt(b) ? -1 : effectiveAt(a) > effectiveAt(b) ? 1 : 0));

// `cutoff` (from changesCutoff) also drops approvals posted at or before the latest changes request.
// `holdChanges` false: a changes request does not cancel an approval. The review cap uses that from round 3
// for non-safety findings. Callers that still want a changes request to hold leave it true.
export function commentApproval(comments, head, author, authorAgent, cutoff = '', holdChanges = true) {
  let approvedBy = null;
  for (const c of byEffectiveTime(comments)) {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) continue;
    const user = c.user || {};
    if (user.type === 'Bot' && user.login === 'github-actions[bot]') continue;
    if (requestsChanges(c.body)) {
      if (holdChanges) approvedBy = null;
      continue;
    }
    if (cutoff && !(effectiveAt(c) > cutoff)) continue;
    if (!shaMatches(parseApproval(c.body), head)) continue;
    const login = (user.login || '').toLowerCase();
    if (!author || !login || login === author.toLowerCase()) {
      const reviewer = declared(c.body, REVIEWER_RE);
      if (!authorAgent || !reviewer || reviewer === authorAgent) continue;
      approvedBy = reviewer;
      continue;
    }
    approvedBy = user.login;
  }
  return approvedBy;
}

// Latest trusted changes request from either source (a `REVIEW: CHANGES` comment or a formal CHANGES_REQUESTED
// review), as an ISO timestamp; '' when none. Approvals from either source count only if posted after it.
export function changesCutoff(comments, reviews) {
  let cutoff = '';
  for (const c of comments) {
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association) || !requestsChanges(c.body)) continue;
    if (effectiveAt(c) > cutoff) cutoff = effectiveAt(c);
  }
  for (const r of reviews) {
    if (!TRUSTED_ASSOCIATIONS.has(r.author_association) || r.state !== 'CHANGES_REQUESTED') continue;
    if ((r.submitted_at || '') > cutoff) cutoff = r.submitted_at;
  }
  return cutoff;
}

// Formal GitHub review: the latest decisive review per login must be APPROVED on exactly the head sha.
// `holdChanges` false skips CHANGES_REQUESTED so a non-safety finding past the review cap cannot hide an approval.
export function reviewApproval(reviews, head, author, cutoff = '', holdChanges = true) {
  if (!author) return null;
  const latest = new Map();
  for (const r of reviews) {
    if (!holdChanges && r.state === 'CHANGES_REQUESTED') continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) continue;
    latest.set((r.user?.login || '').toLowerCase(), r);
  }
  for (const [login, r] of latest) {
    if (r.state !== 'APPROVED' || !login || login === (author || '').toLowerCase()) continue;
    if (!TRUSTED_ASSOCIATIONS.has(r.author_association)) continue;
    if (!shaMatches((r.commit_id || '').toLowerCase(), head)) continue;
    if (cutoff && !((r.submitted_at || '') > cutoff)) continue;
    return r.user.login;
  }
  return null;
}

// Review cap (Josh, 21 Dec 2026 18:52 AWST; AGENT-CONTRACT.md, JOSA-1658). A round is one independent reviewer
// verdict (a column-0 REVIEW line, a formal APPROVED / CHANGES_REQUESTED review from another login) or one
// automatic Codex review on a distinct commit. The author agent's own comments are not rounds. Through round 2
// a trusted REVIEW: CHANGES still cancels earlier approvals. From round 3 on, a non-safety finding does not:
// the PR still needs an approval of the exact head, and the author must record one linked follow-up. A safety
// hole marked by the reviewer (not the author) keeps the PR blocked. This does not post a task anywhere; the
// record is a column-0 line on the PR. The ai-rules merge bot only flags this cap; it does not enforce it.
export const REVIEW_CAP_ROUNDS = 2;
const VERDICT_LINE_RE = /^REVIEW(?:ER)?: (?:APPROVE|CHANGES|REQUEST[ _-]CHANGES|REJECT)\b/i;
const SAFETY_RE = /^SAFETY:[ \t]*\S.*$/i;
const FOLLOW_UP_RE = /^FOLLOW-UP:[ \t]*([A-Za-z][A-Za-z0-9]{1,9}-\d+|https?:\/\/\S+)/i;
const CAP_NOTE_MARKERS = ['<!-- agent-approved-merge:review-cap -->', '<!-- guard-review:review-cap -->'];

// Same-login independence matches commentApproval: another GitHub login is a reviewer; the shared login is one
// only when the comment names a REVIEWER other than the author agent.
function independentReviewer(body, user, author, authorAgent) {
  const login = (user?.login || '').toLowerCase();
  if (author && login && login !== author.toLowerCase()) return true;
  const reviewer = declared(body, REVIEWER_RE);
  return Boolean(authorAgent && reviewer && reviewer !== authorAgent);
}

// A reviewer safety hole is a column-0 SAFETY line in an allowed class, or RISK: top, on that reviewer's own
// changes request. The author's copy of the same words does not count. A later approval does not clear it;
// the reviewer removes the mark once the hole is fixed (comment edit or delete re-runs this check).
function safetyMark(body) {
  return lines(body).some((l) => SAFETY_RE.test(l) || RISK_TOP_RE.test(l));
}
function reviewerSafetyHole(body) {
  return requestsChanges(body) && safetyMark(body);
}

function reviewerVerdicts(comments, reviews, author, authorAgent) {
  const events = [];
  for (const c of comments) {
    const body = String(c.body || '');
    if (CAP_NOTE_MARKERS.some((m) => body.includes(m))) continue;
    if (!TRUSTED_ASSOCIATIONS.has(c.author_association)) continue;
    if (c.user?.type === 'Bot' && (c.user?.login === 'github-actions[bot]' || c.user?.login === CODEX_BOT)) continue;
    if (!lines(body).some((l) => VERDICT_LINE_RE.test(l))) continue;
    if (!independentReviewer(body, c.user, author, authorAgent)) continue;
    events.push({ at: effectiveAt(c), changes: requestsChanges(body), safety: reviewerSafetyHole(body) });
  }
  const codexCommits = new Set();
  for (const r of reviews || []) {
    if ((r.user?.login || '').toLowerCase() !== CODEX_BOT.toLowerCase() || !/^[0-9a-f]{40}$/i.test(r.commit_id || '')) continue;
    const id = String(r.commit_id).toLowerCase();
    if (codexCommits.has(id)) continue;
    codexCommits.add(id);
    events.push({ at: r.submitted_at || '', changes: false, safety: false });
  }
  for (const c of comments || []) {
    if (c.user?.login !== CODEX_BOT || c.user?.type !== 'Bot') continue;
    const body = String(c.body || '');
    const starts = [...body.matchAll(CODEX_STATE_PREFIX_G)];
    if (!starts.length) continue;
    const last = starts[starts.length - 1];
    const from = last.index + last[0].length;
    const end = body.indexOf('-->', from);
    if (end < 0) continue;
    try {
      const st = JSON.parse(body.slice(from, end).trim());
      const code = st && typeof st === 'object' ? st.code_review : null;
      const sha = code && typeof code.commit_sha === 'string' ? code.commit_sha.toLowerCase() : '';
      if (!/^[0-9a-f]{40}$/.test(sha) || code.status !== 'completed') continue;
      if (codexCommits.has(sha)) continue;
      codexCommits.add(sha);
      events.push({ at: effectiveAt(c), changes: false, safety: false });
    } catch { /* a broken marker is not a round */ }
  }
  for (const r of reviews || []) {
    const login = (r.user?.login || '').toLowerCase();
    if (login === CODEX_BOT.toLowerCase()) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    if (!TRUSTED_ASSOCIATIONS.has(r.author_association)) continue;
    if (!author || !login) continue;
    if (login === author.toLowerCase() && !independentReviewer(r.body || '', r.user, author, authorAgent)) continue;
    const changes = r.state === 'CHANGES_REQUESTED';
    events.push({ at: r.submitted_at || '', changes, safety: changes && safetyMark(r.body || '') });
  }
  return events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

// The author records the deferred finding: a column-0 `FOLLOW-UP: JOSA-1234` or `FOLLOW-UP: https://...` in the
// PR body or in a comment that is not signed by a different reviewer. One line covers every deferred finding.
export function followUpFiled(pr, comments, author, authorAgent) {
  const filed = (body, user) => {
    if (!lines(body).some((l) => FOLLOW_UP_RE.test(l))) return false;
    const reviewer = declared(body, REVIEWER_RE);
    if (reviewer && authorAgent && reviewer !== authorAgent) return false;
    if (reviewer && authorAgent && reviewer === authorAgent) return true;
    const login = (user?.login || '').toLowerCase();
    if (author && login && login !== author.toLowerCase()) return false;
    return true;
  };
  if (filed(pr?.body, pr?.user)) return true;
  return (comments || []).some((c) => TRUSTED_ASSOCIATIONS.has(c.author_association) && filed(c.body, c.user));
}

// Every trusted changes request except the author agent's own. Wider than the round list, so that safety marks
// and the follow-up record cover whatever changesCutoff would otherwise hold.
function openChanges(comments, reviews, author, authorAgent) {
  const own = (body, user) => Boolean(authorAgent) && declared(body, REVIEWER_RE) === authorAgent
    && !independentReviewer(body, user, author, authorAgent);
  const trusted = (x) => TRUSTED_ASSOCIATIONS.has(x.author_association) && !own(x.body, x.user);
  return [
    ...(comments || []).filter((c) => trusted(c) && requestsChanges(c.body))
      .map((c) => ({ at: effectiveAt(c), safety: safetyMark(c.body) })),
    ...(reviews || []).filter((r) => trusted(r) && r.state === 'CHANGES_REQUESTED')
      .map((r) => ({ at: r.submitted_at || '', safety: safetyMark(r.body) })),
  ];
}

// Pure. `capped` is rounds > 2. `safety` is a reviewer-marked hole and blocks even after an exact-head approval.
// `needsFollowUp` is a non-safety changes request that no later exact-head approval has cleared.
export function reviewCapState({ pr, comments, reviews, head, author, authorAgent }) {
  const events = reviewerVerdicts(comments, reviews, author, authorAgent);
  const capped = events.length > REVIEW_CAP_ROUNDS;
  if (!capped) return { rounds: events.length, capped: false, safety: false, needsFollowUp: false, followUp: false };
  const changes = openChanges(comments, reviews, author, authorAgent);
  const safety = events.some((e) => e.safety) || changes.some((e) => e.safety);
  let needsFollowUp = false;
  for (const e of changes) {
    if (e.safety) continue;
    if (!e.at) { needsFollowUp = true; continue; }
    // Later non-safety findings must not hide an approval that already followed this one.
    const cleared = commentApproval(comments, head, author, authorAgent, e.at, false) || reviewApproval(reviews, head, author, e.at, false);
    if (!cleared) needsFollowUp = true;
  }
  return { rounds: events.length, capped, safety, needsFollowUp, followUp: followUpFiled(pr, comments, author, authorAgent) };
}

const clip = (s) => (s.length > 140 ? s.slice(0, 137) + '...' : s);

// Pure: returns { state, description }.
export function evaluate({ pr, files, comments, reviews, config, sameDiff = [] }) {
  const headSha = pr.head?.sha || '';
  if (!headSha) return { state: 'failure', description: 'no head sha' };
  const head = [headSha, ...sameDiff.filter((s) => /^[0-9a-f]{40}$/i.test(s))];
  if (!files.length || files.length >= 3000) return { state: 'failure', description: 'file list empty or truncated; cannot classify' };
  const guards = guardPaths(files, config);
  // scope "all": every PR needs an independent approval on its exact head (josh's standing merge rule,
  // 19 Dec 2026: merge once checks pass and an independent reviewer approves). Default scope is guard files only.
  // Unknown scope fails closed: anything but an explicit "guard" (or no scope at all) means every PR.
  if (config.scope !== undefined && config.scope !== 'guard' && config.scope !== 'all') {
    return { state: 'failure', description: clip(`guard-review config scope "${config.scope}" is not "guard" or "all"`) };
  }
  const all = config.scope === 'all';
  const authorLogin = pr.user?.login || '';
  // Exempt only a real GitHub bot account (type Bot) whose login is listed; a user named like a bot is not exempt.
  const exempt = pr.user?.type === 'Bot'
    && (config.exemptAuthors || []).map((a) => a.toLowerCase()).includes(authorLogin.toLowerCase());
  // The top level is worked out first: a top path or `RISK: top` is always high risk, even outside the guard list.
  const top = topPaths(files, config);
  const topLevel = top.length > 0 || declaredTopRisk(pr.body, comments);
  const flagged = !guards.length && (topLevel || declaredHighRisk(pr.body, comments));
  const lowRisk = !guards.length && !flagged;
  const author = pr.user?.login || '';
  const authorAgent = authorAgentOf(pr.body);
  const cap = reviewCapState({ pr, comments, reviews, head, author, authorAgent });
  // From round 3, non-safety findings no longer cancel an approval of this head. A reviewer safety hole still
  // blocks, including an approval posted after it. Owner override keeps using the real changes cutoff below.
  const rawCutoff = changesCutoff(comments, reviews);
  const waive = cap.capped && !cap.safety;
  const cutoff = waive ? '' : rawCutoff;
  const reviewer = commentApproval(comments, head, author, authorAgent, cutoff, !waive)
    || reviewApproval(reviews, head, author, cutoff, !waive);
  const finish = (result) => {
    if (result.state === 'success' && cap.needsFollowUp && !cap.followUp) {
      return { state: 'failure', description: 'review cap: non-safety findings need one author FOLLOW-UP: <task id or url>' };
    }
    if (result.state === 'success' && cap.needsFollowUp && cap.followUp) {
      return { state: 'success', description: clip(`${result.description}; follow-up filed`) };
    }
    return result;
  };
  if (cap.safety) return { state: 'failure', description: 'review cap: a reviewer-marked safety hole still blocks this PR' };
  // After round 2, new code needs an exact-head approval even on low-risk paths.
  if (lowRisk && cap.capped) {
    const exactReviewer = commentApproval(comments, head, author, authorAgent, cutoff, !waive)
      || reviewApproval(reviews, head, author, cutoff, !waive);
    if (!exactReviewer) {
      return { state: 'failure', description: clip(`review cap: new code after round ${REVIEW_CAP_ROUNDS} needs REVIEW: APPROVE of exact head ${headSha.slice(0, 12)}`) };
    }
  }
  // A trusted REVIEW: CHANGES holds even a low-risk PR (an exempt bot's included) until a later independent approval.
  if (lowRisk && cutoff && !reviewer) {
    return { state: 'failure', description: 'REVIEW: CHANGES holds this PR; needs a later independent REVIEW: APPROVE <head sha>' };
  }
  if (lowRisk && exempt) {
    return finish({ state: 'success', description: `author ${authorLogin} exempt; no guard files changed` });
  }
  if (lowRisk && !all) {
    // Friction item 23 (Josh, 21 Dec 2026): a low-risk PR (no high-risk path, no RISK: high/top line) needs no
    // SELF-REVIEW comment; green checks and resolved threads are enough. A REVIEW: CHANGES hold is handled above.
    return finish({ state: 'success', description: reviewer ? clip(`low risk; independent approval for ${headSha.slice(0, 12)} by ${reviewer}`) : 'low risk; no high-risk path or RISK line' });
  }
  if (reviewer) return finish({ state: 'success', description: clip(`independent approval for ${headSha.slice(0, 12)} by ${reviewer}`) });
  const override = ownerOverride(comments, head, author) && selfReviewed(comments, head, author, authorAgent);
  // A standing REVIEW: CHANGES still blocks an owner override (Josh, 21 Dec 2026 20:39 AWST), including after the cap.
  if (override && !rawCutoff) return finish({ state: 'success', description: clip(`OWNER-OVERRIDE (Josh's words) + SELF-REVIEW by ${authorAgent} for ${headSha.slice(0, 12)}`) });
  // A Codex state never carries over (its security review is per head): only the exact head's clean state counts.
  if (!topLevel && !all && !rawCutoff && codexClean(comments, headSha) && selfReviewed(comments, head, author, authorAgent)) {
    return finish({ state: 'success', description: clip(`clean automatic Codex review of ${headSha.slice(0, 12)} + SELF-REVIEW by ${authorAgent}`) });
  }
  const why = authorAgent
    ? `needs REVIEW: APPROVE <full 40-char head sha> + REVIEWER: <name != ${authorAgent}>`
    : 'PR body needs AUTHOR-AGENT: <name>, then an independent REVIEW: APPROVE <head sha>';
  const what = guards.length ? `${guards.length} guard file(s) changed (${guards[0]})` : flagged ? (topLevel ? 'top level' : 'RISK: high declared') : 'every PR needs review';
  if (cutoff) return { state: 'failure', description: clip(`${what}; REVIEW: CHANGES holds it; ${why}`) };
  if (!topLevel && !all) return { state: 'failure', description: clip(`${what}; needs any other agent's REVIEW: APPROVE, or a clean Codex review (@codex review) + SELF-REVIEW`) };
  return { state: 'failure', description: clip(`${top.length ? `top level (${top[0]})` : what}; ${why}`) };
}

// ---- GitHub I/O ----
async function call(method, path, token, body) {
  const res = await fetch('https://api.github.com' + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'guard-review',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

// Fails closed rather than return a silently truncated list (e.g. a later REVIEW: CHANGES on page 31).
export async function paged(path, token, get = call, limit = PAGE_LIMIT) {
  const out = [];
  for (let page = 1; page <= limit; page++) {
    const items = await get('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token);
    out.push(...items);
    if (items.length < 100) return out;
  }
  throw new Error(`${path}: more than ${limit * 100} items; refusing a truncated list`);
}

// Evaluates one PR and posts the status. Event runs post `pending` first (as soon as the head sha is known) so a
// stale success cannot survive a failed re-evaluation; on any later API error it tries to post `failure` and rethrows.
// Scheduled scans (onlyIfChanged) skip `pending` and post only when the result differs from the current status:
// GitHub caps statuses at 1,000 per sha and context, which two posts every 15 minutes would exhaust in ~5 days.
// `config` may be a loader function: it runs inside the per-head error handling, so an unreadable or malformed
// config replaces any earlier success with `failure` instead of leaving a stale green status.
// Earlier heads named by trusted verdicts whose diff against the current base equals the current head's.
// Any API error or unreadable compare leaves that sha out (exact-head only). At most 10 cited shas are checked.
export async function sameDiffHeads({ repo, token, api, pr, comments, reviews = [] }) {
  const head = (pr.head?.sha || '').toLowerCase();
  const base = pr.base?.sha;
  if (!head || !base) return [];
  const cited = citedShas(comments, reviews).filter((s) => s !== head).slice(-10);
  if (!cited.length) return [];
  const sig = async (sha) => {
    try {
      const cmp = await api.call('GET', `/repos/${repo}/compare/${base}...${sha}`, token);
      return diffSignature(cmp.files);
    } catch { return null; }
  };
  const want = await sig(head);
  if (!want) return [];
  const out = [];
  for (const s of cited) if ((await sig(s)) === want) out.push(s);
  return out;
}

export async function processPr({ repo, number, token, config, api, onlyIfChanged = false }) {
  const post = (sha, state, description) =>
    api.call('POST', `/repos/${repo}/statuses/${sha}`, token, { state, context: CONTEXT, description });
  const pr = await api.call('GET', `/repos/${repo}/pulls/${number}`, token);
  const head = pr.head?.sha;
  if (!head) throw new Error(`PR #${number} has no head sha`);
  try {
    let current = null;
    if (onlyIfChanged) {
      const combined = await api.call('GET', `/repos/${repo}/commits/${head}/status`, token);
      current = (combined.statuses || []).find((st) => st.context === CONTEXT) || null;
    } else {
      await post(head, 'pending', 'evaluating');
    }
    const files = [];
    for (const f of await api.paged(`/repos/${repo}/pulls/${number}/files`, token)) {
      files.push(f.filename);
      if (f.previous_filename) files.push(f.previous_filename);
    }
    const comments = await api.paged(`/repos/${repo}/issues/${number}/comments`, token);
    const reviews = await api.paged(`/repos/${repo}/pulls/${number}/reviews`, token);
    const cfg = typeof config === 'function' ? config() : config;
    const sameDiff = await sameDiffHeads({ repo, token, api, pr, comments, reviews });
    const result = evaluate({ pr, files, comments, reviews, config: cfg, sameDiff });
    console.log(`PR #${number} head ${head}: ${result.state} (${result.description})`);
    if (current && current.state === result.state && current.description === result.description) return result;
    await post(head, result.state, result.description);
    return result;
  } catch (e) {
    try { await post(head, 'failure', 'guard-review evaluation error; re-run or re-comment'); } catch { /* already failing */ }
    throw e;
  }
}

export async function main(env = process.env, argv = process.argv.slice(2), api = { call, paged }, load = loadConfig) {
  const token = env.GITHUB_TOKEN, repo = env.GITHUB_REPOSITORY, number = Number(env.PR_NUMBER);
  const scan = argv.includes('--scan');
  if (!token || !repo || !(number || scan)) { console.error('missing GITHUB_TOKEN, GITHUB_REPOSITORY or PR_NUMBER/--scan; refusing'); return 1; }
  const config = () => load();
  if (!scan) {
    await processPr({ repo, number, token, config, api });
    return 0;
  }
  // Scheduled scan: re-evaluate every open PR; one failing PR does not stop the others, but the run fails.
  const open = await api.paged(`/repos/${repo}/pulls?state=open`, token);
  let failed = 0;
  for (const p of open) {
    try { await processPr({ repo, number: p.number, token, config, api, onlyIfChanged: true }); }
    catch (e) { failed++; console.error(`PR #${p.number}: fail closed: ${e.message}`); }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c), (e) => { console.error(`fail closed: ${e.message}`); process.exit(1); });
}
