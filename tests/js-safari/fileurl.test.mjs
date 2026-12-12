/*
 * SAFARI TWIN of tests/js/fileurl.test.mjs: a file:// open/navigate refusal that reports what
 * ACTUALLY happened, in extension-safari/background.js (fileUrlRefusal).
 *
 * What carries over: the refusal QUERIES the tab list and reports the outcome it finds (a tab
 * was created anyway, or none was) instead of asserting one, names the file without its query,
 * keeps the caller's verb, and gives the right keystroke (Cmd+O on a Mac). What does not:
 * gecko ends with a user-grantable READ permission and the path to its switch. Safari has
 * neither: extension.isAllowedFileSchemeAccess() is false for every Safari web extension, so
 * the message says file:// pages cannot be read at all, that screenshots and the request log
 * still work, and that the way out is to serve the file over http://localhost. It must never
 * send the agent hunting for a setting.
 *
 * Sliced out of background.js by anchor and driven with stubs.
 * Run with: npm run test:js
 */
import { SAFARI_PRELUDE } from './harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const BG_SRC = fs.readFileSync(
  new URL('../../extension-safari/background.js', import.meta.url), 'utf-8');

const FILE = 'file:///C:/dr/browserplug/tests/fixtures/titled.html';

function loadRefusal() {
  const start = BG_SRC.indexOf('// ---- file:// open/navigate refusal');
  const end = BG_SRC.indexOf('async function handleTabsAction(', start);
  assert.ok(start >= 0 && end > start, 'file:// refusal block not found in background.js');
  const block = BG_SRC.slice(start, end);

  // eslint-disable-next-line no-new-func
  const factory = new Function(`
    ${SAFARI_PRELUDE}
    let tabs = [];
    let queryThrows = false;
    const browser = { tabs: { query: async () => {
      if (queryThrows) throw new Error('tabs.query unavailable');
      return tabs;
    } } };
    ${block}

    return { fileUrlRefusal,
             setTabs: (t) => { tabs = t; },
             breakQuery: () => { queryThrows = true; },
             setOs: (os) => { browser.runtime = { getPlatformInfo: async () => ({ os, arch: 'arm64' }) }; },
             breakOs: () => { browser.runtime = { getPlatformInfo: async () => { throw new Error('no platform'); } }; } };
  `);
  return factory();
}

test('a non-file URL is not this branch\'s business — the generic error stands', async () => {
  const m = loadRefusal();
  for (const u of ['https://allegro.pl/', 'about:blank', '', null, undefined, 'notfile:///x']) {
    assert.equal(await m.fileUrlRefusal(u, 'open a tab on', 'boom'), null,
      `${JSON.stringify(u)} must fall through to the ordinary API error`);
  }
});

test('NO tab created: it says so, and names what the user has to do instead', async () => {
  const m = loadRefusal();
  m.setTabs([{ id: 3, url: 'https://example.org/', title: 'Example' }]);
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL: ' + FILE);

  assert.match(msg, /NO tab was created and nothing was navigated/);
  assert.match(msg, /exactly where it was/, 'the targeted tab is unchanged — say it');
  assert.match(msg, /Ctrl\+O/, 'the ONE thing that actually works');
  assert.match(msg, /platform rule, NOT a BrowserPlug setting/,
    'and it must not be confused with the file-access permission');
  assert.ok(msg.includes(FILE), 'names the file it refused');
  assert.match(msg, /Illegal URL/, 'the raw platform words survive, they are the ground truth');
});

test('NO tab created on a Mac: the keystroke is Cmd+O, not Ctrl+O', async () => {
  const m = loadRefusal();
  m.setOs('mac');
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');
  assert.match(msg, /by hand \(Cmd\+O, or drag/);
  assert.doesNotMatch(msg, /Ctrl\+O/);
});

test('NO tab created: Windows, Linux and an unreadable platform keep Ctrl+O', async () => {
  for (const os of ['win', 'linux', 'cros', 'openbsd', 'android']) {
    const m = loadRefusal();
    m.setOs(os);
    assert.match(await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL'), /by hand \(Ctrl\+O, or drag/, os);
  }
  const m = loadRefusal();
  m.breakOs();
  assert.match(await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL'), /by hand \(Ctrl\+O, or drag/,
    'a failed platform probe must not cost the caller the refusal');
});

test('a tab DID appear: the refusal is called partial and the tab id is handed over', async () => {
  // The five-call workaround seen in the wild: the file had already opened. The message has
  // to end that hunt on the first call.
  const m = loadRefusal();
  m.setTabs([{ id: 489, url: FILE + '?v=1', title: 'BrowserPlug Titled Page' }]);
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');

  assert.match(msg, /A TAB IS NEVERTHELESS OPEN ON THAT FILE: tab 489/);
  assert.match(msg, /BrowserPlug Titled Page/);
  assert.match(msg, /refusal was PARTIAL/);
  assert.match(msg, /tab_id=489/, 'the next call, spelled out');
  assert.match(msg, /Do not retry and do not work around it/);
  assert.doesNotMatch(msg, /NO tab was created/, 'the two outcomes must never both be claimed');
});

test('the tab match ignores query and hash on BOTH sides', async () => {
  const m = loadRefusal();
  m.setTabs([{ id: 12, url: FILE, title: 'T' }]);
  const msg = await m.fileUrlRefusal(FILE + '#section', 'navigate a tab to', 'Illegal URL');
  assert.match(msg, /tab 12/);
});

test('an unrelated file:// tab is not mistaken for the one we asked for', async () => {
  const m = loadRefusal();
  m.setTabs([{ id: 5, url: 'file:///C:/other/report.html', title: 'Other' }]);
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');
  assert.match(msg, /NO tab was created/);
});

test('a tabs.query that throws degrades to the no-claim wording, never to a crash', async () => {
  // A probe that cannot answer must not replace a real platform error with a worse one.
  const m = loadRefusal();
  m.breakQuery();
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');
  assert.match(msg, /NO tab was created/);
  assert.match(msg, /serve it over http:\/\/localhost/);
});

test('Safari gives no read access to file:// pages, and the message says so whatever a tab list shows', async () => {
  for (const tabs of [[], [{ id: 8, url: FILE, title: 'T' }]]) {
    const m = loadRefusal();
    m.setTabs(tabs);
    const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');
    assert.match(msg, /Safari also gives web extensions no access to file:\/\/ pages/);
    assert.match(msg, /page_read \/ page_snapshot \/ page_act \/ page_eval/, 'names what cannot work');
    assert.match(msg, /page_screenshot and requests still work/, 'and what still does');
  }
});

test('there is no setting to name: no toggle, no "grantable", no about:addons path', async () => {
  const m = loadRefusal();
  const msg = await m.fileUrlRefusal(FILE, 'open a tab on', 'Illegal URL');
  assert.doesNotMatch(msg, /about:addons|user-grantable|currently (OFF|GRANTED)|extension_file_access/);
  assert.match(msg, /NOT a BrowserPlug setting/);
});

test('the verb is the caller\'s, so open and navigate read as different actions', async () => {
  const m = loadRefusal();
  assert.match(await m.fileUrlRefusal(FILE, 'open a tab on', 'x'), /refused to open a tab on/);
  assert.match(await m.fileUrlRefusal(FILE, 'navigate a tab to', 'x'), /refused to navigate a tab to/);
});
