import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

function checkExclusions(text, tracked) {
  const section = text.split(/^## Import exclusions\s*$/m)[1]?.split(/^## /m)[0];
  assert.notEqual(section, undefined, "Missing import exclusions");
  const listed = [...section.matchAll(/^- `([^`\n]+)`\s*$/gm)].map(match => match[1]);
  assert.ok(listed.length, "No import exclusions parsed");
  for (const file of listed) {
    assert.ok(!tracked.has(file), "A documented exclusion is tracked. Review the import and README.");
  }
}

test("import exclusions agree with the Git index", () => {
  const cwd = new URL(".", import.meta.url);
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" });
  checkExclusions(readFileSync(new URL("README.md", cwd), "utf8"), new Set(tracked.split("\0")));
});

test("a newly tracked exclusion is flagged without printing private paths", () => {
  const text = "## Import exclusions\r\n- `fixture/file.mjs`\r\n## History\r\n- `other.mjs`";
  checkExclusions(text, new Set(["other.mjs"]));
  assert.throws(() => checkExclusions(text, new Set(["fixture/file.mjs"])),
    error => /documented exclusion/.test(error.message) && !error.message.includes("fixture/"));
  assert.throws(() => checkExclusions("## Import exclusions\n", new Set()), /No import exclusions/);
});
