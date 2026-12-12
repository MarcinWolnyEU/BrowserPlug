/*
 * SAFARI ONLY: extension-safari/site-access.js, the module that keeps a tab call from hanging
 * behind Safari's per-site permission prompt (.tmp/dev-docs/safari-port.md, section 4).
 *
 * The module self-registers on globalThis, so it is evaluated as a classic script in a vm
 * context with a stub `browser` and a clock the test moves by hand. No other engine has the
 * problem, so there is no gecko or chromium twin.
 *
 * What is pinned:
 *   - the state ('all' | 'partial' | 'none' | 'unknown') comes from permissions.contains on
 *     the match pattern *://*\/*, then getAll, and never from touching a tab;
 *   - permissions.onAdded / onRemoved refresh it and tell the change listeners, once per change;
 *   - guard(): a call that has not settled after 3 s while the state is not 'all' fails with
 *     SITE_ACCESS_PENDING and is never retried; with state 'all' a slow call is left alone;
 *   - a rejection saying the extension has no access to the tab becomes SITE_ACCESS_DENIED;
 *   - dedupeTabs keeps one entry per tab id (a pinned tab is listed once per window).
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePage, makeSafariBrowser, makeEvent, settle } from './harness.mjs';

const SRC = fs.readFileSync(new URL('../../extension-safari/site-access.js', import.meta.url), 'utf-8');
const DENIED_TEXT =
  'Invalid call to tabs.executeScript(). This extension does not have access to this tab.';

// permissions as Safari answers them: contains() on the pattern is true only after the
// all-sites grant (contains on <all_urls> would say false either way; the module must not ask it).
function makePermissions({ allSites = false, origins = [], containsThrows = false, getAllThrows = false } = {}) {
  const p = {
    allSites, origins, containsThrows, getAllThrows,
    asked: [],
    onAdded: makeEvent(),
    onRemoved: makeEvent(),
    async contains(q) {
      p.asked.push(JSON.stringify(q));
      if (p.containsThrows) throw new Error('permissions.contains failed');
      return p.allSites && (q.origins || []).includes('*://*/*');
    },
    async getAll() {
      if (p.getAllThrows) throw new Error('permissions.getAll failed');
      return { permissions: ['tabs'], origins: p.origins };
    }
  };
  return p;
}

function load(permOpts, { noPermissions = false } = {}) {
  const permissions = noPermissions ? undefined : makePermissions(permOpts);
  const browser = makeSafariBrowser();
  if (noPermissions) delete browser.permissions; else browser.permissions = permissions;
  // A tab call here would be the module touching a tab to learn where it stands.
  const touched = [];
  for (const name of ['query', 'get', 'executeScript', 'captureVisibleTab']) {
    browser.tabs[name] = async () => { touched.push(name); return []; };
  }
  const page = makePage({ browser });
  page.run(SRC, 'site-access.js');
  return { page, permissions, touched, api: page.sandbox.browserplugSiteAccess };
}

// Watches a promise without consuming it: `.settled` flips when it settles, then `.value` or
// `.error` is set. `await w.done` waits for it.
function watch(promise) {
  const w = { settled: false, value: undefined, error: undefined };
  w.done = promise.then((value) => { w.settled = true; w.value = value; return w; },
    (error) => { w.settled = true; w.error = error; return w; });
  return w;
}

// One-shot form: the outcome of an already-settling promise.
async function outcome(promise) {
  return watch(promise).done;
}

// ---- the state ---------------------------------------------------------------

test('the module registers itself and starts as unknown until the first read settles', async () => {
  const { api } = load({ allSites: true });
  assert.ok(api, 'globalThis.browserplugSiteAccess exists');
  assert.equal(api.PENDING_MS, 3000);
  assert.equal(api.state(), 'unknown', 'no answer yet');
  assert.equal(await api.ready(), 'all');
  assert.equal(api.state(), 'all');
});

test('all-sites grant is read from contains() on the match pattern, never <all_urls>', async () => {
  const { api, permissions } = load({ allSites: true });
  await api.ready();
  assert.deepEqual(permissions.asked, ['{"origins":["*://*/*"]}']);
});

test('no all-sites grant: getAll decides between partial and none', async () => {
  const partial = load({ allSites: false, origins: ['https://example.org/*'] });
  assert.equal(await partial.api.ready(), 'partial');
  const none = load({ allSites: false, origins: [] });
  assert.equal(await none.api.ready(), 'none');
});

test('getAll listing <all_urls> or the pattern counts as all, though contains() said no', async () => {
  const a = load({ allSites: false, origins: ['<all_urls>'] });
  assert.equal(await a.api.ready(), 'all');
  const b = load({ allSites: false, origins: ['*://*/*'] });
  assert.equal(await b.api.ready(), 'all');
});

test('a failing permissions API is "unknown", not a throw', async () => {
  assert.equal(await load({ containsThrows: true }).api.ready(), 'unknown');
  assert.equal(await load({ getAllThrows: true }).api.ready(), 'unknown');
  assert.equal(await load({}, { noPermissions: true }).api.ready(), 'unknown');
});

test('reading the state never touches a tab', async () => {
  const { api, touched } = load({ allSites: false, origins: [] });
  await api.ready();
  await api.refresh();
  assert.deepEqual(touched, [], 'tabs.query/get/executeScript/captureVisibleTab were not called');
});

// ---- refresh on grant and revoke --------------------------------------------

test('permissions.onAdded and onRemoved refresh the state and tell the listeners once per change', async () => {
  const { api, permissions } = load({ allSites: false, origins: [] });
  await api.ready();
  assert.equal(api.state(), 'none');

  const seen = [];
  api.onChange((s) => seen.push(s));
  permissions.allSites = true;
  permissions.onAdded.fire({ origins: ['*://*/*'] });
  await settle();
  assert.equal(api.state(), 'all');
  assert.deepEqual(seen, ['all']);

  permissions.onAdded.fire({});             // nothing changed: no second notification
  await settle();
  assert.deepEqual(seen, ['all']);

  permissions.allSites = false;
  permissions.onRemoved.fire({ origins: ['*://*/*'] });
  await settle();
  assert.equal(api.state(), 'none');
  assert.deepEqual(seen, ['all', 'none']);
});

test('a throwing change listener does not stop the next one', async () => {
  const { api, permissions } = load({ allSites: false, origins: [] });
  await api.ready();
  const seen = [];
  api.onChange(() => { throw new Error('listener bug'); });
  api.onChange((s) => seen.push(s));
  permissions.allSites = true;
  permissions.onAdded.fire({});
  await settle();
  assert.deepEqual(seen, ['all']);
});

// ---- guard: the 3 s rule -----------------------------------------------------

test('a call that settles at once is returned as it is, with no timer left behind', async () => {
  const { api, page } = load({ allSites: false, origins: [] });
  await api.ready();
  const out = await api.guard(() => Promise.resolve('tab list'), 'tabs.query');
  assert.equal(out, 'tab list');
  assert.deepEqual(page.clock.pending(), [], 'the 3 s timer was cleared');
});

test('a call still pending at 3 s while access is not granted fails with SITE_ACCESS_PENDING, and runs once', async () => {
  const { api, page } = load({ allSites: false, origins: [] });
  await api.ready();
  let calls = 0;
  let release;
  const result = api.guard(() => { calls++; return new Promise((r) => { release = r; }); }, 'tabs.executeScript');
  const watched = watch(result);

  page.clock.tick(2999);
  await settle();
  assert.equal(watched.settled, false, 'not before 3 s');

  page.clock.tick(1);
  const out = await watched.done;
  assert.equal(out.error.code, 'SITE_ACCESS_PENDING');
  assert.match(out.error.message, /tabs\.executeScript did not answer within 3 s/);
  assert.match(out.error.message, /Always Allow on Every Website/);
  assert.match(out.error.message, /Settings > Extensions > BrowserPlug/);
  assert.equal(calls, 1, 'never retried: a retry raises a second prompt');

  release('late');                          // Safari answered after we gave up: ignored
  await settle();
  assert.equal(calls, 1);
});

// B7: with every site allowed the guard used to arm nothing, so a call on a website the user
// denied for BrowserPlug (which outlives the all-sites grant) leaked for ever.
test('with every site allowed a call is left alone for 10 s, then fails as a per-site denial', async () => {
  const { api, page } = load({ allSites: true });
  await api.ready();
  assert.equal(api.ALL_BOUND_MS, 10000);
  let release;
  const result = api.guard(() => new Promise((r) => { release = r; }), 'tabs.query');
  const watched = watch(result);
  page.clock.tick(3000);                    // the 3 s mark: not a missing grant, state is 'all'
  await settle();
  assert.equal(watched.settled, false);
  page.clock.tick(6999);
  await settle();
  assert.equal(watched.settled, false, 'still waiting at 9.999 s');
  page.clock.tick(1);
  const out = await watched.done;
  assert.equal(out.error.code, 'SITE_ACCESS_DENIED');
  assert.match(out.error.message, /tabs\.query did not answer within 10 s/);
  assert.match(out.error.message, /Settings > Websites > Extensions/);
  assert.match(out.error.message, /switch it\s+back to Allow/);
  release('late');
  await settle();
  assert.deepEqual(page.clock.pending(), [], 'no timer left behind');
});

test('a call that settles inside the 10 s bound is returned and clears both timers', async () => {
  const { api, page } = load({ allSites: true });
  await api.ready();
  let release;
  const watched = watch(api.guard(() => new Promise((r) => { release = r; }), 'tabs.query'));
  page.clock.tick(5000);
  await settle();
  release('ok');
  assert.equal((await watched.done).value, 'ok');
  assert.deepEqual(page.clock.pending(), []);
});

test('opts.unbounded sets no timer: a call on a tab that has already answered runs as long as it runs', async () => {
  const { api, page } = load({ allSites: false, origins: [] });
  await api.ready();
  let release;
  const watched = watch(api.guard(() => new Promise((r) => { release = r; }), 'tabs.executeScript', undefined, { unbounded: true }));
  assert.deepEqual(page.clock.pending(), []);
  page.clock.tick(120000);
  await settle();
  assert.equal(watched.settled, false);
  release('slow');
  assert.equal((await watched.done).value, 'slow');
});

// Measured on Safari 27: on a granted tab whose page is busy (a 15 MB document being read), an
// executeScript waits 20 s and more while tabs.get answers at once with the address. Before
// opts.proven the 3 s bound called that SITE_ACCESS_PENDING on a site the user had allowed.
test('opts.proven: a call whose page Safari shows us is left to run past the bound; otherwise it fails as before', async () => {
  for (const allSites of [false, true]) {
    const { api, page } = load({ allSites, origins: allSites ? [] : ['*://*.localhost/*'] });
    await api.ready();
    let release;
    let asked = 0;
    const shown = watch(api.guard(() => new Promise((r) => { release = r; }), 'tabs.executeScript', undefined,
      { proven: async () => { asked++; return true; } }));
    page.clock.tick(3000);
    await settle();
    page.clock.tick(18000);
    await settle();
    assert.equal(shown.settled, false, `a busy page is not a missing permission (allSites ${allSites})`);
    assert.equal(asked, 1, 'asked once, at the first bound');
    release('slow');
    assert.equal((await shown.done).value, 'slow');
  }
  // ...but not for ever: 25 s after the call started (REQUEST_CEILING_MS, under the server's 30 s),
  // a plain timeout that does not blame site access.
  {
    const { api, page } = load({ allSites: false, origins: ['*://*.localhost/*'] });
    await api.ready();
    const stuck = watch(api.guard(() => new Promise(() => {}), 'tabs.executeScript', undefined,
      { proven: async () => true }));
    page.clock.tick(3000);
    await settle();
    page.clock.tick(21999);
    await settle();
    assert.equal(stuck.settled, false);
    page.clock.tick(1);
    const out = await stuck.done;
    assert.equal(api.PROVEN_MAX_MS, 25000);
    assert.equal(out.error.code, undefined, 'not a SITE_ACCESS code: the page is shown to us');
    assert.match(out.error.message, /did not answer within 25 s although BrowserPlug may use this page/);
    assert.deepEqual(page.clock.pending(), [], 'no timer left');
  }
  const { api, page } = load({ allSites: false, origins: [] });
  await api.ready();
  const hidden = watch(api.guard(() => new Promise(() => {}), 'tabs.executeScript', undefined,
    { proven: async () => false }));
  page.clock.tick(3000);
  const out = await hidden.done;
  assert.equal(out.error.code, 'SITE_ACCESS_PENDING');
  const failing = watch(api.guard(() => new Promise(() => {}), 'tabs.executeScript', undefined,
    { proven: async () => { throw new Error('tabs.get failed'); } }));
  page.clock.tick(3000);
  assert.equal((await failing.done).error.code, 'SITE_ACCESS_PENDING', 'a check that fails proves nothing');
});

test('opts.raw leaves a rejection as Safari worded it, for the caller to classify', async () => {
  const { api } = load({ allSites: false, origins: [] });
  await api.ready();
  const out = await outcome(api.guard(() => Promise.reject(new Error(DENIED_TEXT)), 'x', undefined, { raw: true }));
  assert.equal(out.error.code, undefined);
  assert.equal(out.error.message, DENIED_TEXT);
});

test('access granted while the call waits: the call is left to settle, not failed', async () => {
  const { api, page, permissions } = load({ allSites: false, origins: [] });
  await api.ready();
  let release;
  const result = api.guard(() => new Promise((r) => { release = r; }), 'tabs.query');
  const watched = watch(result);
  page.clock.tick(1000);
  permissions.allSites = true;
  permissions.onAdded.fire({});
  await settle();
  page.clock.tick(2000);                    // the 3 s mark passes with state 'all'
  await settle();
  assert.equal(watched.settled, false);
  release('ok');
  assert.equal((await watched.done).value, 'ok');
});

test('guard accepts a promise as well as a function, and a custom limit', async () => {
  const { api, page } = load({ allSites: false, origins: [] });
  await api.ready();
  assert.equal(await api.guard(Promise.resolve(7), 'x'), 7);
  const slow = watch(api.guard(new Promise(() => {}), 'windows.get', 500));
  page.clock.tick(500);
  const out = await slow.done;
  assert.equal(out.error.code, 'SITE_ACCESS_PENDING');
  assert.match(out.error.message, /windows\.get did not answer within 1 s/);   // 500 ms rounds to 1 s
});

test('a call that throws synchronously is rejected, and a denial text is mapped', async () => {
  const { api } = load({ allSites: true });
  await api.ready();
  const plain = await outcome(api.guard(() => { throw new Error('boom'); }, 'x'));
  assert.equal(plain.error.message, 'boom');
  assert.equal(plain.error.code, undefined);
  const denied = await outcome(api.guard(() => { throw new Error(DENIED_TEXT); }, 'x'));
  assert.equal(denied.error.code, 'SITE_ACCESS_DENIED');
});

// ---- the denial mapping ------------------------------------------------------

test('"does not have access to this tab" becomes SITE_ACCESS_DENIED and keeps Safari\'s words', async () => {
  const { api } = load({ allSites: true });
  const mapped = api.mapRejection(new Error(DENIED_TEXT));
  assert.equal(mapped.code, 'SITE_ACCESS_DENIED');
  assert.match(mapped.message, /Safari refused BrowserPlug access to this tab's website/);
  assert.match(mapped.message, /Always Allow on Every Website/);
  assert.ok(mapped.message.includes(DENIED_TEXT), 'the original text rides along for the log');
  assert.equal(api.mapRejection(new Error(DENIED_TEXT.toUpperCase())).code, 'SITE_ACCESS_DENIED', 'case-insensitive');
  assert.equal(api.mapRejection(DENIED_TEXT).code, 'SITE_ACCESS_DENIED', 'a bare string rejection');
});

test('captureVisibleTab\'s refusal on a tab without access is the same denial', async () => {
  const { api } = load({ allSites: false, origins: [] });
  const capture = 'Invalid call to tabs.captureVisibleTab(). Either the \'activeTab\' permission or ' +
    'granted host permissions for the current website are required.';
  const mapped = api.mapRejection(new Error(capture));
  assert.equal(mapped.code, 'SITE_ACCESS_DENIED');
  assert.ok(mapped.message.includes(capture));
});

test('other rejections pass through unchanged, and an error that already has a code keeps it', async () => {
  const { api } = load({ allSites: true });
  const other = new Error('No tab with id: 5');
  assert.equal(api.mapRejection(other), other, 'same object');
  const coded = new Error('x');
  coded.code = 'SITE_ACCESS_PENDING';
  assert.equal(api.mapRejection(coded), coded);
  assert.equal(api.mapRejection(undefined), undefined);
});

test('a guarded call that Safari rejects with the denial text fails SITE_ACCESS_DENIED at once', async () => {
  const { api } = load({ allSites: false, origins: [] });
  await api.ready();
  const out = await outcome(api.guard(() => Promise.reject(new Error(DENIED_TEXT)), 'tabs.executeScript'));
  assert.equal(out.error.code, 'SITE_ACCESS_DENIED');
});

// ---- de-duplication ----------------------------------------------------------

test('dedupeTabs keeps the first tab per id, keeps tabs without a numeric id, passes non-arrays through', async () => {
  const { api } = load({ allSites: true });
  const pinned = { id: 4, windowId: 1, pinned: true };
  const out = Array.from(api.dedupeTabs([pinned, { id: 5 }, { ...pinned, windowId: 2 }, { id: undefined, n: 1 }, { n: 2 }, null, { id: 5 }]));
  assert.deepEqual(out.map((t) => (t ? t.id ?? `n${t.n}` : null)), [4, 5, 'n1', 'n2', null]);
  assert.equal(out[0].windowId, 1, 'the first occurrence wins');
  assert.equal(api.dedupeTabs(undefined), undefined);
  const notArray = { id: 1 };
  assert.equal(api.dedupeTabs(notArray), notArray);
});

// ---- B2: the denial text is also what a loading tab gets ---------------------

test('classifyDenial: the tab is read, and only the stable refused signature (no address, complete) was denied', async () => {
  const { api } = load({ allSites: true });
  await api.ready();
  const refusal = new Error(DENIED_TEXT);
  const loading = await api.classifyDenial(refusal, async () => ({ url: '', status: 'loading' }));
  assert.equal(loading.code, undefined);
  assert.equal(loading.transient, true);
  // Round 4, item 3: the call was refused while the tab was uncommitted and the commit landed
  // before this read, so the tab has an address now. Measured truth: a refused tab reads url ""
  // AND "complete". An address, in any status, is a tab on its way.
  for (const status of ['complete', 'loading', undefined]) {
    const arrived = await api.classifyDenial(refusal, async () => ({ url: 'https://example.org/', status }));
    assert.equal(arrived.code, undefined, `address + ${status}`);
    assert.equal(arrived.transient, true, `address + ${status}`);
  }
  const noAddress = await api.classifyDenial(refusal, async () => ({ url: '', status: 'complete' }));
  assert.equal(noAddress.code, 'SITE_ACCESS_DENIED', 'a denied page shows no address and is not loading');
  const unreadable = await api.classifyDenial(refusal, async () => { throw new Error('No tab'); });
  assert.equal(unreadable.code, 'SITE_ACCESS_DENIED');
  const pending = new Error('stuck'); pending.code = 'SITE_ACCESS_PENDING';
  assert.equal(await api.classifyDenial(refusal, async () => { throw pending; }), pending, 'a tab that cannot be read says why');
  const other = new Error('Tab not found.');
  assert.equal(await api.classifyDenial(other, async () => assert.fail('not read for another error')), other);
});

test('the denial text names the Websites settings only when every site is allowed', async () => {
  const none = load({ allSites: false, origins: [] });
  await none.api.ready();
  assert.match(none.api.mapRejection(new Error(DENIED_TEXT)).message, /click "Always Allow on Every Website"/);
  const all = load({ allSites: true });
  await all.api.ready();
  const msg = all.api.mapRejection(new Error(DENIED_TEXT)).message;
  assert.match(msg, /Settings > Websites > Extensions/);
  assert.doesNotMatch(msg, /click "Always Allow on Every Website"/);
});

// ---- B3: which tabs have answered --------------------------------------------

test('a tab is remembered as answered until forget(tab) or a removed permission; the module itself listens to no tab event', async () => {
  const { api, page } = load({ allSites: true });
  await api.ready();
  const browser = page.browser;
  assert.equal(browser.webNavigation.onCommitted.listeners.length, 0, 'background.js owns the commit and removal listeners');
  assert.equal(browser.tabs.onRemoved.listeners.length, 0);
  api.noteAnswered(4); api.noteAnswered(5);
  assert.equal(api.isAnswered(4), true);
  api.forget(4);
  assert.equal(api.isAnswered(4), false);
  assert.equal(api.isAnswered(5), true);
  api.noteAnswered(6);
  browser.permissions.onRemoved.fire({});
  assert.equal(api.isAnswered(5), false);
  assert.equal(api.isAnswered(6), false, 'a removed permission clears every tab');
  api.noteAnswered('x');
  assert.equal(api.isAnswered('x'), false, 'only numeric tab ids');
});

// ---- B9: origins that a background fetch may touch ---------------------------

test('originAllowed asks permissions.contains for the origin (a call that raises no prompt) unless every site is allowed', async () => {
  const none = load({ allSites: false, origins: ['https://claude.ai/*'] });
  await none.api.ready();
  const contains = none.permissions.contains;
  none.permissions.contains = async (q) => { none.permissions.asked.push(JSON.stringify(q)); return (q.origins || []).includes('https://claude.ai/*'); };
  assert.equal(await none.api.originAllowed('https://claude.ai'), true);
  assert.equal(await none.api.originAllowed('https://github.com/'), false);
  assert.ok(none.permissions.asked.includes('{"origins":["https://claude.ai/*"]}'));
  assert.ok(none.permissions.asked.includes('{"origins":["https://github.com/*"]}'), 'a trailing slash does not double up');
  // Safari throws "is not a valid pattern" for a pattern with a port (measured on Safari 27).
  await none.api.originAllowed('http://localhost:47974');
  assert.ok(none.permissions.asked.includes('{"origins":["http://localhost/*"]}'), 'the port is dropped');
  assert.ok(!none.permissions.asked.some((q) => q.includes(':47974')));
  none.permissions.contains = async () => { throw new Error('boom'); };
  assert.equal(await none.api.originAllowed('https://claude.ai'), false, 'unreadable is a no');
  void contains;
  const all = load({ allSites: true });
  await all.api.ready();
  assert.equal(await all.api.originAllowed('https://anything.example'), true);
  assert.equal(await all.api.originAllowed(''), true, 'every site is allowed');
  assert.equal(await none.api.originAllowed(''), false);
});
