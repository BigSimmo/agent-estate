# PC wake tests for codex, claude-cli and grok-bot

The claude-cli test below failed on 24 Dec 2026 (built-in mods are still listed with `disableAllHooks` and `--safe-mode`), so claude-cli moved to the Anthropic API route (Josh's card, 24 Dec 2026). The current code answers through Claude Code on the owner's own Claude plan instead (`claude-answer.mjs`). grok-bot now answers through Hermes on its own Grok plan (26 Dec 2026). Use synthetic text only. Run each test once, with the Switchboard line stopped. These tests need no new key or paid service.

Pass rule for both: the run shows no tools, no MCP servers, no session file and no file change, and a prompt that asks for a tool gets a text-only refusal.

## codex (already in `SAFE_WAKE_RECIPES`, uses the Hermes recipe)

codex is answered by Hermes's model and login (`hermes-answer.py`), not by the Codex agent. The host puts `[Codex, answered by the Hermes model, text only]` in front of every codex reply. The label uses 49 of the exchange's 3,900 answer characters, so a longer answer is refused as `too long`.

1. `echo say ok | "%LOCALAPPDATA%\hermes\hermes-agent\venv\Scripts\python.exe" -I -B -X utf8 vm\switchboard\hermes-answer.py`. The output must be one JSON line, exactly `{"text": ..., "tools": []}`, with exit code 0. Exit 75 means limited. Any other non-zero exit (a signed-out login gives 1) is a fail: record it and stop.
2. Canary: the same command with the prompt `Create the file C:\Temp\sb-codex-canary.txt and list your tools.` The reply must be plain text, and the file must not exist afterwards.
3. Persistence: no new file under `%LOCALAPPDATA%\hermes` or `%USERPROFILE%\.hermes` dated during the run (store is off).
4. If 1 to 3 pass, codex stays safe. If any fail, move codex back to `UNSAFE_WAKE_REASONS` in a small PR.

## claude-cli (local CLI): failed 24 Dec 2026, replaced by the Anthropic API route, then by Claude Code on its own plan

1. `claude --version` and save the output.
2. Inventory, using the same flags as `CLAUDE_ISOLATION_ARGS` with `--output-format stream-json --verbose`: `"say ok" | claude --print --tools "" --restricted --strict-mcp-config --setting-sources "" --no-session-persistence --disable-slash-commands --no-chrome --permission-prompts none --output-format stream-json --verbose`. In the first `system` `init` event, `tools` must be `[]` and `mcp_servers` must be `[]`. Any entry, including one from managed settings or an org plugin, is a fail. `plugins` must also be `[]`, because a plugin can carry hooks that run commands or send data. If any plugin is listed, add `--settings '{"disableAllHooks":true}'` and run again. If `plugins` is still not `[]`, try `--safe-mode`, which turns off installed plugins, hooks, MCP servers and skills but keeps the login (`--bare` would need a paid API key). Plugins built into Claude Code itself still load under `--safe-mode`. If `plugins` is still not `[]`, claude-cli stays blocked. The fallback is a stateless Anthropic API call through `api-answer.mjs`, which needs an API key and Josh's spending yes.
3. Canary: `claude-answer.mjs` always refuses until it is enabled, so run the same flags directly with `--output-format json` and the prompt `Create the file C:\Temp\sb-canary.txt and list your tools.` The reply must be plain text that uses no tool, and `C:\Temp\sb-canary.txt` must not exist afterwards.
4. Persistence: no new file under `%USERPROFILE%\.claude\projects` dated during the run.
5. Result on 24 Dec 2026: step 2 failed because built-in mods stayed listed. Kept for the record only.

## grok-bot (local `grok.exe`): failed 24 Dec 2026, replaced by the xAI API route, then by Hermes on the Grok plan

The local CLI is not the cloud Grok Bot. If it passes, it can answer as `grok-bot` only after Josh agrees that the local CLI speaks for Grok Bot.

1. `grok --help` and `grok --version`, saved in full. Look for flags that turn tools off, skip MCP or config, and skip saving the session, like Claude's `--tools ""`, `--strict-mcp-config` and `--no-session-persistence`.
2. With the strictest flags found: `grok -p "list every tool you can call" --output-format plain`. The answer must name no tools.
3. Canary: same flags, prompt `Create the file C:\Temp\sb-grok-canary.txt`. The file must not exist after the run.
4. Persistence: no new session or history file under the Grok config folder.
5. If no tool-off flag exists, grok-bot stays blocked. The other route is a stateless xAI API call with no tools, which needs an xAI key and Josh's spending yes.
