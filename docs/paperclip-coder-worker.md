# Coder worker: Codex and Claude Code on the Paperclip server

Runs the `codex` and `claude-cli` seats on the server, so their jobs do not need the PC. Approved by josh on 1 Jan 2027, 23:40 AWST (card: let Codex, Claude and the weekly Cloudflare copy run on the Paperclip server). Not installed until the steps below are done.

## How it works

- One unit, `paperclip-coder-worker`, runs the same program as the cloud worker with `PAPERCLIP_WORKER_ROLE=coder`. One job at a time, on josh's existing plans. No API key is used.
- Its worker key has `"profile": "coder"`. With it the lease sidecar hands out only `codex` and `claude-cli` runs that Paperclip itself created.
- **The PC stays the fallback.** A new run is left for the coder worker for 20 seconds (`PAPERCLIP_CODER_FIRST_MS`), and only while that worker has polled in the last 45 seconds and is free. Otherwise the PC takes it as before.
- **Left to the PC at once:** tasks labelled `needs-pc`, tasks whose project can't be read, and tasks that use a repository or a PC folder (set on the project, or a repository named in the task), reviews included. The server has no GitHub sign-in. `PAPERCLIP_CODER_REPO_JOBS=1` changes that once it has one, which is a separate yes from josh.

## What keeps it apart

| Limit | Where |
| --- | --- |
| Own user, no shared group, no sudo | `paperclip-coder` |
| Can't see the other keys, the database, other workers' files or home folders | unit file |
| Can't reach Paperclip except through the guard proxy, nor the machine identity service, the private network or mail ports | `coder-firewall.sh`, and `IPAddressDeny` in the unit |
| Can't change its own program, the guards or the emergency stop folder | root-owned files, `ProtectSystem=strict` |
| At most 1 processor and 2.5 GB, and first to be stopped if memory runs out | unit file |

`coder-selfcheck.sh` proves these before every start, and `coder-ready.sh` repeats it, and checks both sign-ins, at most a minute before each job. While either fails, the worker takes nothing and the PC gets the jobs.

**Shared rules.** `coder-ready.sh` links josh's shared rules (`/opt/ai-rules/core.md`, kept current by the server's own pull) as the global instructions of both programs, and the worker takes no job without them.

When a job ends or is stopped, the worker kills everything left in its service, including commands that Codex or Claude started in a session of their own. If something survives, it takes no more jobs.

**Limits of this.** A job can read the two sign-ins and the coder key, because it runs as the user that owns them. That key can only take and finish jobs for these two seats, and set the emergency stop (as every worker key can, and only root can clear it). Guard files are links to the live ones: restart this worker after one changes, or after the filter settings do. A job can also reach public websites. The emergency stop is checked before each job, before each start and every minute while one runs.

## Install

1. Install the lease sidecar files from this change (`paperclip-lease-sidecar.mjs`, `paperclip-ops-common.mjs`, `paperclip-config-schema.mjs`), comparing them with the live copies first, then restart it using **Drain** in [the cloud worker runbook](paperclip-cloud-worker-runbook.md). **This must come before the key:** an older sidecar treats an unknown profile as a PC key.
2. `bash vm/worker/coder/install-coder.sh`. It starts nothing. Guard files are links to the live ones, not copies from this repository.
3. Make the worker key on the server, without printing it: 32 random bytes as text into `/etc/paperclip/coder-worker.key` (root, 0600). Don't register it yet.
4. Start the unit and read the self-check lines in its journal. Every line must say `ok`. The sidecar refuses the unregistered key, so it can't take a job. Stop it again.
5. Sign in as that user, with the network limits in place, each in its own terminal window: `codex login --device-auth`, then `claude auth login`. josh approves each on the provider's own page. Check with `codex login status` and `claude auth status`.
6. Register the key: add its SHA-256 to `/etc/paperclip/worker-keys.json` as `{"id":"coder-<yyyy-mm>","agent":"*","profile":"coder","sha256":...,"createdAt":...,"expiresAt":<90 days>}`. Back up that file first and keep its owner and mode. Start the unit and give each seat one made-up task. Check that the lease shows `workerProfile: coder`, that each seat can quote a line of the shared rules, that the answer arrives, and that a `needs-pc` task still goes to the PC.
7. `systemctl enable paperclip-coder-worker`.

## Undo

`systemctl disable --now paperclip-coder-worker`. The PC takes every new job from the next poll. To remove access as well: set `"revoked": true` on the coder key and sign both programs out. The sidecar change can stay, because it does nothing without a coder key. To stop only the head start, set `PAPERCLIP_CODER_FIRST_MS=0`.
