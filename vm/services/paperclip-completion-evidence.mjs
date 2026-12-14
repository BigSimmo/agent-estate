import { createHash } from 'node:crypto';

export const PROOF_LINE = /^[ \t]*\[PROOF\]/i;
const NON_FINAL = /^[ \t]*(?:\[[a-z0-9-]+\][ \t]*)?(?:\[ack(?:[- ]only)?\]|ack(?:[- ]only)?(?=[\s:.,!;–—-]|$)|acknowledged\b|acknowledg(?:e)?ment[- ]only\b|status\s*:\s*(?:pending|running|waiting|blocked|failed|incomplete|cancelled|canceled|unverified)\b|no work (?:was )?(?:done|performed)\b|(?:i |we )?(?:did not|have not|could not) (?:complete|finish|perform)\b)/im;
const UNFINISHED = /\b(?:remains? (?:outstanding|in progress|unfinished|pending|incomplete)|rollout (?:is )?incomplete|not ready for acceptance|still (?:pending|outstanding|in progress)|(?:not|never) (?:yet )?started)\b/i;
export const isNonFinalResult = text => {
  if (/^\[hermes-cloud\] (?:Cloud run \S+|Plan \S+) (?:returned a diagnostic receipt\b|is still running\b|did not return a verified result\b)/im.test(text)) return true;
  return NON_FINAL.test(text);
};
export const isNonFinalEvidence = text => isNonFinalResult(text) || UNFINISHED.test(text);
const TRANSPORT = /^(?:verify-adapter-completion|read-prior-adapter-result|openclaw-gateway|hermes-cloud-bridge|dispatch-cloud(?:\.ps1)?|ask-cloud(?:\.ps1)?)$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

export function assignmentEvidencePlan(issue, runId = issue?.checkoutRunId ?? issue?.executionRunId) {
  const title = String(issue?.title ?? '');
  const description = String(issue?.description ?? '');
  const declared = Array.isArray(issue?.acceptanceCriteria)
    ? issue.acceptanceCriteria.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()) : [];
  // Unstructured assignments have no reliable semantic rubric. Recognize structural
  // enumeration and coordination, not business verbs, filenames or result prose.
  const enumeration = /(?:^|[\s.;])(?:milestone|step|criterion)\s+\d+\s*:\s*|^\s*(?:[-*]\s+\[[ xX]\]|\d+[.)])\s+/gim;
  const listed = [...description.matchAll(enumeration)];
  const numbered = listed.length > 1 ? listed.map((match, index) => description
    .slice(match.index + match[0].length, listed[index + 1]?.index ?? description.length).trim()) : [];
  const titleParts = title.split(/\s+and\s+|\s*;\s*|,?\s+then\s+/i).map(part => part.trim()).filter(Boolean);
  const ordered = description.split(/[,;]\s*(?:and\s+)?then\s+/i).map(part => part.trim()).filter(Boolean);
  const criteria = declared.length ? declared : [numbered, titleParts, ordered].reduce((best, parts) => parts.length > best.length ? parts : best, []);
  const digest = createHash('sha256').update(JSON.stringify([issue?.id, title, description, declared, runId])).digest('hex');
  return { criteria, digest };
}

function parseProof(line, checkoutAt) {
  if (!PROOF_LINE.test(line) || /\[PROOF\]/i.test(line.replace(PROOF_LINE, ''))) return;
  // Parse the command before the fields, so a flag or quoted filename cannot
  // manufacture a successful exit, a timestamp or a criterion.
  const parsed = line.trim().match(/^\[PROOF\]\s+command\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^"']+?))\s+((?:exit_code|verified_at)\s*=.+)$/i);
  if (!parsed) return;
  const command = (parsed[1] ?? parsed[2] ?? parsed[3]).trim().replace(/\s+/g, ' ');
  const executable = command.split(' ')[0].split(/[/\\]/).at(-1);
  if (!executable || executable === '...' || /\b(?:command|scope|exit_code|verified_at|criterion|assignment_sha256|reply_sha256|pr_merged_url)\s*=/i.test(command)) return;
  if (TRANSPORT.test(executable)) return /\bscope\s*=\s*assignment\b/i.test(parsed[4]) ? undefined : { transport: true };
  const suffix = parsed[4].match(/^(?:(?:exit_code\s*=\s*(0))|(?:verified_at\s*=\s*(\S+)))(?:\s+verified_at\s*=\s*(\S+))?(?:\s+assignment_sha256=([a-f0-9]{64})\s+criterion=([1-9]\d*))?\s+scope=assignment$/i);
  if (!suffix || (suffix[2] && suffix[3])) return;
  const timestamp = suffix[2] ?? suffix[3];
  if (timestamp && (!ISO_TIME.test(timestamp) || !Number.isFinite(Date.parse(timestamp)) ||
      (Number.isFinite(checkoutAt) && Date.parse(timestamp) < checkoutAt))) return;
  return { command, digest: suffix[4], criterion: Number(suffix[5]) };
}

export function assignmentCompletionEvidence(text, issue, checkoutAt = Date.parse(issue?.executionLockedAt || issue?.startedAt),
  runId = issue?.checkoutRunId ?? issue?.executionRunId) {
  if (typeof text !== 'string' || !text || isNonFinalEvidence(text)) return;
  let fence;
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
    } else if (!fence && PROOF_LINE.test(line)) {
      const receipt = parseProof(line, checkoutAt);
      if (!receipt) return;
      if (!receipt.transport) lines.push({ line, ...receipt });
    }
  }
  const bundle = lines.map(receipt => receipt.line).join('\n');
  if (!lines.length || bundle.length > 4000) return;
  // The transport can preflight the receipt shape without issue context; the
  // authoritative wrapper and sweeper always validate against the board snapshot.
  if (!issue) return bundle;
  const { criteria, digest } = assignmentEvidencePlan(issue, runId);
  if (criteria.length < 2 && lines.every(receipt => !receipt.digest)) return lines.length === 1 ? bundle : undefined;
  const count = Math.max(1, criteria.length);
  if (!runId || !Number.isFinite(checkoutAt) || lines.length !== count || new Set(lines.map(r => r.command)).size !== count ||
      new Set(lines.map(r => r.criterion)).size !== count ||
      lines.some(r => r.digest !== digest || r.criterion < 1 || r.criterion > count)) return;
  return bundle;
}