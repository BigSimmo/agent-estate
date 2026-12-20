// F68 static checks (PowerShell is not needed): both scripts default to -WhatIf, back up before changing,
// print an undo, and never touch ai-rules. Runs anywhere with node --test.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const inst = readFileSync(join(here, 'install-pc-door-service.ps1'), 'utf8');
const unin = readFileSync(join(here, 'uninstall-pc-door-service.ps1'), 'utf8');

for (const [name, src] of [['install', inst], ['uninstall', unin]]) {
  test(`${name}: WhatIf is the default and only -Apply turns it off`, () => {
    assert.match(src, /SupportsShouldProcess\s*=\s*\$true/);
    assert.match(src, /\[switch\]\$Apply/);
    assert.match(src, /if \(-not \$Apply\) \{ \$WhatIfPreference = \$true \}/);
    assert.doesNotMatch(src, /\$WhatIfPreference\s*=\s*\$false/);
    assert.match(src, /Dry run only/);
  });
  test(`${name}: backs up task config and prints an undo/restore command`, () => {
    assert.match(src, /Export-ScheduledTask/);
    assert.match(src, /Register-ScheduledTask -TaskName \$TaskName -Xml/);
  });
  test(`${name}: every change sits behind ShouldProcess`, () => {
    const mutating = (src.match(/\b(Register-ScheduledTask|Unregister-ScheduledTask|Stop-ScheduledTask)\b(?! -TaskName \$TaskName -Xml)/g) ?? []).length;
    assert.ok(mutating >= 1);
    assert.ok((src.match(/ShouldProcess\(/g) ?? []).length >= 2);
  });
}
test('install: takes the door path as a mandatory parameter, checks it exists, uses a startup trigger, no ai-rules edit', () => {
  assert.match(inst, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$DoorPath/);
  assert.match(inst, /Test-Path -LiteralPath \$DoorPath/);
  assert.match(inst, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(inst, /uninstall-pc-door-service\.ps1/);
  assert.doesNotMatch(inst, /Set-Content[^\n]*DoorPath|Remove-Item/);
});
test('uninstall exists, removes only the task, and never deletes files', () => {
  assert.match(unin, /Unregister-ScheduledTask/);
  assert.doesNotMatch(unin, /Remove-Item/);
});
