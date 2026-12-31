# Supermemory guard for OpenClaw Cloud (JOSA-1755)

Puts the shared patient filter in front of everything the OpenClaw Supermemory plugin (2.1.19) sends out: automatic saves, saves an agent asks for, and searches. The published plugin has no filter of its own.

- Flagged text is not sent at all. It is not masked and sent.
- Text is checked as written, with invisible characters taken out (the plugin drops some before sending), and with JSON inside JSON opened up. Metadata names, tags, ids and the other client calls are checked too.
- A hospital number is refused even with no name beside it. Each turn is saved into one session, so the name may be there from an earlier turn.
- A missing, broken, fallback-only or outdated filter means nothing is sent. The self-test includes a Medicare number held in JSON, so a filter from before ai-rules PR 796 is refused.
- Text with a Health WA mail address in it is refused. Once a session has used the Outlook tools, the Josh Mail connector or patient lookup, nothing from it is saved and its memory tools are refused, until a new session. A chat whose helper (subagent) used them counts too, and so does a helper of such a chat; messages between separate agents are not followed. The guard folder's `mail-sessions` keeps these marks through a restart, a crash and compaction, in files named by a hash and holding no text. The gateway must be able to write there, or automatic saving stays off.
- Health probes ("reply with OK", "GATE check") are not saved. Both the question and the reply must look like a probe, so "remember this" answered with "OK" is still saved.
- The filter only knows what the shared filter knows. A name on its own, or clinical wording with no number, passes, and so does a password with no label.

**Updates.** The plugin's own `baseUrl` setting is `http://127.0.0.1:9`, where nothing listens. Only the guard swaps in the real address (`https://api.supermemory.ai`, fixed in the guard), and only when the filter works. An update that drops the guard block therefore sends no memory text anywhere: automatic saves, saves an agent asks for, searches, profile and forget all fail until the guard is put back. `apply.mjs check` reports the missing block. The plugin's `debug` setting is forced off by the guard. The plugin's update check still asks npm for its latest version number; it carries no text.

Saving automatically follows `memory_auto_capture` in the shared switch file (`JOSH_FILTER_SWITCHES_PATH`, else `/data/.openclaw/filter-switches.json`, read live). With no switch file, `{"autoCapture": false}` in `autosave.json` in the guard folder still turns it off; otherwise the shared default applies, which is on (Josh, 23 Dec 2026). `memory_patient_filter` (default on) is read from the same file for the patient filter. Turning it off lifts only the patient rule: secrets, Health WA mail addresses (`@health.wa.gov.au`, a save rule rather than content screening), and the rest of the shared core filter (card, bank, TFN, Medicare, passport) still stop the text, and nothing is sent while the filter is missing or broken. The switch covers saving only: recall still sends each clean prompt as a search. Keep `autoCapture` `false` in the OpenClaw config.

## Install (needs its own go-ahead; not done by merging)

1. In the OpenClaw config set `plugins.entries["openclaw-supermemory"].config.baseUrl` to `http://127.0.0.1:9` and `autoCapture` to `false`. Do this through the gateway, which owns the file. Memory stops working from here until step 4.
2. Make a guard folder outside the plugin, for example `/data/.openclaw/patient-filter/`, with `supermemory-guard.mjs` and `filter-switches.mjs` from here and `patient-filter.mjs` and `sensitive-patterns.json` from the same ai-rules commit.
3. `node apply.mjs apply --plugin <installed plugin folder> --guard /data/.openclaw/patient-filter --config <openclaw.json> --backup <new backup folder>`. It only reads the config, which must be plain JSON, and refuses if step 1 is not done.
4. Reload the gateway when it is idle, then check the log has no `supermemory guard:` warning. Never reset or recreate the container.
5. Saving automatically is on by default. To keep it off, set `memory_auto_capture` to `false` in the switch file, or with no switch file write `{"autoCapture": false}` to `autosave.json` in the guard folder, and reload once more.

After a plugin update, run `apply.mjs check` with the same `--plugin`, `--guard` and `--config`.

## Undo

1. `node apply.mjs remove --plugin <installed plugin folder> --config <openclaw.json>`, then reload. It checks (read-only) that `baseUrl` in `--config` is still `http://127.0.0.1:9` and refuses to remove the guard if it is not (unless `--allow-unfiltered` is passed explicitly). While the block is installed, `--config` is required. This takes the block out and turns off `autosave.json` (add `--guard <guard folder>` if an update already dropped the block, or the switch stays on). Nothing at all is sent after this.
2. Full undo (unfiltered): pass `--allow-unfiltered --config <openclaw.json>` to `remove` (note: this script never writes `openclaw.json`), then take `baseUrl` out of the OpenClaw config through the gateway and reload. The plugin then works as published, with **no filter**.

## What this does not cover

- If the guard block **and** the `baseUrl` setting are both lost, nothing is filtered. The plugin's own `openclaw supermemory setup` and `setup-advanced` commands rewrite its settings and can drop `baseUrl`. While the guard is in place that only stops memory; `check` reports it.
- A future plugin version that reaches Supermemory some other way than through `baseUrl` would not be stopped. Run `check` after every update and read what changed.

## Tests

`PATIENT_FILTER_DIR=<ai-rules checkout> node --test openclaw/supermemory-guard/supermemory-guard.test.mjs`. Made-up data and a stand-in plugin; no network. Add `OPENCLAW_PLUGIN_DIR=<unpacked plugin 2.1.19>` to also run the published bundle, with its SDKs and `fetch` stubbed.
