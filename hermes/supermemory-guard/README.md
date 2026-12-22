# Supermemory guard for Hermes Cloud (JOSA-1755)

Puts the shared patient filter in front of everything the Hermes Supermemory plugin (2.0.0) sends out: automatic saves, saves an agent asks for, mirrored memory notes, and searches. Hermes Cloud runs a managed image, so the core patch in the folder above cannot be used there; this guards the plugin instead.

- Flagged text is not sent at all. It is not masked and sent.
- A missing, broken, fallback-only or outdated filter means nothing is sent. The self-test includes a Medicare number held in JSON, so a filter from before ai-rules PR 796 is refused.
- Session saves resend the whole session. Once one turn is flagged, that session is not saved again.
- The plugin's own checks (patient tools, `<private>`, secrets) still run first.
- The filter only knows what the shared filter knows. A name on its own, or clinical wording with no number, passes.

**Updates.** The plugin's `auto_capture` stays `false` in both config files. Saving is switched on by a separate key, `filtered_auto_capture: true`, which only the guard reads. An update that drops the guard block therefore leaves automatic saving off. Until the guard is put back, saves an agent asks for have only the plugin's own checks.

## Install (needs its own go-ahead; not done by merging)

1. Make a guard folder outside the plugin, for example `/opt/data/patient-filter/`, with `supermemory_guard.py` from here and `patient_filter.py` and `sensitive-patterns.json` from the same ai-rules commit.
2. `python apply.py apply --plugin /opt/data/plugins/supermemory --guard /opt/data/patient-filter --backup <new backup folder>`
3. Restart Hermes when it is idle, then check the log has no `Supermemory guard:` error.
4. Back up `supermemory/config.json`, then add `"filtered_auto_capture": true`.

One-step undo: `python apply.py remove --plugin /opt/data/plugins/supermemory`, then restart. Saving is off again as soon as the block is gone.

## Tests

`PATIENT_FILTER_DIR=<ai-rules checkout> python -B hermes/supermemory-guard/test_supermemory_guard.py`. Made-up data and a stand-in plugin; the network is blocked.
