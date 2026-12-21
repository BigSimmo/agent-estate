# Switchboard PC host

From the repository root run `node --test vm/switchboard/*.test.mjs` and `python -B vm/switchboard/test_hermes_answer.py`. The tests use synthetic agents and transports.

## PC trial

The Windows Node 24 line uses a pinned TLS origin, one run at a time, local stop and pressure checks, and reconnect backoff. Its two fixed recipes receive text only on stdin. The OpenClaw child requests a tool-free model run and targets only its own run on cancellation. Unconfirmed cleanup inhibits new starts in the same host process. A gateway transport failure can leave remote inference running. The Hermes child uses the installed stateless transport without loading a full session. Check both recipes for isolation, stop and transcript handling on the installed path before trial use.

Preview `pc/scripts/install-switchboard.ps1` with the pinned HTTPS origin and a dedicated host-only 1Password reference. Only -Apply registers the limited interactive logon task. -Start additionally starts it. Never use a shared reader. Stop with `Stop-ScheduledTask -TaskName Estate_Switchboard_PC` and confirm the line and every outstanding run have ended. Undo with `pc/scripts/uninstall-switchboard.ps1 -Apply` or the installer’s printed restore command. No task is registered by tests.

The one-shot trial client is inert by default. Each authenticated reader supplies only its own token. With --send, --role and a common --start-ms it submits only its current alternating slot. Two waits share one receipt ID. Record only numeric timings and status. A missed or unconfirmed slot cannot count as a successful trial.

## Bench

`runLine({ dial, agents, stopped, loaded, safe })` calls the supplied outbound `dial({ version: 1, signal })`. The harness must return an open, accepted WebSocket after version and identity checks. The host retries dropped lines with backoff. Call `.close()` to stop retries and terminate active stubs. To undo the bench, stop the harness and revert this directory.

`createHost({ agents, stopped, loaded, safe, send })` is the same host without the transport. Call `.receive({ agent, id, text })` with an allowlisted name, a fresh UUID v4 per attempt, and up to 4096 characters including the exchange's untrusted sender wrapper. `send` receives report objects. The exchange owns claim expiry, authentication, sender attribution and final receipt storage.

Supply synchronous predicates. Only explicit `stopped(agent) === false`, `loaded() === false` and `safe(text) === true` permit a start. The checked-in shared filter also checks input and output. Optional `limited(agent)` and `signedIn(agent)` simulate subscription and session state. The host allows two runs at once by default, checks the local stop every 100 ms and at start and answer, times out at 90 seconds, and discards the line on a clock failure or gap over five seconds. Closing the line terminates its runs. The exchange settles any lost reports.

The single fixed Node child reads stdin and returns a constant answer. It receives no inherited application environment, shell, tool dispatcher or model. Node permissions restrict files and subprocesses. The stub contains no network or mail code. These checks cover the synthetic recipe only. They do not establish isolation for real agents, level B access, live subscriptions, local stop-file wiring, machine load sensors, or transcript retention.
