// Signs this service in to ChatGPT once, for Hermes' answers. Run by the service script's SignIn.
// It uses the same device sign-in and the same login file as Hermes, so Hermes renews the login by itself. The login is
// separate from the owner's: signing it out in ChatGPT's settings leaves every other login working.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'; // Hermes' own setting (hermes_cli/auth_constants.py).
const LIMIT_MS = 15 * 60_000;
const text = value => typeof value === 'string' && value.length > 0;

export async function signIn(file, { show = console.log, request = fetch, pause = ms => new Promise(done => setTimeout(done, ms)), clock = Date.now } = {}) {
  if (existsSync(file)) throw new Error('Already signed in');
  const post = async (path, body, form = false) => {
    const response = await request(ISSUER + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    });
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  const start = await post('/api/accounts/deviceauth/usercode', { client_id: CLIENT_ID });
  const { user_code, device_auth_id, interval } = start.body ?? {};
  if (!text(user_code) || !text(device_auth_id)) throw new Error(`No sign-in code (${start.status})`);
  show(`Open ${ISSUER}/codex/device and enter this code: ${user_code}`);
  const end = clock() + LIMIT_MS;
  let approved;
  for (let blips = 0; !approved;) {
    if (clock() >= end) throw new Error('Timed out after 15 minutes');
    await pause(Math.max(3, Number(interval) || 5) * 1000);
    let poll;
    try { poll = await post('/api/accounts/deviceauth/token', { device_auth_id, user_code }); blips = 0; }
    catch { if (++blips > 5) throw new Error('No connection'); continue; }
    if (poll.status === 200) approved = poll.body;
    else if (poll.status !== 403 && poll.status !== 404) throw new Error(`Refused (${poll.status})`); // Those two mean not yet.
  }
  const { authorization_code: code, code_verifier } = approved;
  if (!text(code) || !text(code_verifier)) throw new Error('Incomplete approval');
  const { status, body } = await post('/oauth/token', {
    grant_type: 'authorization_code', code, redirect_uri: `${ISSUER}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier,
  }, true);
  const { access_token, refresh_token } = body ?? {};
  if (!text(access_token) || !text(refresh_token)) throw new Error(`No login (${status})`);
  const now = new Date(clock()).toISOString();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    version: 1, updated_at: now, active_provider: 'openai-codex',
    providers: { 'openai-codex': { tokens: { access_token, refresh_token }, last_refresh: now, auth_mode: 'chatgpt' } },
  }), { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    await signIn(process.argv[2]);
  } catch (error) {
    process.stderr.write(`Not signed in: ${error?.message ?? 'unknown'}\n`);
    process.exitCode = 1;
  }
}
