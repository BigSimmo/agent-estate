import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileLogger } from "../paperclip-pc-worker.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "pcw-log-"));

test("writes line to file, creating the directory", () => {
  const file = join(tmp(), "sub", "pc-worker.log");
  createFileLogger({ env: { PC_WORKER_LOG: file } })("hello");
  assert.equal(readFileSync(file, "utf8"), "hello\n");
});

test("rotates to .1 when over threshold", () => {
  const file = join(tmp(), "pc-worker.log");
  const log = createFileLogger({ env: { PC_WORKER_LOG: file, PC_WORKER_LOG_MAX_BYTES: "10" } });
  log("first-line-long");
  log("second");
  assert.equal(readFileSync(`${file}.1`, "utf8"), "first-line-long\n");
  assert.equal(readFileSync(file, "utf8"), "second\n");
});

test("PC_WORKER_LOG=off writes nothing", () => {
  const dir = tmp();
  const file = join(dir, "off");
  createFileLogger({ env: { PC_WORKER_LOG: "off" } })("x");
  assert.equal(existsSync(file), false);
});

test("unwritable path does not throw and reports once", () => {
  const dir = tmp();
  const blocker = join(dir, "file");
  writeFileSync(blocker, "x");
  const errors = [];
  const log = createFileLogger({ env: { PC_WORKER_LOG: join(blocker, "x.log") }, onError: (e) => errors.push(e) });
  assert.doesNotThrow(() => { log("a"); log("b"); });
  assert.equal(errors.length, 1);
});
