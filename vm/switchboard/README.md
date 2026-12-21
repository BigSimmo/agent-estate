# Switchboard host bench

Run `node --test vm/switchboard/host.test.mjs` from the repository root with Node 22 or later. Nothing starts on import. There is no install, key, live connection or agent configuration.

`runLine({ dial, agents, stopped, loaded, safe })` calls the supplied outbound `dial({ version: 1, signal })`. The harness must return an open, accepted WebSocket after version and identity checks. The host retries dropped lines with backoff. Call `.close()` to stop retries and terminate active stubs. To undo the bench, stop the harness and revert this directory.

`createHost({ agents, stopped, loaded, safe, send })` is the same host without the transport. Call `.receive({ agent, id, text })` with an allowlisted name, a fresh UUID v4 per attempt, and up to 4096 characters including the exchange's untrusted sender wrapper. `send` receives report objects. The exchange owns claim expiry, authentication, sender attribution and final receipt storage.

Supply synchronous predicates. Only explicit `stopped(agent) === false`, `loaded() === false` and `safe(text) === true` permit a start. The checked-in shared filter also checks input and output. Optional `limited(agent)` and `signedIn(agent)` simulate subscription and session state. The host allows two runs at once by default, checks the local stop every 100 ms and at start and answer, times out at 90 seconds, and discards the line on a clock failure or gap over five seconds. Closing the line terminates its runs. The exchange settles any lost reports.

The single fixed Node child reads stdin and returns a constant answer. It receives no inherited application environment, shell, tool dispatcher or model. Node permissions restrict files and subprocesses. The stub contains no network or mail code. These checks cover the synthetic recipe only. They do not establish isolation for real agents, level B access, live subscriptions, local stop-file wiring, machine load sensors, or transcript retention.
