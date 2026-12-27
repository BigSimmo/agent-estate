# Supermemory guard for Hermes Cloud (JOSA-1755)

Puts the shared patient filter in front of everything the Hermes Supermemory plugin (2.0.0) sends out: automatic saves, saves an agent asks for, mirrored memory notes, and searches. Hermes Cloud runs a managed image, so the core patch in the folder above cannot be used there; this guards the plugin instead.

- Flagged text is not sent at all. It is not masked and sent.
- Text is checked as written, with invisible characters taken out, and with JSON inside JSON opened up. Metadata names, document ids and the other client calls are checked too.
- A hospital number is refused even with no name beside it, because the name may be elsewhere in the same session.
- A missing, broken, fallback-only or outdated filter means nothing is sent. The self-test includes a Medicare number held in JSON, so a filter from before ai-rules PR 796 is refused.
- Nothing is sent unless the plugin's config holds the dead address (below) and the guard can swap in `https://api.supermemory.ai`. The address is fixed: `SUPERMEMORY_BASE_URL` and any other value are not followed.
- Session saves resend the whole session. Once one turn is flagged, that session is not saved again.
- Text with a Health WA mail address in it is refused. A session that used the local Outlook tools, the Josh Mail connector or patient lookup is kept out of memory: the plugin does this, and the guard gives it the full list of tools. A chat whose helper (subagent) used them is kept out too. A plugin that no longer does it is not loaded.
- The plugin's own checks (patient tools, `<private>`, secrets) still run first.
- The filter only knows what the shared filter knows. A name on its own, or clinical wording with no number, passes, and so does a password with no label.

**Updates.** The plugin's own config holds a dead address, `"base_url": "http://127.0.0.1:9"`, which leads nowhere. Only the guard swaps in the real one, and only while the patient filter works. So if a plugin update drops the guard block, everything goes to the dead address and fails: automatic saves, saves an agent asks for, mirrored notes and searches. Memory stops working until the guard is put back with `apply`.

Automatic saving and the mirroring of memory notes (`on_memory_write`) follow `memory_auto_capture` in the shared switch file (`JOSH_FILTER_SWITCHES_PATH`, else `/opt/data/filter-switches.json`), which only the guard reads, each time. With no switch file, `{"autoCapture": false}` in `autosave.json` in the guard folder still turns them off; otherwise the shared default applies, which is on (Josh, 23 Dec 2026). Turning automatic saving off stops a running Hermes at once, retries and shutdown included; turning it on needs a restart. Saves an agent asks for and searches do not need it. `memory_patient_filter` (default on) is read from the same file for the patient filter. Turning it off lifts only the patient rule: secrets, Health WA mail addresses (`@health.wa.gov.au`, always on even when `memory_patient_filter` is off), and the rest of the shared core filter (card, bank, TFN, Medicare, passport) still stop the text, and nothing is sent while the filter is missing or broken. Keep the plugin's `auto_capture` `false` in its config.

**What can still send unfiltered:**

- The guard and the dead address are both lost: the config files are deleted, reset, unreadable or broken, or a setup step writes another `base_url` or an empty one. The plugin's defaults then send to Supermemory again.
- A later `supermemory/config.json` wins over `supermemory.json`. If it appears after install with its own `base_url`, the guard sends nothing, but without the guard that address is used.
- A plugin update that stops reading `base_url`, or that sends by some route which ignores it.
- If `HTTP_PROXY` is set without `127.0.0.1` in `NO_PROXY`, a lost guard may hand the request to the proxy. Anything listening on local port 9 would receive it too.
- Other ways into Supermemory, such as a separate connector, are not covered.

## Install (needs its own go-ahead; not done by merging)

`<home>` is the Hermes home: the folder holding `supermemory.json` or `supermemory/config.json`. At least one must exist. Run as the user that owns those files.

1. Make a guard folder outside the plugin, for example `/opt/data/patient-filter/`, with `supermemory_guard.py` and `filter_switches.py` from here (without `filter_switches.py` the switch file is ignored) and `patient_filter.py` and `sensitive-patterns.json` from the same ai-rules commit.
2. `python apply.py apply --plugin /opt/data/plugins/supermemory --guard /opt/data/patient-filter --home <home> --backup <new backup folder>`. It backs up the plugin file and each config file, sets the dead address, then adds the guard. It refuses if a config file already names another address.
3. Restart Hermes when it is idle, then check the log has no `Supermemory guard:` error.
4. Automatic saving is on by default. To keep it off, set `memory_auto_capture` to `false` in the switch file, or with no switch file write `{"autoCapture": false}` to `autosave.json` in the guard folder, and restart once more.

`python apply.py check --plugin <plugin> --guard <guard> --home <home>` says `installed` only if the block is in place, the address is dead, and the guard self-test passes.

## Undo

- **Stop Supermemory safely:** `python apply.py remove --plugin /opt/data/plugins/supermemory`, then restart. The guard and the automatic saving switch go off and the dead address stays, so nothing at all is sent. Add `--guard <guard folder>` if an update already dropped the block, or the switch stays on.
- **Full undo, back to how it was (unfiltered):** add `--allow-unfiltered --home <home>` to the same command, then restart. This also takes the dead address out.

## Tests

`PATIENT_FILTER_DIR=<ai-rules checkout> python -B hermes/supermemory-guard/test_supermemory_guard.py`. Made-up data and a stand-in plugin; the network is blocked.
