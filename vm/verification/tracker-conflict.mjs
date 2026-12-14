// Node 24+. Test only the proposed mapper, with no server or database imports.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import assert from 'node:assert/strict';
const source = readFileSync(process.argv[2], 'utf8');
const block = source.match(/function isTrackerHoldConflict\(value: unknown\): boolean \{[\s\S]*?\n\}/)?.[0];
assert.ok(block, 'missing tracker conflict classifier');
const matches = Function(`${stripTypeScriptTypes(block)};return isTrackerHoldConflict;`)();
const error = { code: '23514', message: 'tracking-only issue cannot run, change owner or close', where: 'PL/pgSQL function paperclip_tracker_hold() line 20 at RAISE' };
assert.equal(matches(error), true);
assert.equal(matches({cause:{cause:error}}), true);
const loop = {}; loop.cause = loop;
for (const other of [null, '23514', loop, {...error, code:'23505'}, {...error, where:undefined}, {...error, where:'other_paperclip_tracker_hold()'}, {...error, message:'unrelated'}, {...error, message:'tracking-only release requires separate authorization'}]) assert.equal(matches(other),false);
const branch = source.slice(source.indexOf('export function errorHandler('), source.indexOf('  const err = clientToolGatewayErrorAsHttpError(thrown);'));
assert.ok(branch.includes('isTrackerHoldConflict(thrown)'));
const invoke = Function('isTrackerHoldConflict', `${stripTypeScriptTypes(branch.replace('export ', '') + '}')} ;return errorHandler;`)(matches);
for (const [method, originalUrl, headersSent, thrown, expected] of [
  ['PATCH', '/api/issues/fixture', false, {cause:error}, 409],
  ['PATCH', '/api/issues/fixture?q=1', false, error, 409],
  ['PATCH', '/api/issues/fixture/', false, error, 409],
  ['PATCH', '/api/issues/fixture/?q=1', false, error, 409],
  ['PATCH', '/api/issues/fixture/comments', false, error, null],
  ['PATCH', '/api/issues/fixture/comments/?q=1', false, error, null],
  ['PATCH', '/api/issues/fixture//?q=1', false, error, null],
  ['PATCH', '/api/issues/?q=1', false, error, null],
  ['GET', '/api/issues/fixture', false, error, null],
  ['PATCH', '/api/issues/fixture', true, error, null],
  ['PATCH', '/api/issues/fixture', false, new Error('unrelated'), null],
]) {
  let code = null, body;
  invoke(thrown, {method, originalUrl}, {headersSent, status(n) {code=n; return this;}, json(value) { body=value; }});
  assert.equal(code, expected, `${method} ${originalUrl} (headersSent=${headersSent})`);
  if (expected) assert.equal(body.code, 'tracking_only'); else assert.equal(body, undefined);
}
console.log('PASS: issue PATCH hold conflicts map to 409 with or without a trailing slash or query; subpaths, double slashes and other errors excluded');
