/*
 * SAFARI ONLY: the background page boots on Safari's API surface.
 *
 * An unguarded top-level `x.onY.addListener(...)` on a namespace Safari does not have throws,
 * and a classic script that throws at the top level stops there: every const after it stays in
 * the temporal dead zone and the extension is dead with nothing on screen. The gecko tree gets
 * away with `browser.proxy.onRequest.addListener(...)` and `browser.sidebarAction` because
 * Firefox has them; Safari has neither. This test evaluates manifest.json's background.scripts
 * in order, in one vm context (what a persistent background page does), against a `browser`
 * that has ONLY the namespaces and events Safari's MV2 has (harness.makeSafariBrowser), and
 * fails on any top-level exception.
 *
 * The second half is the fail-closed contract: with config.js missing, background.js refuses to
 * start, opens no socket and registers no listener, so a test build whose bake failed can never
 * fall back to the developer's live :8772. With config.js present the same boot DOES open a
 * socket (the positive control), on the baked port when there is one.
 *
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePage, makeSafariBrowser, makeEvent, readSafari, settle } from './harness.mjs';

const MANIFEST_SRC = fs.readFileSync(new URL('../../extension-safari/manifest.json', import.meta.url), 'utf-8');
const MANIFEST = JSON.parse(MANIFEST_SRC);
const SCRIPTS = MANIFEST.background.scripts;

// Namespaces Safari lacks, by name: the stub must not have them.
const ABSENT = ['scripting', 'action', 'proxy', 'sidebarAction', 'sidePanel', 'offscreen', 'userScripts',
  'history', 'theme', 'contentScripts', 'menus'];
const ABSENT_NAV_EVENTS = ['onHistoryStateUpdated', 'onReferenceFragmentUpdated',
  'onCreatedNavigationTarget', 'onTabReplaced'];

/*
 * Evaluates the scripts in order. Returns what a boot leaves behind: the page, the error each
 * script threw at its top level (by file), and every listener registered. A script that throws
 * stops that script only, as in a browser, so later scripts still run and the list shows all.
 */
function boot({ scripts = SCRIPTS, sources = {}, browser = makeSafariBrowser(), page } = {}) {
  page = page || makePage({ browser });
  const threw = [];
  for (const rel of scripts) {
    const src = rel in sources ? sources[rel] : readSafari(rel);
    try {
      page.run(src, rel);
    } catch (e) {
      threw.push({ file: rel, error: e });
    }
  }
  return { page, browser: page.browser, threw };
}

function listenerCount(browser) {
  let n = 0;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o.listeners)) { n += o.listeners.length; return; }
    for (const v of Object.values(o)) if (v && typeof v === 'object' && v !== o) walk(v);
  };
  walk(browser);
  return n;
}

test('the stand-in really lacks what Safari lacks (a positive control for the test below)', () => {
  const browser = makeSafariBrowser();
  for (const name of ABSENT) assert.equal(browser[name], undefined, `browser.${name}`);
  for (const name of ABSENT_NAV_EVENTS) assert.equal(browser.webNavigation[name], undefined, `webNavigation.${name}`);
  assert.throws(() => browser.proxy.onRequest.addListener(() => {}), TypeError, 'an unguarded proxy listener dies');
  assert.throws(() => browser.webNavigation.onHistoryStateUpdated.addListener(() => {}), TypeError);
  for (const name of ['tabs', 'windows', 'runtime', 'storage', 'alarms', 'webRequest', 'webNavigation',
    'contextMenus', 'browserAction', 'permissions', 'i18n', 'extension', 'dom', 'cookies']) {
    assert.ok(browser[name], `browser.${name} is present`);
  }
});

test('manifest background.scripts boot without a top-level exception on Safari\'s API surface', () => {
  assert.ok(SCRIPTS.length >= 15, `only ${SCRIPTS.length} scripts listed: the manifest read is wrong`);
  const { threw } = boot();
  assert.deepEqual(threw.map((t) => `${t.file}: ${t.error && t.error.message}`), [],
    'a script threw at its top level: in Safari that script, and every const after the throw, is dead');
});

test('booting registers the listeners the page lives on, and none on an event Safari lacks', () => {
  const { browser, threw } = boot();
  assert.deepEqual(threw, []);
  for (const [ns, ev] of [['runtime', 'onMessage'], ['tabs', 'onRemoved'], ['tabs', 'onUpdated'],
    ['tabs', 'onActivated'], ['webRequest', 'onBeforeRequest'], ['webRequest', 'onCompleted'],
    ['webNavigation', 'onCommitted'], ['webNavigation', 'onCompleted'], ['storage', 'onChanged'],
    ['permissions', 'onAdded'], ['permissions', 'onRemoved'], ['webRequest', 'onErrorOccurred']]) {
    assert.ok(browser[ns][ev].listeners.length > 0, `${ns}.${ev} has a listener`);
  }
  // The last statement of background.js is the viewport harness's tabs.onRemoved listener: the
  // boot ran to the end of the file when all four are there (site-access.js adds none; the
  // viewport request listeners are added only while a harness exists, see syncViewportWatch).
  assert.equal(browser.tabs.onRemoved.listeners.length, 4, 'tabs.onRemoved listeners');
  assert.equal(browser.webRequest.onHeadersReceived.listeners.length, 0, 'the harness request listeners wait for a harness');
});

test('control: a top-level throw in any script is reported, so the boot test can fail', () => {
  const { threw } = boot({ sources: { 'toolbar-icon.js': 'throw new Error("injected top-level failure")' } });
  assert.equal(threw.length, 1);
  assert.equal(threw[0].file, 'toolbar-icon.js');
  assert.match(threw[0].error.message, /injected top-level failure/);
});

test('an unguarded optional namespace is caught: a proxy listener added to background.js would fail the boot', () => {
  const src = readSafari('background.js') + '\nbrowser.proxy.onRequest.addListener(() => {}, { urls: ["<all_urls>"] });\n';
  const { threw } = boot({ sources: { 'background.js': src } });
  assert.equal(threw.length, 1);
  assert.equal(threw[0].file, 'background.js');
  assert.ok(threw[0].error instanceof TypeError || /undefined|Cannot read/.test(String(threw[0].error.message)));
});

// ---- fail closed -------------------------------------------------------------

test('config.js missing: background.js refuses to start, opens no socket and registers no listener', async () => {
  const without = SCRIPTS.filter((s) => s !== 'config.js');
  const probe = makeSafariBrowser();
  const { page, threw } = boot({ scripts: without, browser: probe });
  await settle();
  const bg = threw.find((t) => t.file === 'background.js');
  assert.ok(bg, 'background.js threw');
  assert.match(bg.error.message, /config\.js did not load; refusing to start \(fail closed\)/);
  assert.deepEqual(threw.filter((t) => t.file !== 'background.js'), [], 'nothing else is affected');
  page.clock.tick(120000);
  await settle();
  assert.equal(page.sockets.length, 0, 'no WebSocket was constructed, not even after the retry timers');
  // Everything background.js registers is behind that check: the page's own listeners.
  for (const [ns, ev] of [['runtime', 'onMessage'], ['webRequest', 'onBeforeRequest'], ['tabs', 'onUpdated'],
    ['webNavigation', 'onCommitted'], ['tabs', 'onRemoved']]) {
    assert.equal(probe[ns][ev].listeners.length, 0, `${ns}.${ev} stayed empty`);
  }
});

test('config.js present (release value): the same boot opens a WebSocket to the default port', async () => {
  const { page, threw } = boot();
  await settle();
  page.clock.tick(5000);
  await settle();
  assert.deepEqual(threw, []);
  assert.ok(page.sockets.length >= 1, 'a socket is opened: the missing-config test above is not passing for another reason');
  assert.equal(page.sockets[0].url, 'ws://localhost:8772', 'release build: the standard server port');
});

test('a baked config.js sends the page to the test port only, never to 8772', async () => {
  const baked = 'const BUILD_CONFIG = { wsPort: 45123, wsHost: "localhost", testMode: true, storageSeed: { mcpPort: 45124 } };';
  const { page, threw, browser } = boot({ sources: { 'config.js': baked } });
  await settle();
  page.clock.tick(120000);
  await settle();
  assert.deepEqual(threw, []);
  assert.ok(page.sockets.length >= 1);
  assert.ok(page.sockets.every((s) => s.url === 'ws://localhost:45123'),
    `every socket targets the test port: ${page.sockets.map((s) => s.url)}`);
  const seeded = await browser.storage.sync.get(['mcpPort']);
  assert.equal(seeded.mcpPort, 45124, 'the harness seed reaches storage.sync');
});

test('release config.js is the null value the build refuses to pack anything else for', () => {
  assert.match(readSafari('config.js'), /^const BUILD_CONFIG = null;$/m);
});

// Safari 27.0.1 decodes the scripts of the generated background page with the system's legacy
// encoding, not UTF-8 (document.characterSet read "ISO-8859-2" on a Polish Mac), so a literal
// "…" reached the toolbar and the popup as "â€¦" ("Connecting to ws://localhost:nullâ€¦"). Any
// character a user or an agent can see has to be written as an escape (\u2026). Comments and
// console lines are only for a developer and are left alone.
test('the background scripts carry no non-ASCII character outside comments and console lines', () => {
  const offenders = [];
  for (const file of SCRIPTS) {
    readSafari(file).split('\n').forEach((line, i) => {
      const s = line.trim();
      if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || /^console\.(log|info|warn|error|debug)\(/.test(s)) return;
      const code = line.replace(/\s\/\/\s.*$/, '');
      if (/[^\x00-\x7f]/.test(code)) offenders.push(file + ':' + (i + 1) + ': ' + s.slice(0, 100));
    });
  }
  assert.deepEqual(offenders, []);
});
