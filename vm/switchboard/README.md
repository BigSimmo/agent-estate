# Switchboard PC host

From the repository root run `node --test vm/switchboard/*.test.mjs` and `python -B vm/switchboard/test_hermes_answer.py`. The tests use synthetic agents and transports.

## 9-agent PC host roster (fail-closed wake policy)

`vm/switchboard/agents.mjs` defines the canonical 9-agent IDs (`antigravity`, `claude-cli`, `codex`, `dot`, `grok-bot`, `hermes-cloud`, `hermes-local`, `openclaw-cloud`, `openclaw-local`) matching `BigSimmo/mcp-servers` `servers/switchboard/trust.mjs` and `BigSimmo/edge-platform` `src/switchboardStops.ts`. Reader role indices `0..9` preserve `0=pc`, `1=hermes-local`, and `2=openclaw-cloud`.

Only agents with a verified, isolated, tool-free, stateless wake recipe are allowed to launch from `createRecipes()`:

- `openclaw-cloud` — **SAFE (verified):** `openclaw-answer.mjs` (`modelRun: true`, `promptMode: 'none'`, empty tool inventory verified post-run, targeted abort).
- `hermes-local` — **SAFE (verified):** `hermes-answer.py` (stateless Codex Responses API transport, `tools=[]`, `store=False`, Python audit hook).
- `antigravity` — **SAFE (text only, needs a key):** a stateless Gemini API call (`api-answer.mjs gemini`). It offers no tools, stores nothing and has a monthly call cap. It refuses as signed out until `%LOCALAPPDATA%\switchboard\keys\gemini.key` exists. Replies are labelled `[Antigravity, answered by the Gemini API, text only]`. It never runs `agy.exe`.
- `claude-cli` — **SAFE (text only, needs a key):** a stateless Anthropic API call (`api-answer.mjs anthropic`, Sonnet 5.6 at low effort, 540 calls a month, at most about US$10) with the same limits as antigravity and the `anthropic.key` file. Replies are labelled `[Claude, answered by the Anthropic API, text only]`. It never runs `claude.exe`: built-in Claude Code mods keep running under `--safe-mode` and `disableAllHooks`, so the CLI failed its PC test on 24 Dec 2026. `claude-answer.mjs` stays in the repo, unused.
- `codex` — **SAFE (text only):** answers through the same stateless Codex transport as `hermes-local` (`hermes-answer.py`, `tools=[]`, `store=False`). It never runs the `codex` CLI, so it has no shell or exec tools. Needs one live check on the PC before the trial.
- `dot` — **BLOCKED (fail closed):** no local Dot CLI or isolated wake transport on this account.
- `grok-bot` — **SAFE (text only, needs a key):** a stateless xAI API call (`api-answer.mjs xai`), with the same limits as antigravity and the `xai.key` file. Replies are labelled `[Grok Bot, answered by the xAI Grok API, text only]`. It never runs `grok.exe`, which failed its PC test on 24 Dec 2026 because MCP servers and session saving can't be turned off.
- `hermes-cloud` — **BLOCKED (fail closed):** lives on the cloud VM. Another model must never answer under its name. Build plan: [HERMES-CLOUD-ROUTE.md](HERMES-CLOUD-ROUTE.md).
- `openclaw-local` — **SAFE (text only):** `openclaw.cmd` wraps the hosted OpenClaw Cloud gateway, so it answers through the `openclaw-cloud` recipe. Replies are labelled `[OpenClaw Local, answered by OpenClaw Cloud, text only]`, and a stop on `openclaw` or `openclaw-cloud` also stops it.

PC tests for `codex` and the failed `claude-cli` CLI test: [PC-WAKE-TESTS.md](PC-WAKE-TESTS.md). The API spending caps are in `PROVIDERS` in `api-answer.mjs`. A crashed run can leave a `.lock` file in `%LOCALAPPDATA%\switchboard\spend`, which makes later calls refuse as limited until it is deleted.

## PC trial

The Windows Node 24 line uses a pinned TLS origin, one run at a time, local stop and pressure checks, and reconnect backoff. Its four fixed recipes (OpenClaw gateway, Hermes, Gemini API, xAI API) receive text only on stdin. The API recipe takes at most 4 KB of UTF-8 input. The OpenClaw child requests a tool-free model run and targets only its own run on cancellation. A lost line is redialled in the same session after a jittered 1 to 30 second delay. A stop or an unreadable stop refuses and ends runs but keeps the line. An authentication (HTTP 401) or version (HTTP 426) refusal ends the session with exit code 80. HTTP 403 is treated as transient and redialled with the same backoff. Unconfirmed cleanup inhibits new starts until the exact process or gateway run is confirmed ended. Checks run in bounded rounds, and each refused question starts another. Exit code 78 means that a run was still unconfirmed at the end. A gateway transport failure can leave remote inference running. The tool inventory is checked only after a run, because the gateway offers no exact inventory beforehand. The Hermes child uses the installed stateless transport without loading a full session. Check both recipes for isolation, stop and transcript handling on the installed path before trial use.

Preview `pc/scripts/install-switchboard.ps1` with the pinned HTTPS origin and a dedicated host-only 1Password reference. Only -Apply registers the limited interactive logon task. -Start additionally starts it. Never use a shared reader. Stop with `Stop-ScheduledTask -TaskName Estate_Switchboard_PC` and confirm the line and every outstanding run have ended. Undo with `pc/scripts/uninstall-switchboard.ps1 -Apply` or the installer’s printed restore command. No task is registered by tests.

The one-shot trial client is inert by default. Each authenticated reader supplies only its own token. With --send, --role and a common --start-ms it submits only its current alternating slot. Two waits share one receipt ID. Each owned slot writes one line with ids, times, load and one status: `answered`, `answered_wrong`, `unresolved:<reason>` or `not_sent:<reason>`. `spawned_ms` is when the answering process existed, and `answered_ms` is when its answer was kept. `node trial.mjs --reconcile <folder> --start-ms <ms>` reads `slot-0.json` to `slot-49.json` and exits 3 if any slot is missing or invalid.

## Bench

`runLine({ dial, agents, stopped, loaded, safe })` calls the supplied outbound `dial({ version: 1, signal })`. The harness must return an open, accepted WebSocket after version and identity checks. The host retries dropped lines with backoff. Call `.close()` to stop retries and terminate active stubs. To undo the bench, stop the harness and revert this directory.

`createHost({ agents, stopped, loaded, safe, send })` is the same host without the transport. Call `.receive({ agent, id, text })` with an allowlisted name, a fresh UUID v4 per attempt, and up to 4096 characters including the exchange's untrusted sender wrapper. `send` receives report objects. The exchange owns claim expiry, authentication, sender attribution and final receipt storage.

Supply synchronous predicates. Only explicit `stopped(agent) === false`, `loaded() === false` and `safe(text) === true` permit a start. The checked-in shared filter also checks input and output. Optional `limited(agent)` and `signedIn(agent)` simulate subscription and session state. The host allows two runs at once by default, checks the local stop every 100 ms and at start and answer, times out at 90 seconds, and discards the line on a clock failure or gap over five seconds. Closing the line terminates its runs. The exchange settles any lost reports.

The single fixed Node child reads stdin and returns a constant answer. It receives no inherited application environment, shell, tool dispatcher or model. Node permissions restrict files and subprocesses. The stub contains no network or mail code. These checks cover the synthetic recipe only. They do not establish isolation for real agents, level B access, live subscriptions, local stop-file wiring, machine load sensors, or transcript retention.
