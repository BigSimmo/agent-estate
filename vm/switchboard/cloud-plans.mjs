// Claude's and Antigravity's text-only answers from the always-on server, on its own logins to the owner's plans.
// The answer code is the PC's own. Only the folders, and where a Claude policy would be, differ on Linux.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReset } from '../services/paperclip-agent-credits.mjs';
import { LOGIN as AGY_LOGIN, answerAgy, clearRuns } from './agy-answer.mjs';
import { LOGIN as CLAUDE_LOGIN, answerClaude } from './claude-answer.mjs';

// Root's folder, made by cloud-plans-install.sh. The line can read it and can't change it.
const ROOT = '/opt/switchboard-agents';
const PLANS = {
  antigravity: { file: 'antigravity', login: AGY_LOGIN, answer: answerAgy },
  claude: { file: 'claude', login: CLAUDE_LOGIN, answer: answerClaude },
};
const KINDS = { antigravity: 'antigravity', 'claude-cli': 'claude' };
const MAX_BYTES = 4096;

// True for every agent that needs no login here.
export function signedIn(kind, env) {
  if (!Object.hasOwn(PLANS, kind)) return true;
  const folder = join(env.SWITCHBOARD_PLANS ?? ROOT, kind);
  return [PLANS[kind].file, PLANS[kind].login].every(name => existsSync(join(folder, name)));
}

// A run that was cut off leaves its copy of the login behind. The line clears one run when it ends, and all of them when it starts.
export function clearPlanRuns(env, kind, pid) {
  if (!env.SWITCHBOARD_STATE) return;
  for (const name of kind ? [kind] : Object.keys(PLANS)) {
    if (Object.hasOwn(PLANS, name)) try { clearRuns(join(env.SWITCHBOARD_STATE, name), pid ? `${pid}-` : ''); } catch {}
  }
}

// https://code.claude.com/docs/en/managed-settings#where-each-mechanism-stores-the-policy
export const hasPolicy = (exists = existsSync) =>
  ['managed-settings.json', 'managed-settings.d', 'managed-mcp.json'].some(name => exists(join('/etc/claude-code', name)));

export async function answer(agent, question, env = process.env) {
  if (!Object.hasOwn(KINDS, agent)) throw new Error('Unexpected agent');
  const kind = KINDS[agent];
  const folder = join(env.SWITCHBOARD_PLANS ?? ROOT, kind);
  // Each run's home folder is made here and deleted afterwards.
  return PLANS[kind].answer(question, { program: join(folder, PLANS[kind].file), folder: join(env.SWITCHBOARD_STATE, kind), source: {}, policy: hasPolicy });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const question = readFileSync(0);
    if (question.length > MAX_BYTES) throw new Error('Invalid question');
    const text = await answer(process.argv[2], new TextDecoder('utf-8', { fatal: true }).decode(question));
    process.stdout.write(`${JSON.stringify({ text, tools: [] })}\n`);
  } catch (error) { // The reason may hold the question, so it isn't shown. Only the time that the plan comes back is.
    process.exitCode = error.exit ?? 1;
    const until = typeof error.notice === 'string' ? parseReset(error.notice.slice(0, 2000), Date.now()) : null;
    if (until) process.stdout.write(JSON.stringify({ until }));
  }
}
