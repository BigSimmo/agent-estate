# Supermemory guard for OpenClaw Cloud (JOSA-1755)

Puts the shared patient filter in front of everything the OpenClaw Supermemory plugin (2.1.19) sends out: automatic saves, saves an agent asks for, and searches. The published plugin has no filter of its own.

- Flagged text is not sent at all. It is not masked and sent.
- A missing, broken, fallback-only or outdated filter means nothing is sent. The self-test includes a Medicare number held in JSON, so a filter from before ai-rules PR 796 is refused.
- Health probes ("reply with OK", "GATE check") are not saved. Both the question and the reply must look like a probe, so "remember this" answered with "OK" is still saved.
- The filter only knows what the shared filter knows. A name on its own, or clinical wording with no number, passes.

**Updates.** `autoCapture` stays `false` in the OpenClaw config. Saving is switched on by `autosave.json` in the guard folder, which only the guard reads. An update that drops the guard block therefore leaves automatic saving off. Until the guard is put back, saves an agent asks for have no filter in the plugin.

## Install (needs its own go-ahead; not done by merging)

1. Make a guard folder outside the plugin, for example `/data/.openclaw/patient-filter/`, with `supermemory-guard.mjs` from here and `patient-filter.mjs` and `sensitive-patterns.json` from the same ai-rules commit.
2. `node apply.mjs apply --plugin <installed plugin folder> --guard /data/.openclaw/patient-filter --backup <new backup folder>`
3. Reload the gateway when it is idle, then check the log has no `supermemory guard:` warning. Never reset or recreate the container.
4. Write `{"autoCapture": true}` to `autosave.json` in the guard folder and reload once more.

One-step undo: `node apply.mjs remove --plugin <installed plugin folder>`, then reload. Saving is off again as soon as the block is gone.

## Tests

`PATIENT_FILTER_DIR=<ai-rules checkout> node --test openclaw/supermemory-guard/supermemory-guard.test.mjs`. Made-up data and a stand-in plugin; no network.
