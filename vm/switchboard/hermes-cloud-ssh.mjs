// hermes-cloud's text-only answer over the PC's existing Tailscale SSH login.
// Hermes Cloud runs its maker's image, so nothing can be installed in it. The reviewed Python travels
// with each question on stdin and runs once, in memory, with Hermes Cloud's own install and login.
// No question text, code or secret appears on a command line, and nothing is written on the server.
import { spawn as launch } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 16_384;
const BOOTSTRAP = [
  'import io,json,sys,types',
  'j=json.load(sys.stdin)',
  'b=types.ModuleType("hermes_answer")',
  'exec(compile(j["base"],"hermes-answer.py","exec"),b.__dict__)',
  'sys.modules["hermes_answer"]=b',
  'c=types.ModuleType("hermes_cloud_answer")',
  'exec(compile(j["cloud"],"hermes-cloud-answer.py","exec"),c.__dict__)',
  'sys.exit(c.main([],io.StringIO(j["prompt"]),sys.stdout))',
].join(';');
// The server ends the run itself after 60 seconds, even if this PC has gone.
export const REMOTE_COMMAND =
  `HERMES_HOME=/opt/data exec timeout -k 5 60 /opt/hermes/.venv/bin/python -I -B -X utf8 -c '${BOOTSTRAP}'`;
export const SSH_ARGS = Object.freeze([
  '-T',
  ...['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no',
    'ConnectTimeout=15', 'ServerAliveInterval=10', 'ServerAliveCountMax=2'].flatMap(option => ['-o', option]),
  'hermes-cloud', REMOTE_COMMAND,
]);

const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');

export function frame(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > MAX_BYTES) {
    throw new Error('Invalid peer message');
  }
  return JSON.stringify({ base: source('./hermes-answer.py'), cloud: source('./hermes-cloud-answer.py'), prompt });
}

// 75 (subscription limit) passes through. Every other failure, including ssh's own 255, is 1.
export function ask(prompt, env = process.env, spawn = launch) {
  const input = frame(prompt);
  return new Promise(resolve => {
    const child = spawn(path.join(env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe'), SSH_ARGS, {
      env, shell: false, windowsHide: true, stdio: ['pipe', 'inherit', 'ignore'],
    });
    child.once('error', () => resolve(1));
    child.once('close', code => resolve(code === 0 || code === 75 ? code : 1));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Invalid peer message');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) throw new Error('Unexpected arguments');
    process.exitCode = await ask(await readInput());
  } catch {
    process.exitCode = 1;
  }
}
