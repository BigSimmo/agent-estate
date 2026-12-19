// Josh's relayed approval for a Hermes Cloud run, from his Claude chat only (Josh, 13 Dec 2026:
// "remove for all agents this cloud message issue", "you just send directly"; five-day review "yes to all":
// one approval route, his Claude chat, never any agent).
//
// Josh says yes in his Claude chat. That chat writes a comment on the Paperclip issue, signed in as Josh's own
// Paperclip user (authorUserId set, authorAgentId null). Agent keys cannot write such a comment. When the cloud run
// for that issue stops at an approval prompt that the comment covers, the adapter answers it ONCE. Anything else stays
// unanswered and the issue says exactly what is waiting. Same block as hermes-pc-control/owner_approval.py (ai-rules):
//
//   [JOSH-APPROVAL v1]
//   plan: JOSA-123                 <- the issue identifier
//   allow: crosswalk/post, outlook-local/outlook_send_draft   <- server/tool pairs the run may use once each
//   scope: <one line>
//   words: "<Josh's exact words>"
//   said_in: <app, project, thread>
//   said_at: 2026-12-13T10:23:21+08:00
//
// Never answers "always" or "session", never an ESTOP release, never a terminal (dangerous-command) prompt: only
// MCP tool prompts whose server and tool are both named in allow. The vital set is still enforced by Hermes Cloud's
// own deny list and the PC hardstops; this only carries Josh's yes to the prompt.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const MARKER = "[JOSH-APPROVAL v1]";
export const JOSH_USER_ID = "Bz13YzVIwy32v5jwK1R7dI8jqDj3b06q";
export const TTL_MS = 2 * 60 * 60 * 1000;
const SKEW_MS = 5 * 60 * 1000;
const FIELD_RE = /^(plan|allow|scope|words|said_in|said_at)\s*:\s*(.*)$/i;
const ESTOP_RE = /\b(release|clear|lift)\b.{0,20}\bestop\b|\bestop\b.{0,20}\b(release|clear|lift)\b/i;
const PAIR_RE = /^[a-z0-9_.-]{1,64}\/[a-z0-9_.-]{1,96}$/i;

export function defaultLedgerPath(env = process.env) {
  const base = env.LOCALAPPDATA || env.HOME || ".";
  return path.join(base, "paperclip", "owner-approvals-used.jsonl");
}

export function parseBlock(body) {
  const text = String(body || "");
  if (text.split(MARKER).length !== 2) return { error: "comment must hold exactly one approval block" };
  const fields = {};
  for (const raw of text.split(MARKER)[1].split(/\r?\n/)) {
    const m = FIELD_RE.exec(raw.trim());
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key in fields) return { error: `field repeated: ${key}` };
    let val = m[2].trim();
    if (key === "words") val = val.replace(/^["'“]/, "").replace(/["'”]$/, "");
    fields[key] = val;
  }
  const missing = ["plan", "allow", "scope", "words", "said_in", "said_at"].filter(k => !fields[k]);
  if (missing.length) return { error: `missing fields: ${missing.join(", ")}` };
  const allow = fields.allow.split(",").map(s => s.trim()).filter(Boolean);
  if (!allow.length || !allow.every(p => PAIR_RE.test(p))) return { error: "allow must list server/tool pairs" };
  return { fields: { ...fields, allow } };
}

function parseTime(value) {
  const v = String(value || "").trim();
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(v)) return NaN;
  return Date.parse(v);
}

export function loadUsed(ledgerPath) {
  const used = new Set();
  if (ledgerPath && existsSync(ledgerPath)) {
    for (const line of readFileSync(ledgerPath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { used.add(`${JSON.parse(line).comment_id}|${JSON.parse(line).pair}`); } catch { /* skip bad line */ }
    }
  }
  return used;
}

export function recordUsed(ledgerPath, entry) {
  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
}

// Check one comment. Returns { ok: true, approval } or { ok: false, reason }.
export function checkComment(comment, { issueId, issueIdentifier, now = Date.now() }) {
  if (!comment || typeof comment !== "object") return { ok: false, reason: "no comment" };
  if (!String(comment.body || "").includes(MARKER)) return { ok: false, reason: "no approval block" };
  if (comment.authorAgentId) return { ok: false, reason: "written by an agent key" };
  if (comment.authorUserId !== JOSH_USER_ID) return { ok: false, reason: "not written by Josh's Paperclip account" };
  if (issueId && comment.issueId && comment.issueId !== issueId) return { ok: false, reason: "comment is on another issue" };
  const parsed = parseBlock(comment.body);
  if (parsed.error) return { ok: false, reason: parsed.error };
  const f = parsed.fields;
  if (!issueIdentifier || f.plan.toUpperCase() !== String(issueIdentifier).toUpperCase()) {
    return { ok: false, reason: "approval is for a different issue" };
  }
  if (ESTOP_RE.test(`${f.scope} ${f.words}`)) return { ok: false, reason: "an ESTOP release is Josh-only" };
  const created = parseTime(comment.createdAt);
  const said = parseTime(f.said_at);
  if (!Number.isFinite(created) || !Number.isFinite(said)) return { ok: false, reason: "time without a timezone" };
  if (said > created + SKEW_MS || created > now + SKEW_MS) return { ok: false, reason: "times are in the future" };
  if (now - said > TTL_MS || now - created > TTL_MS) return { ok: false, reason: "approval is older than 2 hours" };
  return { ok: true, approval: { commentId: String(comment.id), ...f } };
}

// The server/tool pair an MCP approval prompt is about, from the run's pending approval event.
// Hermes words it "MCP tool '<tool>' on UNTRUSTED server '<server>' ..." and surfaces "mcp-trust/<server>".
export function promptPair(event) {
  if (!event || typeof event !== "object") return null;
  const text = [event.command, event.description, event.title, event.surface, event.pattern_key]
    .filter(v => typeof v === "string").join("\n");
  const m = /MCP tool '([^']{1,160})' on (?:UNTRUSTED |untrusted )?server '([^']{1,96})'/.exec(text);
  if (!m) return null;
  const server = m[2];
  // Hermes may name the tool with its namespaced form mcp__<server>__<tool>.
  const tool = m[1].replace(new RegExp(`^mcp__${server.replace(/[-.]/g, "[-_.]")}__`, "i"), "");
  return `${server}/${tool}`.toLowerCase();
}

// Pick the newest valid approval covering the pending prompt, skipping pairs already used for that comment.
export function findCoveringApproval(comments, { issueId, issueIdentifier, event, used = new Set(), now = Date.now() }) {
  const pair = promptPair(event);
  if (!pair) return { ok: false, reason: "not an MCP tool prompt" };
  const list = (Array.isArray(comments) ? comments : [])
    .slice()
    .sort((a, b) => Date.parse(b?.createdAt || 0) - Date.parse(a?.createdAt || 0));
  let last = "no approval from Josh on this issue";
  for (const c of list) {
    const r = checkComment(c, { issueId, issueIdentifier, now });
    if (!r.ok) { if (String(c?.body || "").includes(MARKER)) last = r.reason; continue; }
    if (!r.approval.allow.map(p => p.toLowerCase()).includes(pair)) { last = `approval does not cover ${pair}`; continue; }
    if (used.has(`${r.approval.commentId}|${pair}`)) { last = `approval already used for ${pair}`; continue; }
    return { ok: true, pair, approval: r.approval };
  }
  return { ok: false, pair, reason: last };
}
