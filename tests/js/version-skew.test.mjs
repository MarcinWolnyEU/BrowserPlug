/*
 * Unit tests for extension-gecko/version-skew.js: is the server older than this extension?
 *
 * The file mirrors parse_version / compare_versions in server/reporting/version_check.py,
 * so the toolbar badge and the server's own version_warning agree about which build is
 * newer. The table below holds the cases that file's tests pin, read the same way.
 * Shared file, byte-identical in both trees: one run covers both.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SRC = fs.readFileSync(
  new URL('../../extension-gecko/version-skew.js', import.meta.url), 'utf-8');

// The file is an IIFE that registers on globalThis; a fake global keeps each run private.
function load() {
  // eslint-disable-next-line no-new-func
  return new Function('globalThis', `${SRC}\nreturn globalThis.browserplugVersionSkew;`)({});
}

const skew = load();

test('parseVersion reads dotted numbers, a leading v and a trailing tag', () => {
  assert.deepEqual(skew.parseVersion('1.7.5'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('v1.7.5'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('V1.7.5'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion(' 1.7.5 '), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('1.7.5-beta'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('1.7.5b'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('1.7.5-rc.1'), [1, 7, 5]);
  assert.deepEqual(skew.parseVersion('1.10'), [1, 10]);
  assert.deepEqual(skew.parseVersion('2'), [2]);
});

test('parseVersion is null for anything it cannot read', () => {
  for (const v of [null, undefined, '', '  ', 'v', 'abc', '.', '-1', 17, {}, [], true]) {
    assert.equal(skew.parseVersion(v), null, `parseVersion(${JSON.stringify(v)})`);
  }
});

test('compareVersions: equal, older, newer', () => {
  assert.equal(skew.compareVersions('1.7.5', '1.7.5'), 0);
  assert.equal(skew.compareVersions('1.7.4', '1.7.5'), -1);
  assert.equal(skew.compareVersions('1.7.6', '1.7.5'), 1);
  assert.equal(skew.compareVersions('1.8.0', '1.7.99'), 1);
  assert.equal(skew.compareVersions('2.0.0', '1.99.99'), 1);
});

test('compareVersions compares numbers, not strings', () => {
  assert.equal(skew.compareVersions('1.9.0', '1.10.0'), -1);
  assert.equal(skew.compareVersions('1.7.31', '1.7.4'), 1);
});

test('compareVersions: a missing trailing part counts as zero', () => {
  assert.equal(skew.compareVersions('1.7', '1.7.0'), 0);
  assert.equal(skew.compareVersions('1.7', '1.7.1'), -1);
  assert.equal(skew.compareVersions('1.7.1', '1.7'), 1);
});

test('compareVersions ignores the "v" prefix and does not order pre-release tags', () => {
  assert.equal(skew.compareVersions('v1.7.5', '1.7.5'), 0);
  assert.equal(skew.compareVersions('1.7.5-beta', '1.7.5'), 0);
  assert.equal(skew.compareVersions('1.7.4-rc.1', '1.7.5'), -1);
});

test('compareVersions is null when either side is unreadable', () => {
  assert.equal(skew.compareVersions('garbage', '1.7.5'), null);
  assert.equal(skew.compareVersions('1.7.5', 'garbage'), null);
  assert.equal(skew.compareVersions(null, undefined), null);
});

test('serverIsOlder is true only when both read and the server is lower', () => {
  assert.equal(skew.serverIsOlder('1.8.0', '1.7.9'), true);
  assert.equal(skew.serverIsOlder('v1.8.0', 'v1.7.9'), true);
  assert.equal(skew.serverIsOlder('1.8.0', '1.8.0'), false, 'equal is not older');
  assert.equal(skew.serverIsOlder('1.8.0', '1.8.1'), false, 'a NEWER server is the other skew');
  assert.equal(skew.serverIsOlder('1.8.0', '1.8.0-beta'), false, 'a tag is not an ordering');
});

test('serverIsOlder never guesses: an unknown or unreadable version is not older', () => {
  for (const server of [null, undefined, '', 'unknown', 18]) {
    assert.equal(skew.serverIsOlder('1.8.0', server), false, `server ${JSON.stringify(server)}`);
  }
  assert.equal(skew.serverIsOlder(null, '1.7.0'), false);
  assert.equal(skew.serverIsOlder('garbage', '1.7.0'), false);
});

test('the update guide URL points at docs/update.md on the main branch', () => {
  assert.equal(skew.UPDATE_DOC_URL,
    'https://github.com/MarcinWolnyEU/browserplug/blob/main/docs/update.md');
});

test('the update guide URL names a file that exists in this repo', () => {
  // The URL links `main`, so a rename or move of the guide would leave the extension
  // pointing at a 404 for everyone. Resolve the path after /blob/main/ against the repo.
  const prefix = 'https://github.com/MarcinWolnyEU/browserplug/blob/main/';
  assert.ok(skew.UPDATE_DOC_URL.startsWith(prefix), 'the URL is a blob link on main');
  const rel = skew.UPDATE_DOC_URL.slice(prefix.length);
  assert.match(rel, /^[\w./-]+$/, 'a plain repo-relative path');
  const root = new URL('../../', import.meta.url);
  const target = new URL(rel, root);
  assert.ok(target.href.startsWith(root.href), 'the path stays inside the repo');
  assert.ok(fs.existsSync(target) && fs.statSync(target).isFile(), `${rel} exists in the repo`);
});
