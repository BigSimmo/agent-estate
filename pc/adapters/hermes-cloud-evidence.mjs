import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkFreezeMarker, hasSensitiveContent, ownsActiveIssue, paperclipFetch, postRunComment } from "./paperclip-run-helper.mjs";

const exec = promisify(execFile);
const LIMIT = 2000;
const FRAME = "PAPERCLIP_EVIDENCE_V1 ";
const ISSUE_IDENTIFIER = /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,15}$/;

// No symlinks, hard links or special files. Read a bounded snapshot from its opened inode.
const READ_SCRIPT = `import base64, os, stat, sys
try:
    root = os.open("/opt/data/paperclip-evidence", os.O_DIRECTORY | os.O_NOFOLLOW)
    fd = os.open(sys.argv[1] + ".md", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
except FileNotFoundError:
    sys.exit(0)
with os.fdopen(fd, "rb") as source:
    item = os.fstat(source.fileno())
    if not stat.S_ISREG(item.st_mode) or item.st_nlink != 1:
        sys.exit(2)
    data = source.read(${LIMIT + 1})
print("${FRAME}" + base64.b64encode(data).decode("ascii"))`;

export function unsafeEvidence(text) {
  return /(?:password|passwd|token|secret|api[_-]?key|sessionid)["']?\s*[:=]|:\/\/[^/\s]+:[^/\s]+@|\bsshpass\b|\bcurl\b[^\n]*(?:\s-[buH]|\s--(?:user|cookie|header))|(?:authorization|cookie|x-auth)\s*:/i.test(text);
}

export function evidenceComment(content) {
  if (!Buffer.isBuffer(content) || content.length > LIMIT) return null;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(content).trim(); }
  catch { return null; }
  if (!text || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(text) ||
      unsafeEvidence(text) || hasSensitiveContent(text).blocked) return null;
  const digest = createHash("sha256").update(content).digest("hex");
  // Quote each physical line as data. Entity-escape routing and Markdown syntax.
  const quoted = text.split(/\r\n|[\r\n\u2028\u2029]/u).map(line => "> " + line.replace(
    /[&<>`@\[\]\\!_*~]/g, character => `&#${character.codePointAt(0)};`,
  )).join("\n");
  const header = `[hermes-cloud] Hermes Cloud’s own recorded evidence (SHA-256 ${digest}).`;
  const comment = `${header}\n\n${quoted}`;
  return comment.length <= 4000 ? { comment } : null;
}

async function remote(command, env, execute, windows, timeout = 8000) {
    let args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "hermes-cloud"];
    if (!windows) {
      const installed = new URL("./dispatch-cloud.mjs", import.meta.url);
      const source = new URL("../../vm/worker/adapters/dispatch-cloud.mjs", import.meta.url);
      const { sshArgs } = await import(existsSync(fileURLToPath(installed)) ? installed : source);
      args = sshArgs(env).slice(0, -1);
    }
    const { stdout } = await execute(env.HERMES_CLOUD_SSH_EXE || "ssh", ["-n", ...args, command], {
      env, timeout, maxBuffer: 4096, windowsHide: true,
    });
    return String(stdout).trimEnd();
}

// Both workers must consume a decision on the same host. Exclusive mkdir
// succeeds once even across simultaneous SSH sessions. Never retry on ambiguity.
export async function claimDecision(issue, found, env, execute = exec, windows = process.platform === "win32") {
  const key = createHash("sha256").update(JSON.stringify([issue.id, found.approval.commentId, found.pair])).digest("hex");
  const command = "umask 077; cd /opt/data && mkdir -p .paperclip-owner-uses && " +
    "mkdir .paperclip-owner-uses/" + key + " && echo claimed";
  return await remote(command, env, execute, windows) === "claimed";
}

// Plain words only: no control characters, links, markup or attachment tags can reach the message.
function plain(value, max) {
  // Check the original first: dropping punctuation can hide a label the filter needs.
  const raw = String(value ?? "");
  if (hasSensitiveContent(raw).blocked) return "not shown";
  const text = raw.replace(/[^\p{L}\p{N} .,'()/_-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return text && !hasSensitiveContent(text).blocked ? text : "not shown";
}

export function approvalNotice(issue, found) {
  const { words, said_in: saidIn, said_at: saidAt } = found.approval;
  const at = new Date(saidAt);
  const time = Number.isFinite(at.getTime())
    ? at.toLocaleString("en-AU", { timeZone: "Australia/Perth", hour: "2-digit", minute: "2-digit", hourCycle: "h23", day: "numeric", month: "short" })
    : "not shown";
  const action = found.pair.startsWith("cmd:") ? "run one command" : `use ${plain(found.pair, 100)} once`;
  return `Hermes Cloud used your yes to ${action} on ${plain(issue.identifier, 32)}.\n` +
    `Your words, as passed on: "${plain(words, 60)}" in ${plain(saidIn, 80)}, ${time} Perth time.\n` +
    "If you didn't say this, tell Claude straight away.";
}

// Tell Josh each time a relayed yes is used (his card, 22 Dec 2026). It goes out through Hermes Cloud's own Telegram
// bot, the one host both workers already share for the claim. It warns; it never blocks or repeats the approval.
export async function notifyApprovalUsed(issue, found, env, {
  execute = exec, windows = process.platform === "win32", post = postRunComment,
} = {}) {
  try {
    const body = Buffer.from(approvalNotice(issue, found), "utf8").toString("base64");
    const command = "PATH=\"$PATH:/opt/hermes/bin:/opt/hermes/.venv/bin\"; echo " + body +
      " | base64 -d | hermes send --to telegram --file - --quiet && echo notified";
    if ((await remote(command, env, execute, windows, 30_000)).endsWith("notified")) return true;
  } catch { /* Fall through to the visible record on the issue. */ }
  try {
    await post(issue.id, "[hermes-cloud] A relayed yes from Josh was used on this issue, but the Telegram notice to him could not be confirmed.");
  } catch { /* The used-approvals ledger still holds the record. */ }
  return false;
}

export async function readHermesEvidence(identifier, { env = process.env, execute = exec,
  windows = process.platform === "win32", frozen = () => checkFreezeMarker({ env }).frozen } = {}) {
  if (typeof identifier !== "string" || !ISSUE_IDENTIFIER.test(identifier) || frozen()) return null;
  try {
    const command = `python3 -c '${READ_SCRIPT}' ${identifier}`;
    const stdout = await remote(command, env, execute, windows);
    const match = String(stdout).trimEnd().match(/^PAPERCLIP_EVIDENCE_V1 ([A-Za-z0-9+/]*={0,2})$/);
    return match ? Buffer.from(match[1], "base64") : null;
  } catch {
    return null;
  }
}

export async function reportHermesEvidence(issue, evidence, readHistory, {
  agentId = process.env.PAPERCLIP_AGENT_ID?.trim(),
  request = paperclipFetch, post = postRunComment, isOwned = ownsActiveIssue,
  frozen = () => checkFreezeMarker().frozen,
} = {}) {
  const seen = history => Boolean(agentId && history?.some(row => row.authorAgentId === agentId &&
    !row.authorUserId && row.body === evidence.comment));
  if (!agentId || frozen()) return "stopped";
  const history = await readHistory(issue.id);
  if (!history) return "retry";
  if (seen(history)) return "recorded";
  const current = await request(`/issues/${encodeURIComponent(issue.id)}`);
  if (!current?.ok || current.body?.id !== issue.id) return "retry";
  if (!isOwned(current.body) || current.body.statusVersion !== issue.statusVersion || frozen()) return "stopped";
  const response = await post(issue.id, evidence.comment);
  if (response?.ok || seen(await readHistory(issue.id))) return "recorded";
  return response?.status > 0 && response.status < 500 ? "retry" : "uncertain";
}
