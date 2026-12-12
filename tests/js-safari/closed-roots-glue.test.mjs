/*
 * SAFARI TWIN of tests/js/closed-roots-glue.test.mjs, pointed at extension-safari/.
 * runAutomation differs: Safari injects automation.js as a FILE first, then sends the invoke string, so the transport stub records only the string and the arming slice needs the TAB_NAV map declared below it.
 * SAFARI_PRELUDE (harness.mjs) declares, as pass-throughs to the stub `browser` each factory
 * already builds, the helpers background.js defines ABOVE the sliced code (SITE, siteGuard,
 * queryTabs, getTab, execInTab, listen): this file proves the ported glue, and the Safari
 * layers have their own tests (site-access, inject, boot).
 *
 * The original header follows.
 *
 * The GLUE between the closed-shadow-roots switch (closed-roots.js, Options > Advanced) and the
 * automation toolkit, in extension-safari/background.js: the reader that is built over
 * storage.local, and runAutomation, which hands what it says to the toolkit with every call.
 *
 * tests/js/closed-roots.test.mjs proves the module, shadow.test.mjs proves what the toolkit
 * does with the switch. This proves the two are still CONNECTED: delete the
 * readClosedRoots() call from runAutomation, or the createReader line, and each of those stays
 * green while the tests below go red. A switch that never reaches the page would read as
 * "off" forever, or worse, the user's "off" would not be what the page was told.
 * Run with: npm run test:js
 */
import { SAFARI_PRELUDE } from './harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../../extension-safari/closed-roots.js';

const BG_SRC = fs.readFileSync(
  new URL('../../extension-safari/background.js', import.meta.url), 'utf8');
const KEY = 'readClosedShadowRoots';

// A storage.local that can be changed and fails on demand, with its onChanged.
function fakeBrowser(initial = {}) {
  const local = { ...initial };
  const listeners = [];
  const state = { failGet: false };
  const browser = {
    storage: {
      local: { async get(d) { if (state.failGet) throw new Error('unavailable'); return { ...d, ...local }; } },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };
  const set = (value) => {
    const oldValue = local[KEY];
    if (value === undefined) delete local[KEY]; else local[KEY] = value;
    listeners.forEach((fn) => fn({ [KEY]: { oldValue, newValue: value } }, 'local'));
  };
  return { browser, set, state };
}

function glueSlice() {
  const start = BG_SRC.indexOf('// ---- closed shadow roots (Options > Advanced');
  const end = BG_SRC.indexOf('// ---- body censorship glue', start);
  assert.ok(start >= 0 && end > start, 'the closed-roots glue block moved in background.js');
  return BG_SRC.slice(start, end);
}
function armingSlice() {
  const start = BG_SRC.indexOf('// ---- snapshot ref staleness (documentId)');
  const end = BG_SRC.indexOf('// ---- end automation invoke path', start);
  assert.ok(start >= 0 && end > start, 'the arming slice anchors moved');
  return BG_SRC.slice(start, end);
}

// The real glue and the real runAutomation, with only the injection transport faked.
function load(initial) {
  const fb = fakeBrowser(initial);
  const calls = [];
  // eslint-disable-next-line no-new-func
  const mod = new Function('browser', '__calls', `
    ${SAFARI_PRELUDE}
    let CONTENT_DOC_ID_SUPPORT = null;
    // On Safari the arming slice also holds tabLastEventMs, which reads this (declared lower down).
    const TAB_NAV = new Map();
    const getAutomationSrc = async () => 'AUTOSRC';
    // Safari injects automation.js as a file first, then the invoke string: only the string
    // carries the switch, so only it is recorded.
    const executeScriptWithRetry = async (tabId, details) => {
      if (details.file) return [null];
      __calls.push({ tabId, code: details.code });
      return [{ nodesAtStart: 1, nodesAtEnd: 1 }];
    };
    ${glueSlice()}
    ${armingSlice()}
    return { runAutomation, readClosedRoots };
  `)(fb.browser, calls);
  return { ...mod, ...fb, calls };
}
const envOf = (call) => JSON.parse(call.code.slice(call.code.lastIndexOf(', {') + 2, call.code.lastIndexOf(') : null;')));

test('a call carries the switch to the toolkit as the third argument, off by default', async () => {
  const m = load();
  await m.runAutomation(1, 'snapshot', {});
  assert.match(m.calls[0].code, /\.invoke\("snapshot", \{\}, \{"readClosedRoots":false\}\) : null;$/);
  assert.deepEqual(envOf(m.calls[0]), { readClosedRoots: false });
});

test('on in storage.local is on in the call, and a change in Options applies to the next call', async () => {
  const m = load({ [KEY]: true });
  await m.runAutomation(1, 'click', { target: 'Pay' });
  assert.deepEqual(envOf(m.calls.at(-1)), { readClosedRoots: true });
  m.set(false);
  await m.runAutomation(1, 'click', { target: 'Pay' });
  assert.deepEqual(envOf(m.calls.at(-1)), { readClosedRoots: false }, 'no reload between the two');
  m.set(true);
  await m.runAutomation(1, 'click', { target: 'Pay' });
  assert.deepEqual(envOf(m.calls.at(-1)), { readClosedRoots: true });
});

test('a storage that cannot be read means off, and a value that is not true means off', async () => {
  const bad = load({ [KEY]: 'true' });
  await bad.runAutomation(1, 'snapshot', {});
  assert.deepEqual(envOf(bad.calls[0]), { readClosedRoots: false });
  const down = load({ [KEY]: true });
  down.state.failGet = true;
  await down.runAutomation(1, 'snapshot', {});
  assert.deepEqual(envOf(down.calls[0]), { readClosedRoots: false });
});

test('a page cannot switch it on: the argument the agent sent does not reach the third one', async () => {
  const m = load();
  await m.runAutomation(1, 'snapshot', { readClosedRoots: true });
  assert.deepEqual(envOf(m.calls[0]), { readClosedRoots: false });
});

