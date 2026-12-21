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

function acceptanceItems(description) {
  const items = [];
  let found = false, numberingGap = false, nextNumber = 1, acceptanceDepth, fence;
  const lines = description.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^ {0,3}(#{1,6})\s+/);
    const underline = /^\w/.test(line.trim()) && lines[index + 1]?.match(/^ {0,3}(=+|-+)\s*$/);
    const depth = heading?.[1].length ?? (underline ? (underline[1][0] === '=' ? 1 : 2) : undefined);
    const label = line.trim().replace(/^#{1,6}\s+|\s+#+$/g, '').replace(/\*\*|__/g, '');
    if (/^acceptance(?: criteria| checks| requirements)?(?:\s*:.*)?$/i.test(label)) {
      found = true;
      acceptanceDepth = depth ?? 7;
      nextNumber = 1;
    } else if (depth <= acceptanceDepth || (acceptanceDepth === 7 && /^[\w -]+:$/.test(label))) {
      acceptanceDepth = undefined;
    } else if (acceptanceDepth !== undefined) {
      const item = line.match(/^\s*(?:[-*+]|(\d+)[.)])\s+(?:\[[ xX]\]\s+)?(\S.*)$/);
      if (item) {
        if (item[1] === undefined) nextNumber = 1;
        else if (Number(item[1]) !== nextNumber++) numberingGap = true;
        items.push(item[2].trim());
      }
    }
  }
  return found ? { items, numberingGap } : undefined;
}

function coordinatedTitle(title) {
  // Quoted labels are opaque. Only infer structure from conjunctions outside them.
  const separators = [...title.matchAll(/`[^`]*`|"[^"]*"|(?<!\w)'[^']*'|\s*;\s*|,?\s+(?:(?:and\s+)?then|and|or)\s+/gi)]
    .filter(match => !/^[`"']/.test(match[0]));
  const parts = separators.map((match, index) => title.slice(index ? separators[index - 1].index + separators[index - 1][0].length : 0, match.index).trim());
  const last = separators.at(-1);
  parts.push(title.slice(last ? last.index + last[0].length : 0).trim());

  const criteria = [parts[0]];
  let ambiguous = false;
  for (const [index, match] of separators.entries()) {
    const left = criteria.at(-1), right = parts[index + 1];
    const separator = match[0].trim().toLowerCase();
    const action = /^[a-z][\w-]*\s+(?:the|an?|this|that|these|those|our|your|its)\s+\S/i.test(right);
    const object = /^\S+\s+\S/.test(left) && (
      /^(?:the|an?|this|that|these|those|our|your|its)\s+\S+(?:\s+\S+)?$/i.test(right) ||
      /^(?:`[^`]+`|"[^"]+"|'[^']+')$/.test(right));
    const namedObject = /^\S+\s+(?:the|an?|this|that)\s+[A-Z][\w-]*(?:\s+[A-Z][\w-]*)*$/.test(left) &&
      /^[A-Z][\w-]*(?:\s+[A-Z][\w-]*)*\s+(?:page|screen|view|panel|menu|tab|dialog|section|dashboard|file|folder)$/.test(right);
    const sharedMenu = /^\S+\s+(?:the|an?|this|that)\s+[a-z][\w-]*$/i.test(left) && /^[a-z][\w-]*\s+menu$/i.test(right);
    if (!left || !right || separator === 'or') ambiguous = true;
    else if (separator !== 'and' || action) {
      criteria.push(right);
    } else if (object || namedObject || sharedMenu) {
      criteria[criteria.length - 1] = `${left} and ${right}`;
    } else ambiguous = true;
  }
  return { criteria, ambiguous };
}

export function assignmentEvidencePlan(issue, runId = issue?.checkoutRunId ?? issue?.executionRunId) {
  const title = String(issue?.title ?? '');
  const description = String(issue?.description ?? '');
  const declared = Array.isArray(issue?.acceptanceCriteria)
    ? issue.acceptanceCriteria.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()) : [];
  const digest = createHash('sha256').update(JSON.stringify([issue?.id, title, description, declared, runId])).digest('hex');
  const titlePlan = coordinatedTitle(title);
  const acceptance = declared.length ? undefined : acceptanceItems(description);
  const listedCriteria = declared.length ? declared : acceptance?.items;
  // A shorter rubric cannot account for every explicit step in the title.
  if (listedCriteria?.length > 1) {
    return { criteria: listedCriteria, ambiguous: Boolean(acceptance?.numberingGap) || listedCriteria.length < titlePlan.criteria.length, digest };
  }
  if (declared.length || acceptance) {
    const plan = coordinatedTitle(listedCriteria[0] ?? '');
    return { criteria: plan.criteria, ambiguous: !listedCriteria.length || acceptance?.numberingGap ||
      plan.criteria.length < titlePlan.criteria.length || plan.ambiguous || titlePlan.ambiguous, digest };
  }

  // Unstructured prose has no reliable semantic rubric; infer only structural steps.
  const enumeration = /(?:^|[\s.;])(?:milestone|step|criterion)\s+\d+\s*:\s*|^\s*(?:[-*]\s+\[[ xX]\]|\d+[.)])\s+/gim;
  const listed = [...description.matchAll(enumeration)];
  const numbered = listed.length > 1 ? listed.map((match, index) => description
    .slice(match.index + match[0].length, listed[index + 1]?.index ?? description.length).trim()) : [];
  const ordered = description.split(/[,;]\s*(?:and\s+)?then\s+/i).map(part => part.trim()).filter(Boolean);
  const explicit = numbered.length >= ordered.length ? numbered : ordered;
  if (explicit.length > 1 && explicit.length >= titlePlan.criteria.length) return { criteria: explicit, digest };
  return { ...titlePlan, digest };
}

function parseProof(line, checkoutAt) {
  if (line.length > 4000 || !PROOF_LINE.test(line) || /\[PROOF\]/i.test(line.replace(PROOF_LINE, ''))) return;
  // Parse the command before the fields, so a flag or quoted filename cannot
  // manufacture a successful exit, a timestamp or a criterion.
  // An unquoted executable may have balanced quoted arguments. Keep quotes
  // out of the executable token so transport names cannot be disguised.
  const parsed = line.trim().match(/^\[PROOF\]\s+command\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^"'\r\n])+?)?))\s+((?:exit_code|verified_at)\s*=.+)$/i);
  // The composite form does not interpret shell escapes. A quote preceded by
  // a backslash could be literal instead of separating an argument from proof.
  if (!parsed || (/["']/.test(parsed[3] ?? '') && /\\(?:["']|\s*$)/.test(parsed[3]))) return;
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
  const { criteria, ambiguous, digest } = assignmentEvidencePlan(issue, runId);
  if (ambiguous) return;
  if (criteria.length < 2 && lines.every(receipt => !receipt.digest)) return lines.length === 1 ? bundle : undefined;
  const count = Math.max(1, criteria.length);
  if (!runId || !Number.isFinite(checkoutAt) || lines.length !== count || new Set(lines.map(r => r.command)).size !== count ||
      new Set(lines.map(r => r.criterion)).size !== count ||
      lines.some(r => r.digest !== digest || r.criterion < 1 || r.criterion > count)) return;
  return bundle;
}
