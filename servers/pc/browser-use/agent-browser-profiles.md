# One browser per agent (F168)

Each agent gets its own Browser Use Cloud profile, `josh-agent-<agent-id>`, so one agent's sign-in cookies are never reachable by another. The code is `bu_agent_profiles.py`; it is wired into `bu-session start`, `bu-session v4-run` and the MCP wrapper (`bu_mcp_wrapper.py`).

## Choosing the profile

| Setting | Effect |
| --- | --- |
| `BU_AGENT_ID=<id>` or `--agent-id <id>` | Uses profile `josh-agent-<id>` (found by name; created empty on first use). Cannot be combined with `--profile`. |
| no agent id | Old behaviour: shared `josh-shared` (or `--profile ephemeral-clean`). |
| `BU_AGENT_PROFILE_COMPAT_SHARED=0` and no agent id | Refuses to start (except `--profile ephemeral-clean`, which holds no sign-ins). |

Agent id rules: 1-40 characters of `a-z`, `0-9`, `-`; starts and ends alphanumeric; no `--`; not `shared`, `default`, `ephemeral-clean` or similar reserved names. Anything else is refused.

## Compatibility switch (default ON)

`BU_AGENT_PROFILE_COMPAT_SHARED` defaults to `1`, so existing agents that pass no id keep working on `josh-shared`. Flip it to `0` only after every agent launcher sets `BU_AGENT_ID` and each agent has signed in once on its own profile (sign-ins already saved in `josh-shared` do not move over; each agent re-signs in through agentvault). Undo: set it back to `1` (or unset it).

## Local profile directories (PC agent browser rung)

`python bu_agent_profiles.py local-dir <agent-id>` prints (and creates, mode 0700) `<root>/<agent-id>`. The root is `BU_AGENT_PROFILE_ROOT`, default `~/.config/browser-harness/agent-profiles`. It must be an absolute path, may not sit inside a Chrome, Edge, Brave, Opera, Firefox or `User Data` folder, and a symlink or `..` that escapes the root is refused. Never point an agent at the user's own browser profile.

## Sign-ins

Unchanged. Sign-ins come only through the existing agentvault route (`find_login` -> `run` -> `bu-session fill-login`, or the Browser Use Cloud `_1password` plugin). This code stores no passwords, cookies or tokens and loosens no agentvault refusal (OTP, cards, banks, government, health and webmail stay refused). The browser-vault gate (`vm/verification/browser-vault-gate.mjs`) checks that route end to end. It starts paid browsers, so it refuses to run without `--allow-paid-starts <1|2>`. The hosted sign-in needs `2` and a stdio wrapper command: one start to sign in and one, in a fresh wrapper process, to check the saved cookies. A shared HTTP wrapper allows only one start, so there it fails with that reason. The hosted sign-in run uses its own cloud browser, which that number does not count.

With `--allow-paid-starts 2` the gate is the only exception to the rule that a fresh wrapper needs provider proof that the last browser ended: its second start follows a stop acknowledgment alone.

If the gate reports `cleanupOk: false`, a paid browser may still be running. The gate never prints session IDs, so reconcile on the machine that ran the wrapper:

1. Find the run's entry in `~/.config/browser-harness/bu-started.jsonl` by its `at` time (`via` is `mcp-wrapper`, `owner` is `mcp-<wrapper pid>`). A start whose reply never came may have no entry.
2. Run `bu-session list` to see which browsers are still active.
3. If that ID is listed, run `bu-session stop <own id>`. Never stop an ID that you cannot tie to this run: another agent may own it. An unmatched browser ends at its own timeout (15 minutes by default).

## Hub inventory

An agent record in `registry/agents/<id>.json` may carry `"agentBrowser": "<agent-id>"` once that agent has its own browser profile (profile `josh-agent-<agent-id>`). The value must be a safe agent id; `python registry/build.py dashboard` then lists it. No existing record has been marked: set the field only after the agent's launcher is verified to pass its id.

## Not done here

Nothing was deployed or run against Browser Use Cloud or the PC. The live copy (`C:\Users\joshs\Tools\browser-use-shared`) needs the new files copied separately.
