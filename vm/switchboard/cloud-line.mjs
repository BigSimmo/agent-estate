// The always-on server's answering line. It answers for the cloud agents, for Codex, Hermes Local,
// Claude, Antigravity and Grok Bot, and for the Paperclip board,
// so they reply with the PC busy, asleep or off.
// host.mjs applies the same patient filter, limits and answer rules here as on the PC, which stays the backup.
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEstop } from '../services/paperclip-ops-common.mjs';
import { wakeRecipe } from './agents.mjs';
import { hasLogin } from './cloud-chatgpt.mjs';
import { PAGE_REFUSED, readSecret } from './cloud-openclaw.mjs';
import { runLine } from './host.mjs';
import { createDial, createPressure } from './pc-line.mjs';
import { clearPlanRuns, signedIn } from './cloud-plans.mjs';

export const CLOUD_AGENTS = Object.freeze(['antigravity', 'claude-cli', 'codex', 'grok-bot', 'hermes-cloud', 'hermes-local', 'openclaw-cloud', 'openclaw-local', 'paperclip']);
const EXCHANGE = 'https://switchboard-test.joshsimpson.workers.dev';
const PROGRAMS = { antigravity: 'cloud-plans.mjs', claude: 'cloud-plans.mjs', grok: 'cloud-chatgpt.mjs', hermes: 'cloud-chatgpt.mjs', 'hermes-cloud': 'cloud-hermes.mjs', openclaw: 'cloud-openclaw.mjs', paperclip: 'cloud-paperclip.mjs' };
// These programs answer for more than one agent, so they are told which.
const NAMED = ['antigravity', 'claude-cli', 'codex', 'grok-bot', 'hermes-local'];
// The board isn't an agent, so the PC's list of agents doesn't have it.
const kindOf = agent => agent === 'paperclip' ? agent : wakeRecipe(agent);
// OpenClaw runs one answer at a time under both its names. Each Hermes answer is a run of its own, so one agent can't hold up another.
const slotOf = agent => kindOf(agent) === 'openclaw' ? 'openclaw' : agent;
const PASSED = /^(PATH|LANG|HOME|SWITCHBOARD_(STATE|RUN|PLANS|PAPERCLIP_KEY_FILE)|HERMES_CLOUD_SSH_\w+|OPENCLAW_(UPSTREAM_HOST|CLOUD_CONFIG|CLOUD_TOKEN_FILE))$/;
const CANCEL_MS = 1500;
const REFUSED_MS = 30 * 60_000;

export function createCloudRecipes(source, launch = spawn, programs = PROGRAMS, now = Date.now) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => PASSED.test(name)));
  const busy = new Map();
  const refused = new Map();
  clearPlanRuns(env);
  const endGroup = child => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  return {
    // One answer at a time for each real agent. A second one is refused before it starts, so the PC may take it.
    // So is every question for half an hour after the agent's own hosting page turned this server away. Then one tries again.
    // So is every question for an agent that needs its own login here, until this server has it.
    start(agent) {
      const kind = CLOUD_AGENTS.includes(agent) && kindOf(agent);
      const slot = slotOf(agent);
      if (!kind || busy.has(slot) || now() < refused.get(kind) || !signedIn(kind, env) || !hasLogin(agent, env)) throw new Error('unavailable');
      const child = launch(process.execPath, [fileURLToPath(new URL(programs[kind], import.meta.url)), ...(NAMED.includes(agent) ? [agent] : [])], {
        env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      busy.set(slot, child);
      const free = () => { if (busy.get(slot) === child) busy.delete(slot); };
      child.once('close', free);
      child.once('close', () => clearPlanRuns(env, kind, child.pid));
      child.once('close', code => { if (code === PAGE_REFUSED) refused.set(kind, now() + REFUSED_MS); });
      child.once('error', () => { if (!child.pid) free(); });
      return child;
    },
    // OpenClaw's run is on its own server, so its program gets a moment to cancel it there. If it can't, the next question
    // finds the record it left and starts nothing until that run has ended.
    terminate(child, agent) {
      if (kindOf(agent) !== 'openclaw') return endGroup(child);
      child.kill('SIGTERM');
      const timer = setTimeout(endGroup, CANCEL_MS, child);
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

// The server's own emergency stop, looked up before and during every answer. A folder that can't be read means stopped.
// Each agent's own pause is checked by the exchange, on both sides of every answer.
export function cloudStop(file) {
  return agent => {
    try { return !CLOUD_AGENTS.includes(agent) || !statSync(dirname(file)).isDirectory() || readEstop(file).active !== false; }
    catch { return true; }
  };
}

// Who is out of credit, from the record that the Paperclip server keeps for every agent (paperclip-availability.mjs).
// It is only read here. Without a fresh one nothing is said, and a question finds out by asking.
const AVAILABILITY = '/var/lib/paperclip-control/agent-availability/status.json';
const AVAILABILITY_MAX_AGE_MS = 45 * 60_000;
const BOARD_NAMES = { grokbot: 'grok-bot' };
export function readLimits(file = AVAILABILITY, now = Date.now()) {
  try {
    const { checkedAt, agents } = JSON.parse(readFileSync(file, 'utf8'));
    if (!(Math.abs(now - checkedAt) <= AVAILABILITY_MAX_AGE_MS)) return null;
    const limits = [];
    for (const { name, availability: { blocked, reason, until } } of agents) {
      const agent = BOARD_NAMES[name] ?? name;
      // That record is about the PC's Claude login. This line has its own, and finds out by asking.
      if (agent === 'claude-cli' || blocked !== true || !['no_credit', 'plan_limit'].includes(reason) || !CLOUD_AGENTS.includes(agent)) continue;
      if (!Number.isSafeInteger(until)) limits.push({ name: agent });
      else if (until > now) limits.push({ name: agent, until });
    }
    return { limits };
  } catch { return null; }
}

export function readServerLoad() {
  const cores = cpus();
  let total = 0, idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, cores: cores.length, free: freemem() };
}

// A busy processor is no reason to refuse here: an answer mostly waits for another service, and this server is often at
// 100% for minutes. Too little free memory is, and so is a load that can't be read or was last read over 3 seconds ago.
const FREE_MB = 1536;
export const full = pressure => !(pressure.load()?.free_mb >= FREE_MB);

export function startCloudLine({
  env = process.env, dial, stopped, onRefused = () => {}, onRecord, readLoad = readServerLoad, ...options
}) {
  const pressure = createPressure();
  const sample = () => { try { pressure.sample(readLoad()); } catch { pressure.sample(null); } };
  sample();
  const timer = setInterval(sample, 1000);
  const line = runLine({
    ...createCloudRecipes(env), dial, stopped, agents: [...CLOUD_AGENTS], loaded: () => full(pressure), load: pressure.load, onRecord,
    safe: text => text.isWellFormed(), // One for each slot above, so no agent or the board waits for another.
    maxRuns: 8, notice: () => readLimits(env.SWITCHBOARD_AVAILABILITY), ...options,
    onRefused(reason) { clearInterval(timer); onRefused(reason); },
  });
  return { close() { clearInterval(timer); line.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { SWITCHBOARD_KEY_FILE, SWITCHBOARD_STATE, PAPERCLIP_ESTOP_FILE = '/var/lib/paperclip-control/ESTOP' } = process.env;
    if (!statSync(SWITCHBOARD_STATE).isDirectory()) throw new Error('no state folder');
    const line = startCloudLine({
      dial: createDial({ SWITCHBOARD_HOST_TOKEN: readSecret(SWITCHBOARD_KEY_FILE), SWITCHBOARD_URL: EXCHANGE }),
      stopped: cloudStop(PAPERCLIP_ESTOP_FILE),
      // Ids, sizes, times and states only. Never a message.
      onRecord: entry => process.stdout.write(`${JSON.stringify(entry)}\n`),
      onRefused(reason) {
        process.stderr.write(`Cloud line refused: ${reason}.\n`);
        process.exitCode = 80;
      },
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => line.close());
  } catch {
    process.stderr.write('Cloud line could not start.\n');
    process.exitCode = 1;
  }
}
