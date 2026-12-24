// A26-16: the retry script must act on one named agent only. Reads the source, because
// PowerShell is not available on every host that runs these tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./paperclip-retry-agent.ps1", import.meta.url), "utf8");

test("a missing name, or -AllFailed, stops the script before any key is read or call made", () => {
  const guard = source.search(/if \(\$AllFailed -or \[string\]::IsNullOrWhiteSpace\(\$Agent\)\) \{\s*throw /);
  assert.ok(guard > 0, "no guard");
  assert.ok(guard < source.indexOf("function Get-BoardKey"));
  assert.ok(guard < source.indexOf("Invoke-RestMethod"));
});

test("targets are only agents matching the given name or id", () => {
  assert.match(source, /\$targets = @\(\$agents \| Where-Object \{ \$_\.name -ieq \$Agent -or \$_\.id -eq \$Agent \}\)/);
  assert.doesNotMatch(source, /\$_\.status -in @\('error', 'paused'\)/);
});
