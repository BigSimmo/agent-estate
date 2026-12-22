#!/usr/bin/env node
// F103 first slice: turn one plain-English request into a draft Paperclip task.
// Prints JSON only. Never creates a task, never runs work, never calls a model
// or the network. Patient-detail checks reuse vm/services/paperclip-phi.mjs,
// which loads the vendored filter; this file does not copy or change that filter.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPaperclipPhi } from '../../vm/services/paperclip-phi.mjs';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const KIND_RULES = [
  {
    kind: 'research',
    re: /\b(research|investigate|look up|lookup|compare|survey|literature|find out|what is|how does|review papers|read up)\b/i,
  },
  {
    kind: 'ops',
    re: /\b(deploy|restart|backup|monitor|health[- ]?check|rotate|install|sweep|reboot|cron|timer|service status|check[- ]?in)\b/i,
  },
  {
    kind: 'build',
    re: /\b(build|implement|add|fix|create|write|code|patch|feature|pull request|\bpr\b|refactor|unit test)\b/i,
  },
];

const OWNER_YES_RULES = [
  { id: 'estop_clear', re: /\b(?:clear|reset|disable|lift|release|turn off)\b.{0,40}\b(?:e[- ]?stop|emergency stop|stop switch)\b/i },
  { id: 'agent_resume', re: /\b(?:resume|unpause|reactivate|re[- ]?enable)\b.{0,40}\b(?:agents?|runners?|grokbot|hermes|codex|openclaw|dot)\b/i },
  { id: 'psychsift_merge', re: /\bmerge\b.{0,80}\bpsychsift\b|\bpsychsift\b.{0,80}\bmerge\b/i },
  { id: 'money', re: /\b(pay|paid|payment|purchase|buy|billing|invoice|cost|spend|subscription|price|refund|renew)\b/i },
  { id: 'keys_or_secrets', re: /\b(secret|secrets|api[- ]?keys?|tokens?|passwords?|credentials?|vault|1password|private key)\b/i },
  { id: 'deletion', re: /\b(delete|remove|destroy|wipe|purge|drop table|erase)\b/i },
  { id: 'deploy', re: /\b(deploy|deployment|roll[- ]?out|release to (?:live|production)|install (?:on|to) (?:the )?(?:vm|pc|production))\b/i },
  { id: 'clinical_content', re: /\b(clinical|patient|diagnosis|medication|prescribe|discharge summary|ward round|mental state)\b/i },
];

// Nouns that follow "email"/"mail" when the request is about mail systems, not sending.
const MAIL_SYSTEM_NOUNS = new Set([
  'setting', 'settings', 'config', 'configuration', 'server', 'servers',
  'filter', 'filters', 'template', 'templates', 'address', 'addresses',
  'account', 'accounts', 'delivery', 'folder', 'folders', 'client', 'clients',
  'draft', 'drafts', 'thread', 'threads', 'header', 'headers', 'body', 'subject',
  'support', 'routing', 'route', 'routes',
]);

function looksLikeMailSending(text) {
  if (/\b(?:send|sending)\b.{0,80}\b(?:e-?mails?|mail|message)\b/i.test(text)) return true;
  if (/\breply(?:ing)?\s+to\b/i.test(text)) return true;
  if (/\bforward(?:ing)?\b.{0,40}\b(?:e-?mail|mail|message)\b/i.test(text)) return true;
  if (/\bsmtp\b/i.test(text)) return true;
  // Imperative or outbound "Email Alex …" / "mail the team …", including a recipient name.
  for (const match of text.matchAll(/\b(?:e-?mail|mail)\s+(?:to\s+)?([A-Za-z][\w'’-]*)/gi)) {
    if (!MAIL_SYSTEM_NOUNS.has(match[1].toLowerCase())) return true;
  }
  return false;
}

const PROJECT_ALIASES = {
  'agent-estate': ['agent estate', 'agent-estate'],
  'agent-ops': ['agent ops', 'agent-ops', 'paperclip'],
  'ai-rules': ['ai-rules', 'ai rules', 'shared ai rules'],
  'caring-contacts': ['caring contacts', 'caring-contacts'],
  'cloudflare-edge-hub': ['cloudflare edge hub', 'edge hub', 'cloudflare-edge-hub'],
  communication: ['communication'],
  deferred: ['deferred'],
  lessons: ['lessons'],
  medications: ['medications'],
  psychsift: ['psychsift', 'psych sift'],
  'ward-flow': ['ward flow', 'ward-flow'],
};

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseRe(phrase) {
  return new RegExp(`(?:^|[^A-Za-z0-9])${escapeRegExp(phrase)}(?:$|[^A-Za-z0-9])`, 'i');
}

function readJsonRecords(dir) {
  const records = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
    const id = file.slice(0, -'.json'.length);
    const data = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    records.push({
      id,
      name: typeof data.name === 'string' ? data.name : id,
      paperclipId: typeof data.paperclipId === 'string' ? data.paperclipId : null,
      status: typeof data.status === 'string' ? data.status : null,
    });
  }
  return records;
}

export function loadRegistry(root = REPO_ROOT) {
  return {
    projects: readJsonRecords(join(root, 'registry', 'projects')),
    agents: readJsonRecords(join(root, 'registry', 'agents')),
  };
}

function firstMatch(text, records, extraPhrasesFor) {
  const ranked = [];
  for (const record of records) {
    const phrases = new Set([record.id, record.name, ...(extraPhrasesFor?.(record) ?? [])]);
    for (const phrase of phrases) {
      if (!phrase) continue;
      ranked.push({ record, phrase, length: phrase.length });
    }
  }
  ranked.sort((a, b) => b.length - a.length || a.record.id.localeCompare(b.record.id));
  for (const item of ranked) {
    if (phraseRe(item.phrase).test(text)) return item.record;
  }
  return null;
}

function classifyKind(text) {
  const hits = KIND_RULES.filter((rule) => rule.re.test(text)).map((rule) => rule.kind);
  if (hits.includes('build')) return { kind: 'build', reason: 'kind:build from coding or change keywords' };
  if (hits.includes('research')) return { kind: 'research', reason: 'kind:research from lookup or study keywords' };
  if (hits.includes('ops')) return { kind: 'ops', reason: 'kind:ops from operations keywords' };
  return { kind: 'ops', reason: 'kind:ops default because no build or research keywords matched' };
}

function ownerYesReasons(text) {
  const reasons = OWNER_YES_RULES.filter((rule) => rule.re.test(text)).map((rule) => `needsOwnerYes:${rule.id}`);
  if (looksLikeMailSending(text)) reasons.push('needsOwnerYes:mail_sending');
  return reasons;
}

function projectAliases(record) {
  return PROJECT_ALIASES[record.id] ?? [];
}

function agentAliases(record) {
  const aliases = [record.id.replace(/-/g, ' ')];
  if (record.id === 'joshmail') aliases.push('hermes mail', 'josh mail');
  if (record.id === 'notion-agent') aliases.push('notion agent', 'unified notion agent');
  if (record.id === 'grokbot') aliases.push('grok bot');
  if (record.id === 'hermes-cloud') aliases.push('cloud hermes', 'hermes cloud');
  if (record.id === 'hermes-local') aliases.push('pc hermes', 'local hermes', 'hermes local');
  return aliases;
}

function pickAgent(text, kind, agents) {
  const named = firstMatch(text, agents, agentAliases);
  if (named) {
    const reasons = [`suggestedAgent:${named.id} named in the request`];
    if (named.status === 'paused') reasons.push(`suggestedAgent:${named.id} is paused in the registry`);
    return { agent: named, reasons };
  }

  const byId = (id) => agents.find((agent) => agent.id === id) ?? null;
  const reasons = [];

  if (/\b(e-?mail|mailbox|inbox|joshmail)\b/i.test(text)) {
    const agent = byId('joshmail');
    if (agent) {
      reasons.push('route: mail work goes to joshmail');
      return { agent, reasons };
    }
  }
  if (/\bnotion\b/i.test(text)) {
    const agent = byId('notion-agent');
    if (agent) {
      reasons.push('route: Notion docs work goes to notion-agent');
      return { agent, reasons };
    }
  }

  const pcBound = /\b(pc|windows|this computer|local machine|pc browser)\b/i.test(text);
  const cloudBound = /\b(cloud|off-pc|vm|hetzner)\b/i.test(text);
  const webBound = /\b(browser|website|web page|url|http)\b/i.test(text);

  if (webBound) {
    reasons.push('route ladder: web work tries an API or MCP tool first, then the agent browser, then the PC browser door');
  }

  if (pcBound) {
    if (kind === 'build') {
      const agent = byId('codex') ?? byId('hermes-local');
      reasons.push('route: PC-bound coding uses a local coding CLI (codex) from the route ladder');
      return { agent, reasons };
    }
    const agent = byId('hermes-local');
    reasons.push('route: PC-bound ops go to hermes-local');
    return { agent, reasons };
  }

  if (kind === 'build') {
    const agent = byId('codex') ?? byId('openclaw-cloud');
    reasons.push('route: coding slices go to codex (OpenClaw and Codex execute assigned slices)');
    return { agent, reasons };
  }

  if (cloudBound || kind === 'ops' || kind === 'research') {
    const agent = byId('hermes-cloud');
    reasons.push('route: cloud or off-PC coordination goes to hermes-cloud');
    return { agent, reasons };
  }

  const agent = byId('hermes-cloud');
  reasons.push('route: default coordinator is hermes-cloud');
  return { agent, reasons };
}

function pickProject(text, kind, projects) {
  const named = firstMatch(text, projects, projectAliases);
  if (named) {
    return { project: named, reasons: [`suggestedProject:${named.id} matched the registry`] };
  }
  const fallbackId = kind === 'build' ? 'agent-estate' : 'agent-ops';
  const project = projects.find((item) => item.id === fallbackId) ?? projects[0] ?? null;
  return {
    project,
    reasons: [`suggestedProject:${project?.id ?? 'none'} default for kind ${kind}`],
  };
}

function makeTitle(text) {
  const first = text.split(/(?<=[.!?])\s+/)[0] ?? text;
  const compact = first.replace(/\s+/g, ' ').trim();
  if (!compact) return 'Untitled request';
  return compact.length <= 80 ? compact : `${compact.slice(0, 77).trimEnd()}...`;
}

export function draftFromText(text, registry = loadRegistry()) {
  const request = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!request) {
    const error = new Error('empty request');
    error.code = 'EMPTY';
    throw error;
  }

  const phi = checkPaperclipPhi(request);
  if (phi.blocked) {
    const error = new Error(`patient details: ${phi.reasons.join(', ') || 'blocked'}`);
    error.code = 'PHI';
    error.reasons = phi.reasons;
    throw error;
  }

  const { kind, reason: kindReason } = classifyKind(request);
  const ownerReasons = ownerYesReasons(request);
  const { project, reasons: projectReasons } = pickProject(request, kind, registry.projects);
  const { agent, reasons: agentReasons } = pickAgent(request, kind, registry.agents);

  const reasons = [
    'draft only: this tool never creates a task or runs anything',
    kindReason,
    ...ownerReasons,
    ...projectReasons,
    ...agentReasons,
  ];

  const description = [
    request,
    '',
    'Draft only. A person or the coordinator still approves before any task is created or any work runs.',
    `Suggested project: ${project?.id ?? 'unspecified'}. Suggested agent: ${agent?.id ?? 'unspecified'}. Kind: ${kind}.`,
  ].join('\n');

  return {
    title: makeTitle(request),
    description,
    suggestedProject: project?.id ?? null,
    suggestedAgent: agent?.id ?? null,
    kind,
    needsOwnerYes: ownerReasons.length > 0,
    reasons,
  };
}

export function toPaperclipBody(draft, registry = loadRegistry()) {
  const project = registry.projects.find((item) => item.id === draft.suggestedProject);
  const agent = registry.agents.find((item) => item.id === draft.suggestedAgent);
  const body = {
    title: draft.title,
    description: draft.description,
    kvLabels: {
      kind: draft.kind,
      needsOwnerYes: draft.needsOwnerYes ? 'true' : 'false',
      draftOnly: 'true',
    },
  };
  if (project?.paperclipId) body.projectId = project.paperclipId;
  if (agent?.paperclipId) body.assigneeAgentId = agent.paperclipId;
  return body;
}

export function parseArgs(argv) {
  const out = { text: null, paperclipJson: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--paperclip-json') out.paperclipJson = true;
    else if (arg === '--text') {
      out.text = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--text=')) out.text = arg.slice('--text='.length);
    else {
      const error = new Error(`unknown argument: ${arg}`);
      error.code = 'USAGE';
      throw error;
    }
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node tools/intent/intent-to-task.mjs [--text "..."] [--paperclip-json]',
      'Reads one plain-English request from --text or stdin and prints a JSON draft.',
      'Never creates a Paperclip task and never runs the work.',
      '',
    ].join('\n'),
  );
}

export async function main(argv = process.argv.slice(2), io = process) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (args.help) {
    printHelp();
    return 0;
  }

  let text = args.text;
  if (text === null) {
    if (io.stdin.isTTY) {
      io.stderr.write('provide --text or pipe one request on stdin\n');
      return 1;
    }
    text = await readStdin();
  }

  try {
    const registry = loadRegistry();
    const draft = draftFromText(text, registry);
    const payload = args.paperclipJson ? toPaperclipBody(draft, registry) : draft;
    io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error.code === 'PHI') {
      io.stderr.write(`refused: request looks like it contains patient details (${error.reasons?.join(', ') || 'blocked'})\n`);
      return 2;
    }
    if (error.code === 'EMPTY') {
      io.stderr.write('refused: empty request\n');
      return 1;
    }
    io.stderr.write(`refused: ${error.message}\n`);
    return 2;
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const code = await main();
  process.exit(code);
}
