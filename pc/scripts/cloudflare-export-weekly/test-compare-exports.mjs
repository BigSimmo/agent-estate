import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compareExports, reportDifferences } from "./compare-exports.mjs";

const program = (over) => ({ where: "hub", label: "program settings", readable: true, data: { bindings: [], timers: [], ...over } });
const BASE = {
  "dns.json": [{ name: "a.example.com", type: "A", content: "192.0.2.1" }],
  "access.json": [{ name: "Hub", policies: [{ name: "p", mark: "m1" }] }],
  "workers.json": [{ name: "hub", routes: [] }], "r2.json": [{ name: "store" }], "zones.json": [{ name: "example.com" }],
  "protection.json": [{ where: "example.com", label: "firewall rules", readable: true, data: [{ action: "block" }] }, program()],
};
const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "cfc-"));
function save(dir, name, changes = {}, code = "v1") {
  const out = path.join(dir, name);
  fs.mkdirSync(path.join(out, "workers", "Acct"), { recursive: true });
  fs.writeFileSync(path.join(out, "workers", "Acct", "hub.js"), code);
  for (const [f, data] of Object.entries({ ...BASE, ...changes })) if (data) fs.writeFileSync(path.join(out, f), JSON.stringify(data));
  return out;
}
const diff = (before, after, code) => { const d = root(); return compareExports(save(d, "a", before), save(d, "b", after, code)); };

test("the same settings give no differences", () => assert.deepEqual(diff({}, {}), { protection: [], routine: [], unread: [] }));

test("a new program version is routine, not a protection change", () => {
  assert.deepEqual(diff({}, {}, "v2"), { protection: [], routine: ["New version of program hub"], unread: [] });
});

test("address, sign-in, firewall and program setting changes are all raised", () => {
  const d = diff({}, {
    "dns.json": [{ ...BASE["dns.json"][0], content: "192.0.2.9" }, { name: "new.example.com", type: "A" }],
    "access.json": [{ name: "Hub", policies: [{ name: "p", mark: "m2" }] }],
    "protection.json": [{ ...BASE["protection.json"][0], data: [] }, program({ bindings: ["kv: X"] })],
  });
  assert.deepEqual(d.protection, ["Changed: sign-in rules for Hub", "Changed: the firewall rules for example.com",
    "Changed: the program settings for hub", "Changed: web address a.example.com (A)", "New: web address new.example.com (A)"]);
});

test("a list that could not be read is reported as unknown, never as removed or changed", () => {
  const blind = { "protection.json": [{ where: "example.com", label: "firewall rules", readable: false, data: null }, program()] };
  assert.deepEqual(diff({}, blind), { protection: [], routine: [], unread: ["firewall rules for example.com"] });
  assert.deepEqual(diff(blind, {}), { protection: ["Check once, it could not be read last time: the firewall rules for example.com"], routine: [], unread: [] });
});

test("the first run against an older export raises nothing false", () => {
  const old = { "protection.json": null, "access.json": [{ name: "Hub", policies: [{ name: "p" }] }] };
  assert.deepEqual(diff(old, {}).protection, []);
});

test("a removed program is listed once", () => {
  assert.deepEqual(diff({}, { "workers.json": [], "protection.json": [BASE["protection.json"][0]] }).protection, ["Removed: program hub"]);
});

test("a missing core list is an error, not 'no change'", () => assert.throws(() => diff({}, { "dns.json": null }), /dns\.json/));

const ENV = { CLOUDFLARE_CHANGES_URL: "https://hub.example.com/in", CLOUDFLARE_CHANGES_TOKEN: "tok" };
test("agents get one task with a count only; quiet when nothing about protection changed", async () => {
  const d = root(), calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response("{}"); };
  save(d, "20270101-1000"); save(d, "20270108-1000"); save(d, "20270115-1000", { "dns.json": [] }, "v2");
  assert.match(await reportDifferences(d, "20270101-1000", { env: ENV, fetchImpl }), /no earlier export/);
  assert.match(await reportDifferences(d, "20270108-1000", { env: ENV, fetchImpl }), /protection=0/);
  assert.equal(calls.length, 0);
  assert.match(await reportDifferences(d, "20270115-1000", { env: ENV, fetchImpl }), /20270108-1000 protection=1 routine=1 unread=0 sent=yes/);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].init.body.includes("a.example.com"));
  assert.match(fs.readFileSync(path.join(d, "20270115-1000", "CHANGES.md"), "utf8"), /Removed: web address a\.example\.com/);
});

test("no address set, or a refused or failed send, still leaves the written list", async () => {
  const d = root();
  save(d, "20270101-1000"); save(d, "20270108-1000", { "dns.json": [] });
  const go = (o) => reportDifferences(d, "20270108-1000", o);
  assert.match(await go({ env: {} }), /sent=off/);
  assert.match(await go({ env: ENV, fetchImpl: async () => new Response("", { status: 503 }) }), /sent=HTTP 503/);
  assert.match(await go({ env: ENV, fetchImpl: async () => { throw new TypeError("tok"); } }), /sent=failed \(TypeError\)$/);
  assert.ok(fs.existsSync(path.join(d, "20270108-1000", "CHANGES.md")));
});
