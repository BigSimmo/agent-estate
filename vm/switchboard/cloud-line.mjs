// The always-on server's answering line. It answers for the cloud agents, for Codex, Hermes Local,
// Claude and Antigravity, and for the Paperclip board,
// so they reply with the PC busy, asleep or off.
// host.mjs applies the same patient filter, limits and answer rules here as on the PC, which stays the backup.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEstop } from '../services/paperclip-ops-common.mjs';
import { wakeRecipe } from './agents.mjs';
import { PAGE_REFUSED, readSecret } from './cloud-openclaw.mjs';
import { runLine } from './host.mjs';
import { createDial, createPressure } from './pc-line.mjs';
import { clearPlanRuns, signedIn } from './cloud-plans.mjs';

export const CLOUD_AGENTS = Object.freeze(['antigravity', 'claude-cli', 'codex', 'hermes-cloud', 'hermes-local', 'openclaw-cloud', 'openclaw-local', 'paperclip']);
const EXCHANGE = 'https://switchboard-test.joshsimpson.workers.dev';
const PROGRAMS = { antigravity: 'cloud-plans.mjs', claude: 'cloud-plans.mjs', 'hermes-cloud': 'cloud-hermes.mjs', openclaw: 'cloud-openclaw.mjs', paperclip: 'cloud-paperclip.mjs' };
// The PC gives Codex and Hermes Local the Hermes model on its own login. Here Hermes Cloud runs that same model and code on its login.
const VIA_HERMES_CLOUD = ['codex', 'hermes-local'];
// These programs answer for more than one agent, so they are told which.
const NAMED = ['antigravity', 'claude-cli', 'hermes-local'];
// The board isn't an agent, so the PC's list of agents doesn't have it.
const kindOf = agent => agent === 'paperclip' ? agent : VIA_HERMES_CLOUD.includes(agent) ? 'hermes-cloud' : wakeRecipe(agent);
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
    // So is every question for Claude or Antigravity until this server has its own login for that one.
    start(agent) {
      const kind = CLOUD_AGENTS.includes(agent) && kindOf(agent);
      const slot = slotOf(agent);
      if (!kind || busy.has(slot) || now() < refused.get(kind) || !signedIn(kind, env)) throw new Error('unavailable');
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

export function readServerLoad() {
  const cores = cpus();
  let total = 0, idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, cores: cores.length, free: freemem() };
}

// The Paperclip database on this server is often at 100% for up to half a minute, which isn't a full server, and
// an answer here mostly waits for another service. So the processor share that counts here is the average of the last
// 60 seconds, against the PC's own limit. Free memory is never averaged.
export function averaged(read, samples = 60) {
  let kept = [], total = 0, idle = 0;
  return () => {
    const next = read();
    const last = kept.at(-1);
    // An unreadable or restarted count goes through as it is, so it is refused, and the average begins again.
    if (![next?.total, next?.idle].every(Number.isFinite) || next.cores !== (last ?? next).cores || last?.total >= next.total || last?.idle > next.idle) {
      kept = [];
      return null;
    }
    kept = [...kept, next].slice(-samples - 1);
    const [first] = kept;
    total += 1;
    if (last) idle += (next.idle - first.idle) / (next.total - first.total);
    return { ...next, total, idle };
  };
}

export function startCloudLine({
  env = process.env, dial, stopped, onRefused = () => {}, onRecord, readLoad = readServerLoad, ...options
}) {
  const pressure = createPressure();
  const read = averaged(readLoad);
  const sample = () => { try { pressure.sample(read()); } catch { pressure.sample(null); } };
  sample();
  const timer = setInterval(sample, 1000);
  const line = runLine({
    ...createCloudRecipes(env), dial, stopped, agents: [...CLOUD_AGENTS], loaded: pressure.loaded, load: pressure.load, onRecord,
    safe: text => text.isWellFormed(), // One for each slot above, so no agent or the board waits for another.
    maxRuns: 7, ...options,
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
