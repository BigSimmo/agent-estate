// Text-only answers from the always-on server on its own logins: Codex and Hermes Local on the owner's ChatGPT plan, and
// Grok Bot on the Grok plan. The answer code is the PC's own (hermes-answer.py). If it can't answer, the exchange asks the PC.
// Hermes Cloud is never asked for another agent, so stopping it, or its being slow, touches no other.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LABEL = '[Hermes Local, answered by the Paperclip server, text only] ';
const MAX_BYTES = 16_384;
const LIMIT_MS = 45_000;
// The folder of each agent's login. Codex and Hermes Local share one, because both are that model.
const LOGINS = { codex: 'hermes', 'hermes-local': 'hermes', 'grok-bot': 'hermes-grok' };
// Root's folder, made by cloud-chatgpt-install.sh. The login is the line's own, because Hermes renews it.
const programFolder = env => join(env.SWITCHBOARD_PLANS ?? '/opt/switchboard-agents', 'chatgpt');
const loginFolder = env => join(env.SWITCHBOARD_STATE ?? '', 'chatgpt');

// True for every agent that needs no login here.
export const hasLogin = (agent, env) => !Object.hasOwn(LOGINS, agent) || Boolean(env.SWITCHBOARD_STATE)
  && [join(programFolder(env), 'ready'), join(loginFolder(env), LOGINS[agent], 'auth.json')].every(name => existsSync(name));

function own(agent, question, env, launch, limit) {
  const root = programFolder(env);
  return new Promise(resolve => {
    const child = launch(join(root, 'python', 'bin', 'python3.14'),
      ['-I', '-B', '-X', 'utf8', fileURLToPath(new URL('./hermes-server-answer.py', import.meta.url)), root, ...agent === 'grok-bot' ? ['grok'] : []], {
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: loginFolder(env), LOCALAPPDATA: loginFolder(env) },
        shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), limit);
    child.stdout.setEncoding('utf8').on('data', part => { if (output.length <= 2 * MAX_BYTES) output += part; });
    child.once('error', () => { clearTimeout(timer); resolve({ code: 1 }); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ code: code ?? 1 });
      try {
        const { text: said } = JSON.parse(output);
        resolve(typeof said === 'string' && said.trim() ? { code, said } : { code: 1 });
      } catch { resolve({ code: 1 }); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(question);
  });
}

export async function answer(agent, question, {
  env = process.env, launch = spawn, limit = LIMIT_MS, write = output => process.stdout.write(output),
} = {}) {
  if (!Object.hasOwn(LOGINS, agent) || !question.trim() || Buffer.byteLength(question) > MAX_BYTES) return 1;
  const { code, said } = await own(agent, question, env, launch, limit);
  // host.mjs labels the other two.
  if (code === 0) write(`${JSON.stringify({ text: (agent === 'hermes-local' ? LABEL : '') + said, tools: [] })}\n`);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await text(process.stdin).then(question => answer(process.argv[2], question)).catch(() => 1);
}
