/*
 * SAFARI ONLY: the shared popup (popup/popup.js, byte-identical in all three trees) on Safari.
 * Evaluated against the real popup.html under jsdom with a `browser` that answers like Safari:
 * extension URLs are safari-web-extension://..., and browserAction.getBadgeBackgroundColor
 * answers [255, 0, 0, 255] whatever colour was set (measured on 27.0.1).
 *
 *   B8  opening the popup must not call tabs.query: on a fresh install that call, made only to
 *       find an about:addons tab Safari does not have, raised Safari's per-site prompt for the
 *       tab the popup was opened on;
 *   F3  the status line is taken from the background's status message, never from the badge
 *       colour, which is always red there;
 *   the site-access notice and card show while access is not 'all'; the file:// "Risk" box is
 *       hidden next to a card that says Unavailable.
 *
 * The options page shares the rule: its help text and its UI-surface picker (two small functions,
 * sliced from options.js) are checked at the end.
 *
 * Run with: npm run test:js
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createTestPage } from '../js/dom-ready.mjs';

const POPUP_HTML = readFileSync(new URL('../../extension-safari/popup/popup.html', import.meta.url), 'utf8');
const POPUP_JS = readFileSync(new URL('../../extension-safari/popup/popup.js', import.meta.url), 'utf8');
const OPTIONS_JS = readFileSync(new URL('../../extension-safari/options.js', import.meta.url), 'utf8');
const VERSION_SKEW = readFileSync(new URL('../../extension-safari/version-skew.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
// The popup polls the background on a timer; a window left open keeps the process alive.
const windows = [];
after(() => { for (const w of windows) { try { w.close(); } catch (e) { /* closed */ } } });

async function initPopup({ status, scheme = 'safari-web-extension://TEST-UUID/', hang = false }) {
  const calls = { tabsQuery: 0, badgeColor: 0, tabsUpdate: 0 };
  const { window, pageReady } = createTestPage(POPUP_HTML);
  windows.push(window);
  window.browser = {
    browserAction: {
      getBadgeBackgroundColor: () => { calls.badgeColor++; return Promise.resolve([255, 0, 0, 255]); },
      getTitle: () => Promise.resolve('BrowserPlug: Connecting to ws://localhost:8772…'),
      getBadgeText: () => Promise.resolve('')
    },
    runtime: {
      lastError: null,
      getURL: (p) => scheme + p,
      getManifest: () => ({ version: '1.1.0' }),
      openOptionsPage() {},
      getPlatformInfo: () => Promise.resolve({ os: 'mac', arch: 'arm64' }),
      sendMessage: (msg, cb) => {
        if (hang && msg.action === 'getConnectionStatus') return new Promise(() => {});   // the background has not answered
        const reply = msg.action === 'getConnectionStatus' ? status : { success: false };
        if (typeof cb === 'function') cb(reply);
        return Promise.resolve(reply);
      }
    },
    storage: {
      sync: { get: (d) => Promise.resolve({ ...d }), set: () => Promise.resolve() },
      local: { get: (d) => Promise.resolve(typeof d === 'string' ? {} : { ...d }), set: () => Promise.resolve() }
    },
    extension: { isAllowedFileSchemeAccess: () => Promise.resolve(false) },
    permissions: { contains: () => Promise.resolve(false), request: () => Promise.resolve(false) },
    tabs: {
      query: () => { calls.tabsQuery++; return Promise.resolve([]); },
      update: () => { calls.tabsUpdate++; return Promise.resolve(); },
      create: () => Promise.resolve({})
    }
  };
  window.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => '' });
  window.console = Object.assign(Object.create(window.console), { error() {} });
  window.eval(VERSION_SKEW);
  window.eval(POPUP_JS);
  await pageReady;
  await flush();
  await flush();
  return { window, document: window.document, calls };
}

const HEALTHY = { connected: true, phase: 'connected', serverHealthy: true, retryAttempts: 0, siteAccess: 'all' };

test('B8: opening the popup on Safari never calls tabs.query (it would raise the per-site prompt)', async () => {
  const { calls, document } = await initPopup({ status: HEALTHY });
  assert.equal(calls.tabsQuery, 0);
  for (const id of ['openAddons', 'openAddonsProxy']) {
    const link = document.getElementById(id);
    assert.ok(link.classList.contains('as-text'), id + ' is inert text');
    assert.equal(link.hasAttribute('href'), false);
  }
});

test('B8: clicking the about:addons text on Safari does nothing and calls no tab API', async () => {
  const { calls, document, window } = await initPopup({ status: HEALTHY });
  const link = document.getElementById('openAddons');
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await flush();
  assert.equal(calls.tabsQuery, 0);
  assert.equal(calls.tabsUpdate, 0);
});

test('B8 control: the same popup on a Firefox-shaped extension URL still looks for the about:addons tab', async () => {
  const { calls } = await initPopup({ status: HEALTHY, scheme: 'moz-extension://TEST-UUID/' });
  assert.ok(calls.tabsQuery >= 1, 'the Firefox path is unchanged');
});

test('F3: a healthy connection reads Connected although the badge colour is red, and the colour is not read at all', async () => {
  const { document, calls } = await initPopup({ status: HEALTHY });
  assert.equal(document.getElementById('status').textContent, 'Connected');
  assert.match(document.getElementById('status').className, /\bok\b/);
  assert.equal(calls.badgeColor, 0, 'getBadgeBackgroundColor is not consulted on Safari');
});

test('F3: every other phase is not Connected, whatever the badge says', async () => {
  for (const status of [
    { connected: false, phase: 'connecting', serverHealthy: null },
    { connected: true, phase: 'connected', serverHealthy: false },
    { connected: true, phase: 'connected', serverHealthy: null },
    { connected: false, phase: 'waiting', serverHealthy: null, retryAttempts: 2 },
    {}
  ]) {
    const { document } = await initPopup({ status });
    assert.notEqual(document.getElementById('status').textContent, 'Connected', JSON.stringify(status));
    assert.doesNotMatch(document.getElementById('status').className, /\bok\b/, JSON.stringify(status));
  }
});

// Round 4, item 10a: the first paint has no status message to go on, and Safari's badge colour
// carries nothing, so the line used to be painted red ("failed") for the instant before the
// background answered.
test('first paint: before the background has answered, the line is amber (working on it), never red', async () => {
  const { document } = await initPopup({ status: HEALTHY, hang: true });
  const cls = document.getElementById('status').className;
  assert.match(cls, /\bwarn\b/);
  assert.doesNotMatch(cls, /\b(bad|ok)\b/);
  assert.match(document.getElementById('statusStrip').className, /\bwarn\b/);
});

test('first paint control: a background that says the connection failed is still red', async () => {
  const { document } = await initPopup({ status: { connected: false, phase: 'disconnected', serverHealthy: null } });
  assert.match(document.getElementById('status').className, /\bbad\b/);
});

test('F3: an older server is still a connection that works (the background says so in serverOutdated)', async () => {
  const { document } = await initPopup({ status: { ...HEALTHY, serverOutdated: true, serverVersion: '0.9.0' } });
  assert.equal(document.getElementById('status').textContent, 'Connected');
  assert.equal(document.getElementById('versionNotice').hidden, false);
});

test('the site-access notice and card show while access is none or partial, and hide at all', async () => {
  for (const [access, shown] of [['none', true], ['partial', true], ['all', false], [undefined, false], [null, false]]) {
    const { document } = await initPopup({ status: { ...HEALTHY, siteAccess: access } });
    assert.equal(document.getElementById('siteAccessNotice').hidden, !shown, String(access));
    assert.equal(document.getElementById('siteAccessCard').hidden, !shown, String(access));
  }
  const { document } = await initPopup({ status: { ...HEALTHY, siteAccess: 'none' } });
  assert.match(document.getElementById('siteAccessNotice').textContent, /Always Allow on Every Website/);
});

test('the file:// card says Unavailable and carries neither the Risk box nor how-to-enable steps', async () => {
  const { document } = await initPopup({ status: HEALTHY });
  assert.equal(document.getElementById('fileAccessIndicator').textContent, 'Unavailable');
  for (const id of ['fileAccessRisk', 'fileAccessDesktopHow', 'fileAccessEnableHelp', 'fileAccessChromiumHelp']) {
    assert.equal(document.getElementById(id).hidden, true, id);
  }
});

test('the proxy card is hidden on Safari', async () => {
  const { document } = await initPopup({ status: HEALTHY });
  assert.equal(document.getElementById('proxyAccessIndicator').closest('.card').hidden, true);
});

// ---- the options page --------------------------------------------------------------------------

function sliceFn(src, start) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, start + ' is in options.js');
  return src.slice(a, src.indexOf('\n}\n', a) + 3);
}

test('options: on Safari the closed-roots help says page_eval reads closed roots there too; the picker offers only popup and tab', async () => {
  const dom = new JSDOM(`<body><span id="closedRootsEvalNote">in Firefox that code can read closed roots itself</span>
    <div id="uiSurfaceOptions">
      <label class="surface-card" data-surface="popup"><input type="radio"></label>
      <label class="surface-card" data-surface="detached"><input type="radio"></label>
      <label class="surface-card" data-surface="sidebar"><input type="radio"></label>
      <label class="surface-card" data-surface="tab"><input type="radio"></label></div></body>`);
  const { window } = dom;
  const src = `${sliceFn(OPTIONS_JS, 'async function applyPlatform() {')}
    ${sliceFn(OPTIONS_JS, 'function isSafariBrowser() {')}
    ${sliceFn(OPTIONS_JS, 'function setSurfaceSelection(value) {')}
    return { applyPlatform, setSurfaceSelection };`;
  const make = (getURL) => new window.Function('browser', 'document', src)(
    { runtime: { getPlatformInfo: async () => ({ os: 'mac' }), getURL } }, window.document);
  const m = make(() => 'safari-web-extension://TEST/');
  await m.applyPlatform();
  assert.equal(window.document.body.dataset.browser, 'safari');
  assert.match(window.document.getElementById('closedRootsEvalNote').textContent, /in Firefox and Safari/);
  const selected = () => [...window.document.querySelectorAll('.surface-card.selected')].map((c) => c.dataset.surface);
  m.setSurfaceSelection('sidebar');
  assert.deepEqual(selected(), ['popup'], 'a synced value Safari cannot show reads as the popup');
  m.setSurfaceSelection('detached');
  assert.deepEqual(selected(), ['popup']);
  m.setSurfaceSelection('tab');
  assert.deepEqual(selected(), ['tab']);
  window.close();

  const other = new JSDOM('<body><span id="closedRootsEvalNote">in Firefox that code can read closed roots itself</span><div id="uiSurfaceOptions"><label class="surface-card" data-surface="sidebar"><input type="radio"></label></div></body>').window;
  const ff = new other.Function('browser', 'document', src)(
    { runtime: { getPlatformInfo: async () => ({ os: 'mac' }), getURL: () => 'moz-extension://TEST/' } }, other.document);
  await ff.applyPlatform();
  assert.equal(other.document.body.dataset.browser, undefined);
  assert.equal(other.document.getElementById('closedRootsEvalNote').textContent, 'in Firefox that code can read closed roots itself');
  ff.setSurfaceSelection('sidebar');
  assert.deepEqual([...other.document.querySelectorAll('.surface-card.selected')].map((c) => c.dataset.surface), ['sidebar'], 'Firefox keeps its sidebar');
  other.close();
});
