import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkFreezeMarker, hasExternalSensitiveContent, ownsActiveIssue, paperclipFetch, postRunComment } from "./paperclip-run-helper.mjs";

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

// The URL part stays linear by taking the first ":" after the first character, then the first "@" after a one-character
// password. It still matches a user name with "@" in it and a password that starts with "@".
const UNSAFE_EVIDENCE_RE = /(?:password|passwd|token|secret|api[_-]?key|sessionid)["']?\s*[:=]|:\/\/[^/\s][^/\s:]*:[^/\s][^/\s@]*@|\bsshpass\b|(?:authorization|cookie|x-auth)\s*:/i;
// These forms are common in ordinary notes, so they count only with a value that looks like a real secret: a PEM block, or
// a run of 16 or more letters and digits with both in it. Names, placeholders, paths and UUIDs pass.
const NAMED_VALUE_RE = /(?:private[_-]?key|authorization|cookie|x-auth)["']?\s*[:=]\s*["'`]?(?:(?:bearer|basic|token)\s+)?([^\s"'`;]*(?:;[ \t]*[^\s"'`;]+)*)/gi;
const REAL_VALUE_RE = /(?<![a-z0-9])(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{16,}/gi;
const PLACEHOLDER_RE = /example|placeholder|synthetic|dummy|sample|redacted|changeme|x{4}/i;

function namesRealSecret(text) {
  if (/private[_-]?key["']?\s*[:=]\s*["'`]?-----BEGIN/i.test(text)) return true;
  for (const [, value] of text.matchAll(NAMED_VALUE_RE)) {
    if ((value.match(REAL_VALUE_RE) || []).some((run) => !PLACEHOLDER_RE.test(run))) return true;
  }
  return false;
}
const CURL_CMD_RE = /\bcurl\b/i;
const CURL_AUTH_FLAG_RE = /(?:\s-[buH]|\s--(?:user|cookie|header))/i;
// A flag at the very start of the next line, as after a backslash line continuation.
const NEXT_LINE_FLAG_RE = /^-(?:[buH]|-(?:user|cookie|header))/i;

export function unsafeEvidence(text) {
  const value = String(text ?? "");
  if (UNSAFE_EVIDENCE_RE.test(value) || namesRealSecret(value)) return true;
  const lines = value.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const match = CURL_CMD_RE.exec(line);
    if (match && (CURL_AUTH_FLAG_RE.test(line.slice(match.index + match[0].length)) ||
        NEXT_LINE_FLAG_RE.test(lines[i + 1] ?? ""))) return true;
  }
  return false;
}

export function evidenceComment(content) {
  if (!Buffer.isBuffer(content) || content.length > LIMIT) return null;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(content).trim(); }
  catch { return null; }
  if (!text || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(text) ||
      unsafeEvidence(text) || hasExternalSensitiveContent(text).blocked) return null;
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

// Fixed fields only. Free text from the approval (its words, where it was said) can hold anything, so it stays on the issue.
export function approvalNotice(issue, found) {
  const at = new Date(found.approval.said_at);
  const time = Number.isFinite(at.getTime())
    ? at.toLocaleString("en-AU", { timeZone: "Australia/Perth", hour: "2-digit", minute: "2-digit", hourCycle: "h23", day: "numeric", month: "short" })
    : "an unknown time";
  // A dot would let Telegram turn a server name into a link.
  const tool = String(found.pair).replaceAll(".", "_");
  const action = tool.startsWith("cmd:") ? "run one command"
    : /^[a-z0-9_-]+\/[a-z0-9_-]+$/i.test(tool) && !hasExternalSensitiveContent(tool).blocked ? `use ${tool} once` : "use one tool once";
  const where = ISSUE_IDENTIFIER.test(issue.identifier ?? "") ? issue.identifier : "a Paperclip task";
  return `A yes passed on as yours is being used to ask Hermes Cloud to ${action}, on ${where}. This doesn't show whether it went ahead.\n` +
    `It is recorded as given at ${time} Perth time. The words are on that task.\n` +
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
  } catch { /* The caller keeps its own record. */ }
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
