/*
 * SAFARI ONLY: whole-page tests of the rules that keep a Safari background page from raising
 * prompts nobody answers, from reporting a subframe's failure as the page's, and from handing
 * back the wrong picture. Round 2 of the port (.tmp/work/safari/run1-NOTES.md has the
 * measurements behind each).
 *
 * background.js is booted for real (manifest.json's background.scripts, in order, in one vm
 * context, on Safari's API surface), so these prove the wiring, not only the helpers: a
 * listener that is not registered, a call that is not routed through the guard and a handler
 * that never reaches the new code all fail here while every helper test stays green.
 *
 *   B5  body-capture broadcasts list tabs only with all-sites access
 *   B6  calls that can hang on an ungranted site go through the guard (3 s, SITE_ACCESS_PENDING)
 *   B9  usage fetches run only for origins permissions.contains already allows
 *   G   the Gemini arming glue (default mode, apply entry, change listener, wake, reset), and the
 *       site gate that wraps only the Gemini-app leg, never the Antigravity one
 *   C1  a subframe typed "main_frame" does not become the tab's document in the request log
 *   C3  the viewport harness's request listeners exist only while a harness does
 *   D   a Trusted Types refusal of the main-world route is EVAL_UNAVAILABLE
 *   E1  full-page stitching reads the bitmap's scale off the bitmap
 *   E2  a capture of a tab that stopped being active is retaken once, then refused
 *   F1  a baked config without a usable port never falls back to 8772
 *   F2  a file that threw while loading is named
 *   F4  the test gate survives a missing BUILD_CONFIG
 *
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePage, makeSafariBrowser, makeEvent, makeClock, readSafari, settle } from './harness.mjs';

const MANIFEST = JSON.parse(readSafari('manifest.json'));
const BG_SRC = fs.readFileSync(new URL('../../extension-safari/background.js', import.meta.url), 'utf-8');

// allSites: true -> contains() on the all-sites pattern answers yes; origins: the per-site grants
// getAll lists; `contains` decides single origins (the usage fetches ask about one).
function makePermissions({ allSites = true, origins = [], containsOrigin = () => false } = {}) {
  return {
    onAdded: makeEvent(), onRemoved: makeEvent(),
    async contains(q) {
      const wanted = (q && q.origins) || [];
      if (wanted.includes('*://*/*')) return allSites;
      return wanted.every((o) => containsOrigin(o));
    },
    async getAll() { return { permissions: [], origins: allSites ? ['*://*/*'] : origins }; }
  };
}

function bootPage({ allSites = true, origins = [], containsOrigin, browser = makeSafariBrowser(), extra = {},
  config, fakeDate = false } = {}) {
  browser.permissions = makePermissions({ allSites, origins, containsOrigin });
  const clock = makeClock();
  // Date.now() that moves with the hand-moved clock, for code that times itself with Date.now().
  const FakeDate = fakeDate ? class extends Date { static now() { return 1_700_000_000_000 + clock.now(); } } : Date;
  const page = makePage({ browser, clock, extra: fakeDate ? { Date: FakeDate, ...extra } : extra });
  const out = [];
  page.sandbox.__out = out;
  const threw = [];
  for (const rel of MANIFEST.background.scripts) {
    const src = rel === 'config.js' && config !== undefined ? config : readSafari(rel);
    try { page.run(src, rel); } catch (e) { threw.push({ file: rel, error: e }); }
  }
  // Replies instead of a socket.
  page.run('wireSend = function (m) { globalThis.__out.push(m); return true; }; isConnected = true;');
  return { page, browser, out, threw };
}

async function request(t, action, data = {}) {
  const id = 'r' + Math.random().toString(36).slice(2);
  const p = t.page.run('handleMessage')({ id, type: 'request', action, data });
  return { id, done: p.then(() => t.out.find((m) => m.id === id)) };
}
const plain = (x) => JSON.parse(JSON.stringify(x));

// ---- B5: monitors never list tabs without all-sites access --------------------------------------

function spyTabs(t, tabs = [{ id: 11, windowId: 1, url: 'https://a.test/' }, { id: 12, windowId: 1, url: 'https://b.test/' }]) {
  const spy = { queries: 0, sent: [] };
  t.browser.tabs.query = async () => { spy.queries++; return tabs; };
  t.browser.tabs.get = async (id) => tabs.find((x) => x.id === id) || { id, url: 'https://a.test/', windowId: 1 };
  t.browser.tabs.sendMessage = async (tabId, msg) => { spy.sent.push({ tabId, armed: msg.armed }); };
  return spy;
}
const BODY = { url_patterns: ['*'], options: { capture_response_bodies: true } };

test('B5: a body-capturing monitor lists the tabs once, with all-sites access, and disarming reaches those tabs without listing again', async () => {
  const t = bootPage({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  const spy = spyTabs(t);
  const start = await request(t, 'requests.start_monitoring', BODY);
  const mon = (await start.done).data;
  await settle();
  assert.equal(spy.queries, 1);
  assert.deepEqual(spy.sent.map((s) => [s.tabId, s.armed]), [[11, true], [12, true]]);
  spy.sent.length = 0;
  await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
  await settle();
  assert.equal(spy.queries, 1, 'no second listing: the tabs that were told are told');
  assert.deepEqual(spy.sent.map((s) => [s.tabId, s.armed]), [[11, false], [12, false]]);
});

// Round 4, item 10b: a tab's get_monitor_state pull added it to the set, and the commit listener
// then removed it. The two events are not ordered, so a page that pulled the armed state and then
// reported a commit was never told to disarm, and kept capturing bodies after the monitor stopped.
test('B5: a tab that pulled the armed state is disarmed on stop even if its commit event arrives after the pull', async () => {
  for (const order of ['pull then commit', 'commit then pull']) {
    const t = bootPage({ allSites: false, origins: [] });          // no listing: only the tabs that pulled can be told
    await t.page.run('browserplugSiteAccess.ready()');
    const spy = spyTabs(t);
    const mon = (await (await request(t, 'requests.start_monitoring', BODY)).done).data;
    await settle();
    const pull = () => { let reply; t.browser.runtime.onMessage.fire({ type: 'get_monitor_state' }, { tab: { id: 21 }, frameId: 0 }, (r) => { reply = r; }); return reply; };
    const commit = () => t.browser.webNavigation.onCommitted.fire({ tabId: 21, frameId: 0, url: 'https://c.test/', timeStamp: Date.now() });
    if (order === 'pull then commit') { assert.equal(pull().armed, true); commit(); }
    else { commit(); assert.equal(pull().armed, true); }
    spy.sent.length = 0;
    await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
    await settle();
    assert.deepEqual(spy.sent.map((s) => [s.tabId, s.armed]), [[21, false]], order);
    // ...and a page that loads after the stop is told it is not armed, whatever the set holds
    assert.equal(pull().armed, false, order + ': the pulled state follows the monitors, not the set');
    spy.sent.length = 0;
    await settle();
  }
});

test('B5: a closed tab is forgotten and not told', async () => {
  const t = bootPage({ allSites: false, origins: [] });
  await t.page.run('browserplugSiteAccess.ready()');
  const spy = spyTabs(t);
  const mon = (await (await request(t, 'requests.start_monitoring', BODY)).done).data;
  t.browser.runtime.onMessage.fire({ type: 'get_monitor_state' }, { tab: { id: 21 }, frameId: 0 }, () => {});
  t.browser.tabs.onRemoved.fire(21);
  spy.sent.length = 0;
  await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
  await settle();
  assert.deepEqual(spy.sent, []);
});

test('B5: with less than all-sites access (partial, none, unknown) starting and stopping a monitor never lists the tabs', async () => {
  for (const [label, opts] of [['none', { allSites: false, origins: [] }], ['partial', { allSites: false, origins: ['https://a.test/*'] }]]) {
    const t = bootPage(opts);
    await t.page.run('browserplugSiteAccess.ready()');
    assert.equal(t.page.run('browserplugSiteAccess.state()'), label);
    const spy = spyTabs(t);
    const mon = (await (await request(t, 'requests.start_monitoring', BODY)).done).data;
    await settle();
    await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
    await settle();
    t.page.clock.tick(120000);                      // the 15 s TTL sweeper runs too
    await settle();
    assert.equal(spy.queries, 0, label + ': no tabs.query, so no prompt');
    assert.deepEqual(spy.sent, [], label + ': nobody was told, pages pull the state themselves');
  }
});

test('B5: a page that pulls the armed state is remembered, so a partial-access disarm still reaches it', async () => {
  const t = bootPage({ allSites: false, origins: ['https://a.test/*'] });
  await t.page.run('browserplugSiteAccess.ready()');
  const spy = spyTabs(t);
  const mon = (await (await request(t, 'requests.start_monitoring', BODY)).done).data;
  let answer;
  t.browser.runtime.onMessage.fire({ type: 'get_monitor_state' }, { tab: { id: 11 } }, (a) => { answer = a; });
  assert.equal(answer.armed, true);
  await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
  await settle();
  assert.deepEqual(spy.sent.map((s) => [s.tabId, s.armed]), [[11, false]]);
  assert.equal(spy.queries, 0);
});

test('B5: a metadata-only monitor arms nothing and lists nothing, even with every site allowed', async () => {
  const t = bootPage({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  const spy = spyTabs(t);
  const mon = (await (await request(t, 'requests.start_monitoring', { url_patterns: ['*'], options: {} })).done).data;
  await (await request(t, 'requests.stop_monitoring', { monitor_id: mon.monitor_id })).done;
  await settle();
  assert.equal(spy.queries, 0);
  assert.deepEqual(spy.sent, []);
});

// ---- B6: nothing that can hang on an ungranted site waits for the server's timeout ---------------

async function pendingAfter3s(t, action, data) {
  const r = await request(t, action, data);
  await settle();
  t.page.clock.tick(3000);
  await settle();
  const reply = await r.done;
  return reply;
}

test('B6: tabs.create, tabs.update, windows.create, windows.update and getAllFrames each fail SITE_ACCESS_PENDING at 3 s, not at the 60 s request timeout', async () => {
  const cases = [
    ['tabs.create', { url: 'https://example.org/' }, (b) => { b.tabs.create = () => new Promise(() => {}); }],
    ['navigation.navigate', { tabId: 5, url: 'https://example.org/', wait: 'none' }, (b) => { b.tabs.update = () => new Promise(() => {}); }],
    ['navigation.navigate', { tabId: 5, op: 'back', wait: 'none' }, (b) => { b.tabs.goBack = () => new Promise(() => {}); }],
    ['navigation.navigate', { tabId: 5, op: 'forward', wait: 'none' }, (b) => { b.tabs.goForward = () => new Promise(() => {}); }],
    ['navigation.navigate', { tabId: 5, op: 'reload', wait: 'none' }, (b) => { b.tabs.reload = () => new Promise(() => {}); }],
    ['windows.create', { url: 'https://example.org/' }, (b) => { b.windows.create = () => new Promise(() => {}); }],
    ['windows.update', { windowId: 1, width: 800 }, (b) => { b.windows.update = () => new Promise(() => {}); }],
    ['content.frames', { tabId: 5 }, (b) => { b.webNavigation.getAllFrames = () => new Promise(() => {}); }]
  ];
  for (const [action, data, hang] of cases) {
    const t = bootPage({ allSites: false, origins: [] });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', windowId: 1, status: 'complete' });
    hang(t.browser);
    const reply = await pendingAfter3s(t, action, data);
    assert.ok(reply, action + ' answered');
    assert.equal(reply.type, 'error', action + ': ' + JSON.stringify(reply.data).slice(0, 120));
    assert.equal(reply.data.code, 'SITE_ACCESS_PENDING', action + ' ' + JSON.stringify(data));
  }
});

test('B6: the guard is only a bound: the same calls answer at once when Safari answers at once', async () => {
  const t = bootPage({ allSites: false, origins: [] });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.create = async (o) => ({ id: 77, windowId: 1, ...o });
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', windowId: 1, status: 'complete' });
  const r = await request(t, 'tabs.create', { url: 'about:blank' });
  const reply = await r.done;
  assert.equal(reply.type, 'response');
  assert.equal(reply.data.tab.id, 77);
});

// ---- B9: no usage fetch for an origin the user has not allowed ----------------------------------

function fireMessage(t, message) {
  return new Promise((resolve) => {
    const results = t.browser.runtime.onMessage.fire(message, { tab: undefined }, resolve);
    void results;
  });
}

test('B9: getClaudeUsage / getOpenAIUsage / getCopilotUsage / getMistralUsage / getGeminiUsage / resolveKiloNames make no fetch for an origin that is not allowed', async () => {
  const fetches = [];
  const t = bootPage({ allSites: false, origins: [], extra: { AbortSignal, fetch: async (u) => { fetches.push(String(u)); throw new Error('offline'); } } });
  await t.page.run('browserplugSiteAccess.ready()');
  for (const [action, origin] of [['getClaudeUsage', 'claude.ai'], ['getOpenAIUsage', 'chatgpt.com'],
    ['getCopilotUsage', 'github.com'], ['getMistralUsage', 'admin.mistral.ai'], ['getGeminiUsage', 'gemini.google.com'],
    ['resolveKiloNames', 'models.dev']]) {
    const reply = await fireMessage(t, { action, force: true, pairs: [['kilo', 'm']] });
    const refusal = new RegExp('has not allowed BrowserPlug on https://' + origin.replace(/\./g, '\\.'));
    if (action === 'getGeminiUsage') {
      // The gate wraps only the app leg (gateApp), so the refusal is the leg's own failure and
      // the message itself succeeds: that is what lets an Antigravity leg still be read.
      assert.equal(reply.success, true, action);
      assert.equal(reply.data.ok, false, action);
      assert.equal(reply.data.signedOut, false, 'a refusal by the gate is not a sign-out');
      assert.match(reply.data.error, refusal, action);
      continue;
    }
    assert.equal(reply.success, false, action);
    assert.match(reply.error, refusal, action);
  }
  assert.deepEqual(fetches, [], 'not one fetch was made, so no prompt was raised');
});

test('B9: an origin permissions.contains allows is fetched; the other providers stay quiet', async () => {
  const fetches = [];
  const t = bootPage({ allSites: false, origins: ['https://claude.ai/*'],
    containsOrigin: (o) => o === 'https://claude.ai/*',
    extra: { AbortSignal, fetch: async (u) => { fetches.push(String(u)); throw new Error('offline'); } } });
  await t.page.run('browserplugSiteAccess.ready()');
  await fireMessage(t, { action: 'getClaudeUsage', force: true });
  assert.ok(fetches.some((u) => u.startsWith('https://claude.ai/')), 'the allowed origin is fetched: ' + fetches);
  const before = fetches.length;
  const reply = await fireMessage(t, { action: 'getCopilotUsage', force: true });
  assert.equal(reply.success, false);
  assert.equal(fetches.length, before, 'github.com was not touched');
});

test('B9: the background sampler is gated the same way (a timer must not raise a prompt either)', async () => {
  const t = bootPage({ allSites: false, origins: [] });
  await t.page.run('browserplugSiteAccess.ready()');
  const sampleErr = await t.page.run(`SITE.fetchGate(USAGE_ORIGINS.anthropic, () => 'fetched', 'Claude usage').then(() => null, (e) => e)`);
  assert.equal(sampleErr.code, 'SITE_ACCESS_ORIGIN');
  assert.match(BG_SRC, /sample: \(\) => SITE\.fetchGate\(USAGE_ORIGINS\.anthropic/);
  for (const key of ['openai', 'copilot', 'mistral']) {
    assert.match(BG_SRC, new RegExp('sample: \\(\\) => SITE\\.fetchGate\\(USAGE_ORIGINS\\.' + key));
  }
  // Gemini is gated inside the store (gateApp), not around it: the sampler entry and the message
  // handler are bare, or a site the user has not allowed would also block the Antigravity leg.
  assert.match(BG_SRC, /\{ key: 'gemini', sample: \(\) => geminiUsageStore\.get\(true, \{ background: true \}\) \}/);
  assert.match(BG_SRC, /request\.action === 'getGeminiUsage'\) \{\s*geminiUsageStore\.get\(request\.force\)/);
  assert.doesNotMatch(BG_SRC, /fetchGate\(USAGE_ORIGINS\.gemini, \(\) => geminiUsageStore/);
});

// ---- G: Safari's own Gemini arming glue ------------------------------------------------------------
// usage-sampler.test.mjs is not ported to Safari (parity.toml, [safari_twin_gaps]), so nothing else
// covers the parts of Safari's background.js that are NOT behind the site gate: the default mode, the
// sampler entry, the change listener, the reset and the wake. Each of these was a one-line break
// that every other Safari test let through (a default of 'tab' would have contacted
// gemini.google.com after an update).

const SAFARI_POPUP_SRC = fs.readFileSync(new URL('../../extension-safari/popup/popup.js', import.meta.url), 'utf-8');

test('G: Gemini ships Disabled in Safari too, the same default as the popup', async () => {
  const t = bootPage({ allSites: true });
  assert.equal(t.page.run('USAGE_SETTINGS_DEFAULTS.geminiDisplayMode'), 'disabled');
  assert.equal(t.page.run('USAGE_SETTINGS_DEFAULTS.geminiBackgroundRefresh'), false);
  assert.equal((SAFARI_POPUP_SRC.match(/geminiDisplayMode:\s*'(\w+)'/) || [])[1], 'disabled');
  await settle();
  assert.equal(t.page.run("usageSampler.armedPeriod('gemini')"), null, 'a clean profile arms no Gemini clock');
});

test('G: the Gemini entry is in usageSampler.apply, and a stored mode arms its clock', async () => {
  const browser = makeSafariBrowser();
  await browser.storage.sync.set({ geminiDisplayMode: 'tab', geminiBackgroundRefresh: true, geminiUsageRefreshMinutes: 7 });
  const t = bootPage({ allSites: true, browser });
  await settle();
  assert.equal(t.page.run("usageSampler.armedPeriod('gemini')"), 7);
});

test('G: a change to the Gemini mode, box or interval reaches the sampler without a restart', async () => {
  for (const [key, value] of [['geminiDisplayMode', 'tab'], ['geminiBackgroundRefresh', true], ['geminiUsageRefreshMinutes', 9]]) {
    const browser = makeSafariBrowser();
    await browser.storage.sync.set({ geminiDisplayMode: 'tab', geminiBackgroundRefresh: key === 'geminiBackgroundRefresh' ? false : true });
    if (key === 'geminiDisplayMode') await browser.storage.sync.set({ geminiDisplayMode: 'disabled' });
    const t = bootPage({ allSites: true, browser });
    await settle();
    const before = t.page.run("usageSampler.armedPeriod('gemini')");
    // Only the changed key is in the change set, as the real event delivers it.
    await browser.storage.sync.set({ [key]: value });
    t.browser.storage.onChanged.fire({ [key]: { newValue: value } }, 'sync');
    await settle();
    const after = t.page.run("usageSampler.armedPeriod('gemini')");
    assert.notEqual(after, before, `${key}: the listener ignored the change`);
    assert.equal(after, key === 'geminiUsageRefreshMinutes' ? 9 : 30, key);
  }
});

test('G: opening the popup wakes the Gemini clock, and "Reset to Defaults" clears the Gemini history', async () => {
  const t = bootPage({ allSites: true, extra: { fetch: async () => { throw new Error('offline'); } } });
  await settle();
  t.page.run(`globalThis.__woke = []; const w = usageSampler.wake; usageSampler.wake = (k) => { globalThis.__woke.push(k); return w(k); };
    globalThis.__cleared = 0; geminiUsageStore.clearHistory = () => { globalThis.__cleared += 1; };`);
  await fireMessage(t, { action: 'getGeminiUsage', force: true });
  assert.deepEqual(plain(t.page.run('globalThis.__woke')), ['gemini']);
  await new Promise((resolve) => { t.browser.runtime.onMessage.fire({ type: 'resetToDefaults' }, {}, resolve); });
  assert.equal(t.page.run('globalThis.__cleared'), 1, 'the reset left the Gemini samples and hint behind');
});

// What the server answers when Antigravity is read: the shape SPEC-2 fixes (snake_case on the wire).
function antigravityAnswer() {
  const w = (percent, seconds) => ({ percent, resets_at: '2099-01-01T00:00:00Z', window_seconds: seconds });
  return { state: 'ok', stale: false, error: null, at: Date.now(), plan: 'Example plan', account: 'ab'.repeat(8),
    label: null, models: { session: w(12, 18000), weekly: w(34, 604800) }, other: { session: null, weekly: null } };
}

test('G: the site gate is wired into the store as gateApp, and the store asks the server for Antigravity', async () => {
  assert.match(BG_SRC, /GeminiData\.createUsageStore\(\{[^}]*readAntigravity: \(body\) => requestFromServer\('server\.get_antigravity_usage', body, 6000\)/s);
  assert.match(BG_SRC, /GeminiData\.createUsageStore\(\{[^}]*gateApp: \(run\) => SITE\.fetchGate\(USAGE_ORIGINS\.gemini, run,/s);
  const t = bootPage({ allSites: false, origins: [], extra: { fetch: async () => { throw new Error('offline'); } } });
  await t.page.run('browserplugSiteAccess.ready()');
  // The gate really is the site gate: it refuses an origin permissions.contains does not allow.
  const refusal = await t.page.run(`SITE.fetchGate(USAGE_ORIGINS.gemini, () => 'fetched', 'Gemini usage').then(() => null, (e) => e)`);
  assert.equal(refusal.code, 'SITE_ACCESS_ORIGIN');
});

test('G: with Antigravity selected a site the user has not allowed blocks nothing and nothing is fetched', async () => {
  const fetches = [];
  const browser = makeSafariBrowser();
  await browser.storage.sync.set({ geminiSource: 'antigravity' });
  const t = bootPage({ allSites: false, origins: [], browser, extra: { AbortSignal, fetch: async (u) => { fetches.push(String(u)); throw new Error('offline'); } } });
  await t.page.run('browserplugSiteAccess.ready()');
  t.page.run(`globalThis.__asked = []; requestFromServer = (action, body) => { globalThis.__asked.push([action, body]); return Promise.resolve(${JSON.stringify(antigravityAnswer())}); };`);
  const reply = await fireMessage(t, { action: 'getGeminiUsage', force: true });
  assert.equal(reply.success, true);
  assert.equal(reply.data.ok, true, 'the Antigravity numbers arrive although gemini.google.com is not allowed');
  assert.equal(reply.data.antigravity.state, 'ok');
  assert.deepEqual(plain(t.page.run('globalThis.__asked')), [['server.get_antigravity_usage', { read: true }]]);
  assert.deepEqual(fetches, [], 'no request went to gemini.google.com');
});

test('G: with Both, the refused app leg does not hide the Antigravity leg, and allowing the site takes effect at once', async () => {
  const fetches = [];
  let allowed = false;
  const browser = makeSafariBrowser();
  await browser.storage.sync.set({ geminiSource: 'both' });
  const t = bootPage({ allSites: false, origins: [], browser, containsOrigin: () => allowed,
    extra: { AbortSignal, fetch: async (u) => { fetches.push(String(u)); throw new Error('offline'); } } });
  await t.page.run('browserplugSiteAccess.ready()');
  t.page.run(`requestFromServer = () => Promise.resolve(${JSON.stringify(antigravityAnswer())});`);
  const first = await fireMessage(t, { action: 'getGeminiUsage', force: true });
  assert.equal(first.success, true);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.app.ok, false);
  assert.match(first.data.app.error, /has not allowed BrowserPlug on https:\/\/gemini\.google\.com/);
  assert.equal(first.data.antigravity.ok, true);
  assert.deepEqual(fetches, []);
  // A refusal is not remembered: the next read (not forced) reaches the site once it is allowed.
  allowed = true;
  await fireMessage(t, { action: 'getGeminiUsage', force: false });
  assert.ok(fetches.some((u) => u.startsWith('https://gemini.google.com/')), 'the allowed site is fetched: ' + fetches);
});

// ---- C1: a subframe is not the page ---------------------------------------------------------------

function webRequest(t, name, d) { return t.browser.webRequest[name].fire({ tabId: 1, method: 'GET', timeStamp: Date.now(), ...d }); }

test('C1: an aborted or 404 iframe typed main_frame does not make a navigation that worked report an error', async () => {
  const t = bootPage({ allSites: true });
  const t0 = Date.now();
  webRequest(t, 'onBeforeRequest', { requestId: '10', type: 'main_frame', frameId: 0, url: 'https://shop.test/' });
  webRequest(t, 'onBeforeRequest', { requestId: '11', type: 'main_frame', frameId: 4, url: 'https://ads.test/slot' });
  webRequest(t, 'onBeforeRedirect', { requestId: '11', type: 'main_frame', frameId: 4, url: 'https://ads.test/slot', redirectUrl: 'https://ads.test/slot2', statusCode: 302 });
  webRequest(t, 'onErrorOccurred', { requestId: '11', type: 'main_frame', frameId: 4, url: 'https://ads.test/slot2', error: 'net::ERR_ABORTED' });
  webRequest(t, 'onCompleted', { requestId: '10', type: 'main_frame', frameId: 0, url: 'https://shop.test/', statusCode: 200 });
  const log = plain(t.page.run('TAB_REQUESTS').get(1));
  assert.deepEqual(log.map((r) => [r.id, r.type, r.frameId]), [['10', 'main_frame', 0], ['11', 'sub_frame', 4]]);
  const outcome = plain(t.page.run('mainFrameOutcome')(1, t0 - 100));
  assert.equal(outcome.httpStatus, 200, 'the page\'s own status');
  assert.equal(outcome.reqError, undefined, 'the iframe\'s abort is not the page\'s');
  assert.equal(outcome.redirects, undefined, 'the iframe\'s redirect is not the page\'s');
  assert.equal(t.page.run('latestMainFrameRequest')(1, t0 - 100).id, '10');
});

test('C1: a 404 iframe does not become the main document\'s httpStatus', async () => {
  const t = bootPage({ allSites: true });
  webRequest(t, 'onBeforeRequest', { requestId: '1', type: 'main_frame', frameId: 0, url: 'https://shop.test/' });
  webRequest(t, 'onCompleted', { requestId: '1', type: 'main_frame', frameId: 0, url: 'https://shop.test/', statusCode: 200 });
  webRequest(t, 'onBeforeRequest', { requestId: '2', type: 'main_frame', frameId: 9, url: 'https://ads.test/x' });
  webRequest(t, 'onCompleted', { requestId: '2', type: 'main_frame', frameId: 9, url: 'https://ads.test/x', statusCode: 404 });
  assert.equal(plain(t.page.run('mainFrameOutcome')(1, 0)).httpStatus, 200);
});

test('C1: a monitor records the same normalised type and the frame id', async () => {
  const t = bootPage({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  spyTabs(t);
  const mon = (await (await request(t, 'requests.start_monitoring', { url_patterns: ['*'], options: {} })).done).data;
  webRequest(t, 'onBeforeRequest', { requestId: '5', type: 'main_frame', frameId: 3, url: 'https://ads.test/x' });
  webRequest(t, 'onCompleted', { requestId: '5', type: 'main_frame', frameId: 3, url: 'https://ads.test/x', statusCode: 200 });
  const detail = plain(t.page.run('requestDetails').get('5'));
  assert.equal(detail.type, 'sub_frame');
  assert.equal(detail.frame_id, 3);
  const listed = plain(t.page.run('capturedRequests').get(mon.monitor_id));
  assert.equal(listed[0].type, 'sub_frame');
});

// ---- C3: the harness request listeners ----------------------------------------------------------

test('C3: the four viewport request listeners exist only while a harness does', async () => {
  const t = bootPage({ allSites: true });
  const wr = t.browser.webRequest;
  const count = () => ['onBeforeRequest', 'onCompleted', 'onErrorOccurred', 'onHeadersReceived'].map((n) => wr[n].listeners.length);
  const base = count();
  t.page.run('VIEWPORT_HARNESS.set(5, { harnessTabId: 5, sourceTabId: 1, touchOrigin: null }); syncViewportWatch();');
  const withHarness = count();
  assert.deepEqual(withHarness.map((n, i) => n - base[i]), [1, 1, 1, 1]);
  const headers = wr.onHeadersReceived.listeners[wr.onHeadersReceived.listeners.length - 1];
  assert.deepEqual(plain(headers.rest), [{ urls: ['<all_urls>'] }, ['responseHeaders']], 'the one that asks for response headers');
  t.page.run('syncViewportWatch();');
  assert.deepEqual(count(), withHarness, 'a second harness adds none');
  t.page.run('viewportForget(VIEWPORT_HARNESS.get(5));');
  assert.deepEqual(count(), base, 'the last harness takes them off again');
});

test('C3: a request of a tab that is not a harness is dropped by the listener itself', async () => {
  const t = bootPage({ allSites: true });
  t.page.run('VIEWPORT_HARNESS.set(5, { harnessTabId: 5, sourceTabId: 1, touchOrigin: null }); syncViewportWatch();');
  const wr = t.browser.webRequest;
  const fire = (name, d) => wr[name].fire(d);
  fire('onBeforeRequest', { tabId: 5, requestId: 'f1', type: 'main_frame', frameId: 2, url: 'https://a.test/' });
  fire('onBeforeRequest', { tabId: 6, requestId: 'f2', type: 'main_frame', frameId: 2, url: 'https://a.test/' });
  const reqs = t.page.run('VIEWPORT_FRAME_REQS');
  assert.ok(reqs.get(5), 'the harness tab\'s frame request is noted');
  assert.equal(reqs.get(6), undefined, 'another tab\'s is not');
  assert.equal(reqs.get(5).get(2).parent, 0, 'a frame typed main_frame is a direct child of the harness');
});

// ---- D: Trusted Types ----------------------------------------------------------------------------

function mainWorldRun(domThrows, script = '1 + 1') {
  const t = bootPage({ allSites: true });
  const code = t.page.run('evalWrapperCode')(script, 'main');
  const listeners = {};
  const doc = {
    readyState: 'complete',
    addEventListener(name, fn) { listeners[name] = fn; },
    createElement() { return { set textContent(v) { if (domThrows) throw domThrows(); }, remove() {} }; },
    head: { appendChild() {} }
  };
  const vm = globalThis.process.mainModule ? null : null;
  void vm;
  return { code, doc, listeners };
}

test('D: under require-trusted-types-for \'script\' the main-world route is EVAL_UNAVAILABLE, not a SCRIPT_ERROR', async () => {
  const { code, doc } = mainWorldRun(() => new TypeError("This document requires 'TrustedScript' assignment."));
  const { default: nodeVm } = await import('node:vm');
  const ctx = nodeVm.createContext({ document: doc, Promise, JSON, String, Date, Math, window: { addEventListener() {} } });
  const result = await nodeVm.runInContext(code, ctx);
  assert.equal(result.unavailable, true);
  assert.match(result.error, /main-world eval is not possible on this page/);
  assert.match(result.error, /TrustedScript/);
  // and the handler turns that into the structured code
  assert.match(BG_SRC, /sendError\(id, result\.unavailable \? 'EVAL_UNAVAILABLE' : 'SCRIPT_ERROR', result\.error\)/);
});

test('D: any other error assigning the script stays the script\'s own error', async () => {
  const { code, doc } = mainWorldRun(() => new TypeError('something else entirely'));
  const { default: nodeVm } = await import('node:vm');
  const ctx = nodeVm.createContext({ document: doc, Promise, JSON, String, Date, Math, window: { addEventListener() {} } });
  const result = await nodeVm.runInContext(code, ctx);
  assert.equal(result.unavailable, undefined);
  assert.match(result.error, /something else entirely/);
});

// ---- E: screenshots --------------------------------------------------------------------------------

// A bitmap whose size is in its data URL, so loadImageEl hands back an image of that size.
const BMP = (w, h) => `data:image/png;base64,W${w}H${h}`;
class FakeImage {
  set src(v) {
    const m = /W(\d+)H(\d+)/.exec(String(v));
    this.naturalWidth = m ? Number(m[1]) : 0; this.naturalHeight = m ? Number(m[2]) : 0;
    Promise.resolve().then(() => this.onload && this.onload());
  }
}

function shotPage({ bitmap, dpr, scrollHeight = 1300, sy = 0 }) {
  const draws = [];
  const canvases = [];
  const doc = {
    createElement() {
      const c = { width: 0, height: 0, getContext() { return { drawImage: (...a) => draws.push(a) }; }, toDataURL: () => 'data:image/png;base64,STITCHED' };
      canvases.push(c);
      return c;
    }
  };
  const t = bootPage({ allSites: true, extra: { document: doc, Image: FakeImage } });
  t.page.run(`globalThis.__scrolls = [];
  execInTab = async function (tabId, d) {
    const code = d.code || '';
    if (code.includes('scrollHeight')) return [{ sh: ${scrollHeight}, cw: 800, ch: 600, iw: 800, ih: 600, dpr: ${dpr}, sx: 0, sy: ${sy} }];
    const m = /scrollTo\\((\\d+),(\\d+)\\)/.exec(code);
    if (m) { globalThis.__scrolls.push([Number(m[1]), Number(m[2])]); return [{ x: Number(m[1]), y: Number(m[2]) }]; }
    return [{ settled: true }];
  };`);
  t.browser.tabs.get = async (id) => ({ id, windowId: 1, active: true, url: 'https://example.org/', status: 'complete' });
  t.browser.tabs.captureVisibleTab = async () => BMP(bitmap[0], bitmap[1]);
  return { t, draws, canvases };
}

test('E1: a 1x bitmap on a 2x display and a 2x bitmap on a 2x display both stitch to the same page, because the scale is read off the bitmap', async () => {
  for (const [label, bitmap] of [['1x bitmap, dpr 2', [800, 600]], ['2x bitmap, dpr 2', [1600, 1200]], ['1x bitmap, dpr 1', [800, 600]]]) {
    const dpr = label.endsWith('dpr 1') ? 1 : 2;
    const { t, draws, canvases } = shotPage({ bitmap, dpr });
    const run = t.page.run('newCaptureRun')();
    const out = await t.page.run('captureRegion')(1, null, 'png', 90, 0, run);
    assert.equal(out.method, 'fullPage', label);
    assert.equal(canvases[0].width, 800 * dpr, label + ': the output is at the display scale');
    assert.equal(canvases[0].height, 1300 * dpr);
    assert.ok(draws.length >= 3, label + ': three bands for 1300 px at 600');
    for (const d of draws) {
      const [, sx, sy, sw, sh, dx, dy, dw, dh] = d;
      assert.equal(sx, 0, label);
      assert.equal(sw, bitmap[0], label + ': the whole bitmap width, not width x dpr');
      assert.ok(sy >= 0 && sy + sh <= bitmap[1] + 0.001, label + ': the source rectangle is inside the bitmap');
      assert.equal(dx, 0);
      assert.equal(dw, 800 * dpr, label);
      assert.ok(dh > 0);
    }
    // the bands tile the canvas with no seam and no overlap
    let y = 0;
    for (const d of draws) { assert.equal(d[6], y, label + ': band starts where the last ended'); y += d[8]; }
    assert.equal(y, 1300 * dpr, label);
  }
});

function tabFlip(t, { activeAfterFirst, activeAfterSecond }) {
  const state = { gets: 0, captures: 0, updates: [] };
  t.browser.tabs.get = async (id) => {
    state.gets++;
    // gets 1 is grabViewport's own read of the tab (active); then one per capture
    const active = state.gets === 1 ? true : (state.captures === 1 ? activeAfterFirst : activeAfterSecond);
    return { id, windowId: 1, active, url: 'https://example.org/' };
  };
  t.browser.tabs.captureVisibleTab = async () => { state.captures++; return BMP(100 + state.captures, 100); };
  t.browser.tabs.update = async (id, p) => { state.updates.push([id, p]); return { id }; };
  return state;
}

test('E2: a capture of a tab that is still active is returned after one capture', async () => {
  const t = bootPage({ allSites: true });
  const state = tabFlip(t, { activeAfterFirst: true, activeAfterSecond: true });
  const run = t.page.run('newCaptureRun')();
  const shot = await t.page.run('grabViewport')(run, 4, null, 'png', 90);
  assert.equal(state.captures, 1);
  assert.equal(shot.dataUrl, BMP(101, 100));
});

test('E2: if the user switched tabs during the capture, the target is brought back and the picture retaken once', async () => {
  const t = bootPage({ allSites: true });
  const state = tabFlip(t, { activeAfterFirst: false, activeAfterSecond: true });
  const run = t.page.run('newCaptureRun')();
  const shot = await t.page.run('grabViewport')(run, 4, null, 'png', 90);
  assert.equal(state.captures, 2, 'retaken');
  assert.equal(shot.dataUrl, BMP(102, 100), 'the second picture, not the first');
  assert.deepEqual(plain(state.updates), [[4, { active: true }]], 'the tab was brought back');
});

test('E2: two misses fail with the structured capture error and no picture', async () => {
  const t = bootPage({ allSites: true });
  const state = tabFlip(t, { activeAfterFirst: false, activeAfterSecond: false });
  const run = t.page.run('newCaptureRun')();
  const err = await t.page.run('grabViewport')(run, 4, null, 'png', 90).then(() => null, (e) => e);
  assert.ok(err, 'rejected');
  assert.equal(err.code, 'CAPTURE_STALLED');
  assert.match(err.message, /stopped being the active tab of its window/);
  assert.equal(state.captures, 2, 'retaken once, not for ever');
});

test('E2: the same check guards every band of a stitched shot', async () => {
  const { t } = shotPage({ bitmap: [800, 600], dpr: 1 });
  let captures = 0;
  let switched = false;
  t.browser.tabs.get = async (id) => {
    // the user switches away right after the SECOND capture, once
    const active = !(captures === 2 && !switched && (switched = true));
    return { id, windowId: 1, active, url: 'https://example.org/' };
  };
  t.browser.tabs.captureVisibleTab = async () => { captures++; return BMP(800, 600); };
  const run = t.page.run('newCaptureRun')();
  const out = await t.page.run('captureRegion')(1, null, 'png', 90, 0, run);
  assert.equal(out.pages, 3, 'three bands');
  assert.equal(captures, 4, 'the band that was taken while the tab was away was taken again');
});

// Round 4, item 8: the scroll position went back only when every band had been taken, so any error
// in the middle left the user's page scrolled to wherever the capture had got to.
test('capture: the scroll position is put back on every way out, and a restore that stalls cannot mask or hang the error', async () => {
  const causes = {
    'SITE_ACCESS_DENIED from captureVisibleTab': (t) => {
      t.browser.tabs.captureVisibleTab = async () => { throw new Error('Invalid call to tabs.captureVisibleTab(). This extension does not have access to this tab.'); };
      return (e) => assert.equal(e.code, 'SITE_ACCESS_DENIED');
    },
    'a tab switched away twice': (t) => {
      t.browser.tabs.get = async (id) => ({ id, windowId: 1, active: false, url: 'https://example.org/', status: 'complete' });
      t.browser.tabs.update = async (id) => ({ id });
      return (e) => assert.equal(e.code, 'CAPTURE_STALLED');
    },
    'WINDOW_NOT_PAINTED style failure': (t) => {
      t.browser.tabs.captureVisibleTab = async () => { const e = new Error('window is not painted'); e.code = 'WINDOW_NOT_PAINTED'; throw e; };
      return (e) => assert.equal(e.code, 'WINDOW_NOT_PAINTED');
    }
  };
  for (const [name, arrange] of Object.entries(causes)) {
    const { t } = shotPage({ bitmap: [800, 600], dpr: 1, sy: 250 });
    const check = arrange(t);
    const run = t.page.run('newCaptureRun')();
    const err = await t.page.run('captureRegion')(1, null, 'png', 90, 0, run).then(() => null, (e) => e);
    assert.ok(err, name + ': rejected');
    check(err);
    const scrolls = plain(t.page.run('globalThis.__scrolls'));
    assert.deepEqual(scrolls[scrolls.length - 1], [0, 250], name + ': the last scroll puts the page back where it was');
  }
  // success keeps doing it too, once, last
  {
    const { t } = shotPage({ bitmap: [800, 600], dpr: 1, sy: 250 });
    const out = await t.page.run('captureRegion')(1, null, 'png', 90, 0, t.page.run('newCaptureRun')());
    assert.equal(out.method, 'fullPage');
    const scrolls = plain(t.page.run('globalThis.__scrolls'));
    assert.deepEqual(scrolls[scrolls.length - 1], [0, 250]);
    assert.equal(scrolls.filter((s) => s[1] === 250).length, 1);
  }
  // a page that does not answer the restore: the capture's own error still comes out, after at most 2.5 s
  {
    const { t } = shotPage({ bitmap: [800, 600], dpr: 1, sy: 250 });
    t.browser.tabs.captureVisibleTab = async () => { throw new Error('boom'); };
    t.page.run(`{ const inner = execInTab; execInTab = (id, d) => (/scrollTo\\(0,250\\)/.test(d.code || '') ? new Promise(() => {}) : inner(id, d)); }`);
    const w = t.page.run('captureRegion')(1, null, 'png', 90, 0, t.page.run('newCaptureRun')()).then(() => null, (e) => e);
    let err = null; let finished = false;
    w.then((e) => { err = e; finished = true; });
    let ms = 0;
    for (let i = 0; i < 100 && !finished; i++) { t.page.clock.tick(100); ms += 100; await settle(); }
    assert.ok(finished, 'did not hang');
    assert.equal(err.message, 'boom', 'the original error is not masked');
    assert.ok(ms <= 3000, ms + ' ms');
  }
});

// Round 4, item 3: a tab on its way is ready in about a second, so the retries of a transient
// refusal spread over 3 s (500, 1000 and 1500 ms apart); every other failure keeps 150/300/450 ms.
test('executeScriptWithRetry: a transient refusal is retried over about 3 s, other errors keep the short backoff', async () => {
  for (const [label, error, tab, expectGaps] of [
    ['uncommitted tab', 'Invalid call to tabs.executeScript(). This extension does not have access to this tab.', { url: '', status: 'loading' }, [500, 1000, 1500]],
    ['committed after the refusal', 'Invalid call to tabs.executeScript(). This extension does not have access to this tab.', { url: 'https://a.test/', status: 'complete' }, [500, 1000, 1500]],
    ['an ordinary failure', 'Something went wrong in the page', { url: 'https://a.test/', status: 'complete' }, [150, 300, 450]]
  ]) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    const at = [];
    t.browser.tabs.executeScript = async () => { at.push(t.page.clock.now()); throw new Error(error); };
    t.browser.tabs.get = async (id) => ({ id, windowId: 1, title: '', ...tab });
    const w = t.page.run('executeScriptWithRetry')(3, { code: '1' }).then(() => null, (e) => e);
    let err = null; let finished = false;
    w.then((e) => { err = e; finished = true; });
    for (let i = 0; i < 100 && !finished; i++) { t.page.clock.tick(50); await settle(); }
    assert.ok(finished, label);
    // Each attempt is one probe (execInTab runs the access probe first on a tab it has not seen).
    const gaps = at.slice(1).map((x, i) => x - at[i]);
    assert.equal(gaps.length, 3, label);
    gaps.forEach((g, i) => assert.ok(g >= expectGaps[i] && g <= expectGaps[i] + 100, `${label}: gap ${i} was ${g}, wanted about ${expectGaps[i]}`));
    assert.ok(err && err.code === 'INJECT_FAILED', label + ': ' + (err && err.code));
  }
});

// Safari 27.0.1 run, item g: a granted page whose main thread was blocked for 40 s. page_eval was
// retried after the 25 s ceiling and answered at 39.7 s; page_snapshot's two injections (the
// toolkit file, then the call) had 25 s each and ran into the server's 30 s timeout.
test('a page busy past the 25 s ceiling: one busy error at the ceiling, no retry, no SITE_ACCESS code', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  let calls = 0;
  t.browser.tabs.executeScript = () => { calls++; return new Promise(() => {}); };
  t.browser.tabs.get = async (id) => ({ id, windowId: 1, title: 'A', url: 'https://a.test/', status: 'complete' });
  const started = t.page.clock.now();
  let err = null; let finished = false;
  t.page.run('executeScriptWithRetry')(3, { code: '1' }).then(() => { finished = true; }, (e) => { err = e; finished = true; });
  for (let i = 0; i < 1200 && !finished; i++) { t.page.clock.tick(50); await settle(); }
  assert.ok(finished, 'it ended');
  const ms = t.page.clock.now() - started;
  assert.ok(ms >= 24000 && ms <= 26500, ms + ' ms');
  assert.equal(calls, 1, 'not retried');
  assert.ok(err && err.busy === true && !err.code, String(err && err.message));
  assert.match(err.message, /busy or stuck/);
});

test('runAutomation: the toolkit file and the call share one 25 s ceiling', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  const at = [];
  t.browser.tabs.executeScript = (id, d) => {
    at.push(t.page.clock.now());
    // the file and the probe answer after 10 s of a busy page; the call itself never does
    if (d.file || d.code === '0') return new Promise((r) => t.page.clock.setTimeout(() => r([true]), 10000));
    return new Promise(() => {});
  };
  t.browser.tabs.get = async (id) => ({ id, windowId: 1, title: 'A', url: 'https://a.test/', status: 'complete' });
  const started = t.page.clock.now();
  let err = null; let finished = false;
  t.page.run('runAutomation')(3, 'snapshot', {}).then(() => { finished = true; }, (e) => { err = e; finished = true; });
  for (let i = 0; i < 1600 && !finished; i++) { t.page.clock.tick(50); await settle(); }
  assert.ok(finished, 'it ended');
  const ms = t.page.clock.now() - started;
  assert.ok(ms <= 26500, 'one ceiling for the whole request, not one per injection: ' + ms + ' ms');
  assert.ok(err && err.busy === true && !err.code, String(err && err.message));
});

test('page_eval (content.execute_script): the tab checks and the injection share one 25 s ceiling', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.get = async (id) => ({ id, windowId: 1, title: 'A', url: 'https://a.test/', status: 'complete' });
  // a busy page: the frame list takes 10 s, the injection never answers
  t.browser.webNavigation.getAllFrames = () => new Promise((r) => t.page.clock.setTimeout(() => r([{ frameId: 0, documentId: 'd1', url: 'https://a.test/' }]), 10000));
  t.browser.tabs.executeScript = () => new Promise(() => {});
  const r = await request(t, 'content.execute_script', { tabId: 5, script: 'document.title' });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.type, 'error');
  assert.ok(!/SITE_ACCESS/.test(reply.data.code || ''), String(reply.data.code));
  assert.match(reply.data.message, /busy or stuck/);
  assert.ok(ms <= 26500, ms + ' ms');
});

test('page_read (runContentRead): the driver, the Defuddle file and the second driver share one 25 s ceiling', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.get = async (id) => ({ id, windowId: 1, title: 'A', url: 'https://a.test/', status: 'complete' });
  let codeCalls = 0;
  t.browser.tabs.executeScript = (id, d) => {
    if (d.file) return Promise.resolve([true]);
    if (d.code === '0') return Promise.resolve([0]);
    codeCalls++;
    // a 15 MB page: the first driver answers after 10 s (it wants Defuddle), the second never does
    if (codeCalls === 1) return new Promise((r) => t.page.clock.setTimeout(() => r([{ __bpSync: true, value: { needsDefuddle: true } }]), 10000));
    return new Promise(() => {});
  };
  const started = t.page.clock.now();
  let err = null; let finished = false;
  t.page.run('runContentRead')(3, { format: 'markdown' }).then(() => { finished = true; }, (e) => { err = e; finished = true; });
  for (let i = 0; i < 1600 && !finished; i++) { t.page.clock.tick(50); await settle(); }
  assert.ok(finished, 'it ended');
  const ms = t.page.clock.now() - started;
  assert.ok(ms <= 26500, 'one ceiling for the read, not one per injection: ' + ms + ' ms');
  assert.ok(err && err.busy === true && !err.code, String(err && err.message));
});

// ---- F1: the baked port ---------------------------------------------------------------------------

test('F1: a baked config without a usable wsPort never dials, in particular never 8772', async () => {
  for (const baked of [
    'const BUILD_CONFIG = { wsHost: "localhost", testMode: true };',
    'const BUILD_CONFIG = { wsPort: "47872", testMode: true };',
    'const BUILD_CONFIG = { wsPort: 0, testMode: true };',
    'const BUILD_CONFIG = { wsPort: 70000, testMode: true };',
    'const BUILD_CONFIG = { wsPort: 1.5 };',
    'const BUILD_CONFIG = { wsPort: 8772, wsHost: "localhost", testMode: true };'
  ]) {
    const fetched = [];
    const t = bootPage({ config: baked, extra: { fetch: async (u) => { fetched.push(String(u)); throw new Error('no network'); } } });
    await settle();
    for (let i = 0; i < 5; i++) { t.page.clock.tick(5000); await settle(); }
    assert.equal(t.page.sockets.length, 0, baked + ' opened a socket: ' + t.page.sockets.map((s) => s.url));
    assert.ok(t.page.logs.some(([lvl, text]) => lvl === 'error' && /refusing to fall back to the live server port 8772/.test(text)),
      baked + ': says why');
    // Safari 27.0.1 run: the refusal used to be retried every second forever, with the toolbar on
    // "Connecting to ws://localhost:null…". It is final: one attempt, phase "stopped", the reason shown.
    assert.equal(t.page.logs.filter(([lvl, text]) => lvl === 'error' && /Failed to initialize/.test(text)).length, 1,
      baked + ': the refused bake is not retried');
    assert.equal(t.page.run('connectionPhase'), 'stopped', baked);
    assert.match(t.page.run('configRefused'), /no usable wsPort/, baked);

    // Round 4, item 1: the other ways in. The one-minute watchdog alarm and the popup's Reconnect
    // (a runtime message) used to dial CONFIG's default, the developer's live server.
    t.page.run('stoppedByUser = false; websocket = null;');
    const alarmListeners = t.browser.alarms.onAlarm.listeners;
    assert.ok(alarmListeners.length > 0, 'the watchdog registered itself');
    t.browser.alarms.onAlarm.fire({ name: 'browserplug-reconnect-watchdog' });
    await settle();
    let reply;
    t.browser.runtime.onMessage.fire({ action: 'forceReconnect' }, {}, (r) => { reply = r; });
    await settle();
    for (let i = 0; i < 5; i++) { t.page.clock.tick(5000); await settle(); }
    assert.equal(t.page.sockets.length, 0, baked + ': the alarm or the popup dialled ' + t.page.sockets.map((s) => s.url));
    assert.deepEqual(fetched, [], baked + ': nothing was fetched from any port');
    assert.ok(reply && reply.success === false && /no usable wsPort/.test(reply.error), 'the popup is told the Reconnect did nothing, and why');
    assert.equal(t.page.run('CONFIG.port'), null, 'no dialable port is left in CONFIG');
    // A token fetch started by hand is refused as well.
    assert.deepEqual(plain(await t.page.run('adoptServerToken')()), { ok: false, error: 'the configuration did not load' });
    assert.deepEqual(fetched, []);
  }
});

test('F1: an ordinary (unbaked) install still starts on 8772, and its watchdog and Reconnect dial it', async () => {
  const t = bootPage({});
  await settle();
  t.page.run('stoppedByUser = false; websocket = null;');
  const before = t.page.sockets.length;
  t.browser.alarms.onAlarm.fire({ name: 'browserplug-reconnect-watchdog' });
  await settle();
  assert.ok(t.page.sockets.length > before, 'the alarm dials');
  assert.equal(t.page.sockets[t.page.sockets.length - 1].url, 'ws://localhost:8772');
});

test('F1: a valid baked port is dialled, and a non-test bake may name any valid port', async () => {
  const t = bootPage({ config: 'const BUILD_CONFIG = { wsPort: 45123, wsHost: "localhost", testMode: true };' });
  await settle();
  assert.equal(t.page.sockets[0].url, 'ws://localhost:45123');
  const live = bootPage({ config: 'const BUILD_CONFIG = { wsPort: 8772 };' });
  await settle();
  assert.equal(live.page.sockets[0].url, 'ws://localhost:8772', 'only a TEST bake refuses the live port');
});

// ---- F2: a file that threw while loading ---------------------------------------------------------

test('F2: vendor/defuddle.js that threw on load is named in the read\'s fallback, and the read still answers', async () => {
  const t = bootPage({ allSites: true });
  t.page.run(`
    var __calls = [];
    actNavCommittedSince = async () => false;
    execInTab = async function (tabId, d) {
      __calls.push(d.file || d.code.slice(0, 30));
      if (d.file) return [null];
      if (d.code === 'typeof Defuddle') return ['undefined'];
      if (d.code.includes('needsDefuddle') && d.code.includes('typeof Defuddle === "undefined"')) return [{ needsDefuddle: true }];
      return [{ ok: true, format: 'text', content: 'plain', url: 'https://a.test/', pageState: {} }];
    };`);
  const r = await t.page.run('runContentRead')(1, { format: 'markdown' });
  assert.equal(r.ok, true, 'the read answers');
  assert.match(r.fallback, /defuddle failed: vendor\/defuddle\.js was injected into the tab but did not define Defuddle/);
});

// ---- F4: the test gate ----------------------------------------------------------------------------

test('F4: testHelpersEnabled does not throw when BUILD_CONFIG does not exist, and is false', () => {
  const start = BG_SRC.indexOf('async function testHelpersEnabled() {');
  const end = BG_SRC.indexOf('const TEST_ACTIONS_REFUSAL', start);
  const fn = new Function(`${BG_SRC.slice(start, end)}\nreturn testHelpersEnabled;`)();
  return fn().then((v) => assert.equal(v, false));
});

// ---- B4: the settle's selector poll ---------------------------------------------------------------

test('B4: waitForSettle\'s selector poll lets SITE_ACCESS_* through instead of re-injecting until its timeout', async () => {
  const t = bootPage({ allSites: false, origins: [] });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', status: 'complete', windowId: 1 });
  let injections = 0;
  t.page.run(`execInTab = async function () { globalThis.__inj = (globalThis.__inj || 0) + 1;
    const e = new Error('pending'); e.code = 'SITE_ACCESS_PENDING'; throw e; };`);
  const err = await t.page.run('waitForSettle')(1, { selector: '.x', quietMs: 0, skipNetwork: true, timeoutMs: 20000 })
    .then(() => null, (e) => e);
  assert.equal(err && err.code, 'SITE_ACCESS_PENDING');
  injections = t.page.run('globalThis.__inj');
  assert.equal(injections, 1, 'one injection, not one per poll');
});

test('B4: an ordinary injection error in the selector poll is still polled through', async () => {
  const t = bootPage({ allSites: true });
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', status: 'complete', windowId: 1 });
  t.page.run(`execInTab = async function () { globalThis.__n = (globalThis.__n || 0) + 1;
    if (globalThis.__n < 3) throw new Error('No window matching'); return [true]; };`);
  const w = t.page.run('waitForSettle')(1, { selector: '.x', quietMs: 0, skipNetwork: true, timeoutMs: 20000 });
  for (let i = 0; i < 20; i++) { await settle(); t.page.clock.tick(200); }
  const r = await w;
  assert.equal(r.settled, true);
});

// ---- F5: code nothing reaches ---------------------------------------------------------------------

test('F5: the detached-window and Android-only code is gone, and nothing refers to it', () => {
  assert.doesNotMatch(BG_SRC, /openDetachedInterface|androidFileUrlRefusal|detachedWindowId|isAndroidUi/);
});

// ---- the refused website: tabs open and navigate name it instead of timing out -------------------
//
// Measured on Safari 27 (run2-NOTES scenario f): with "Always Allow on Every Website" on and
// example.org set to Deny, `tabs open` took 8.3 s and said "did not commit ... about:blank", and
// `navigate` timed out at 15 s. The tab itself answers tabs.get at once with status "complete",
// url "" and title "", no webNavigation or webRequest event ever arrives, and a script is refused.
// A tab that is merely loading reads status "loading"; a restricted page has an address of its own.

// Moves the page's clock in 100 ms steps until `done` settles; returns its value and the fake ms spent.
async function pump(t, done, maxMs = 30000) {
  let value; let finished = false;
  done.then((v) => { value = v; finished = true; });
  const t0 = t.page.clock.now();
  for (let i = 0; i < maxMs / 100 && !finished; i++) { t.page.clock.tick(100); await settle(); }
  return { value, ms: t.page.clock.now() - t0, finished };
}

// A tab whose reads follow a script of [fromMs, tab] steps, measured from the first read.
function scriptedTab(t, id, steps) {
  let first = null;
  t.browser.tabs.get = async (tabId) => {
    if (first === null) first = t.page.clock.now();
    const at = t.page.clock.now() - first;
    let tab = steps[0][1];
    for (const [from, s] of steps) if (at >= from) tab = s;
    return { id: tabId, windowId: 1, ...tab };
  };
}
const REFUSED = { url: '', title: '', status: 'complete' };
const LOADING = { url: '', title: '', status: 'loading' };

test('refused: tabs open to a denied website answers SITE_ACCESS_DENIED naming the Websites settings, in about two seconds', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, url: '', title: '', status: 'loading', ...o, url: '' });
  scriptedTab(t, 9, [[0, LOADING], [1000, REFUSED]]);
  const r = await request(t, 'tabs.create', { url: 'https://example.org/' });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.type, 'error');
  assert.equal(reply.data.code, 'SITE_ACCESS_DENIED');
  assert.match(reply.data.message, /Settings > Websites > Extensions/);
  assert.match(reply.data.message, /after the navigation to https:\/\/example\.org\//);
  assert.match(reply.data.message, /tab 9 and is still open/);
  assert.ok(ms >= 2000 && ms <= 3000, `loading for 1 s, refused for the 1 s confirmation: ${ms} ms, not the 8 s budget`);
});

test('refused: the same tab under partial access names the all-sites grant, not the Websites settings', async () => {
  const t = bootPage({ allSites: false, origins: ['https://other.test/*'] });
  await t.page.run('browserplugSiteAccess.ready()');
  assert.equal(t.page.run('browserplugSiteAccess.state()'), 'partial');
  const tt = bootPage({ allSites: false, origins: ['https://other.test/*'], fakeDate: true });
  await tt.page.run('browserplugSiteAccess.ready()');
  tt.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, url: '', status: 'loading', ...o, url: '' });
  scriptedTab(tt, 9, [[0, LOADING], [500, REFUSED]]);       // a dismissed prompt: Escape records Deny
  const r = await request(tt, 'tabs.create', { url: 'https://example.org/' });
  const { value: reply } = await pump(tt, r.done);
  assert.equal(reply.data.code, 'SITE_ACCESS_DENIED');
  assert.match(reply.data.message, /click "Always Allow on Every Website"/);
});

test('refused: a normal load that is only slow to commit (loading with no address for 3 s, then the page) succeeds', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'loading', ...o, url: '' });
  scriptedTab(t, 9, [[0, LOADING], [3000, { url: 'https://slow.test/', title: 'Slow', status: 'complete' }]]);
  const r = await request(t, 'tabs.create', { url: 'https://slow.test/' });
  const clock = t.page.clock;
  let committedFired = false;
  const done = r.done;
  const fire = setInterval(() => {}, 1000); clearInterval(fire);
  let reply; let finished = false;
  done.then((v) => { reply = v; finished = true; });
  for (let i = 0; i < 200 && !finished; i++) {
    clock.tick(100); await settle();
    if (!committedFired && clock.now() >= 3000) {
      committedFired = true;
      t.browser.webNavigation.onCommitted.fire({ tabId: 9, frameId: 0, url: 'https://slow.test/', timeStamp: Date.now() });
    }
  }
  assert.equal(reply.type, 'response', JSON.stringify(reply.data).slice(0, 160));
  assert.equal(reply.data.tab.url, 'https://slow.test/');
  assert.equal(reply.data.tab.navPending, undefined, 'no failure noted');
});

test('refused: loading for a long time with no address is never read as a refusal (it times out as before)', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'loading', ...o, url: '' });
  scriptedTab(t, 9, [[0, LOADING]]);
  const r = await request(t, 'tabs.create', { url: 'https://hang.test/' });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.type, 'response');
  assert.equal(reply.data.tab.navTimedOut, true, 'the 8 s commit timeout, unchanged');
  assert.ok(ms >= 8000);
});

test('refused: a restricted page (the start page, an extension page) has an address and is not a refusal', async () => {
  for (const tab of [{ url: 'favorites://', title: 'Start Page', status: 'complete' },
    { url: 'safari-web-extension://TEST/popup/popup.html', title: '', status: 'complete' }]) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'complete', ...o, url: '' });
    scriptedTab(t, 9, [[0, tab]]);
    const r = await request(t, 'tabs.create', { url: 'https://example.org/' });
    const { value: reply } = await pump(t, r.done);
    assert.equal(reply.type, 'response', tab.url);
    assert.equal(reply.data.tab.navTimedOut, true, tab.url + ': the old timeout, not a denial');
  }
});

// The sliced twins replace navigationHeard with a stub that says yes (harness SAFARI_PRELUDE), so
// the real one is pinned here, against the page's own TAB_NAV and TAB_REQUESTS.
test('navigationHeard (the real one): a commit, a failure or a request since the call, with 100 ms of leeway, and nothing else', () => {
  const t = bootPage({});
  const heard = t.page.run('navigationHeard');
  const nav = t.page.run('TAB_NAV');
  const reqs = t.page.run('TAB_REQUESTS');
  assert.equal(heard(7, 1000), false, 'nothing known of the tab');
  nav.set(7, { lastCommitted: 500 });
  assert.equal(heard(7, 1000), false, 'a commit from long before');
  nav.set(7, { lastCommitted: 950 });
  assert.equal(heard(7, 1000), true, 'a commit within 100 ms before the call counts');
  nav.set(7, { lastNavErrorAt: 1200 });
  assert.equal(heard(7, 1000), true, 'a failure');
  nav.set(7, {});
  reqs.set(7, [{ start: 400 }]);
  assert.equal(heard(7, 1000), false, 'an older request');
  reqs.set(7, [{ start: 400 }, { start: 1001 }]);
  assert.equal(heard(7, 1000), true, 'a request since');
  assert.equal(heard(8, 1000), false, 'another tab');
});

test('refused: anything heard of the tab (a request or a commit since the navigation began) means it is not refused', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'loading', ...o, url: '' });
  scriptedTab(t, 9, [[0, REFUSED]]);
  const r = await request(t, 'tabs.create', { url: 'https://example.org/' });
  await settle();
  t.browser.webRequest.onBeforeRequest.fire({ tabId: 9, requestId: 'q1', type: 'main_frame', frameId: 0,
    url: 'https://example.org/', method: 'GET', timeStamp: Date.now() });
  const { value: reply } = await pump(t, r.done);
  assert.equal(reply.type, 'response', 'a request for the tab arrived: it is a load, not a refusal');
});

test('refused: navigate to a denied website fails SITE_ACCESS_DENIED in about a second, not at the 15-20 s settle timeout', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, REFUSED]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://example.org/' });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.type, 'error');
  assert.equal(reply.data.code, 'SITE_ACCESS_DENIED');
  assert.match(reply.data.message, /after the navigation to https:\/\/example\.org\//);
  assert.match(reply.data.message, /Settings > Websites > Extensions/);
  assert.ok(ms <= 2500, ms + ' ms');
});

test('refused: reload, back and forward onto a denied website are recognised the same way', async () => {
  for (const op of ['reload', 'back', 'forward']) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.reload = async () => {}; t.browser.tabs.goBack = async () => {}; t.browser.tabs.goForward = async () => {};
    scriptedTab(t, 5, [[0, REFUSED]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, op });
    const { value: reply, ms } = await pump(t, r.done);
    assert.equal(reply.data.code, 'SITE_ACCESS_DENIED', op);
    assert.ok(ms <= 2500, op + ' ' + ms + ' ms');
  }
});

// Round 4, item 5a: a blank tab given an address Safari hands to another application, or one that
// is not a page at all, stays blank and complete with nothing heard. That is the refused signature
// and it is not one: the rule belongs to http(s) addresses and to reload, back and forward.
test('refused: a goto to mailto:, tel:, a custom scheme or javascript: is never read as a refusal', async () => {
  for (const url of ['mailto:a@b.test', 'tel:+48123456789', 'myapp://open/1', 'javascript:void(0)', 'about:blank']) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.update = async (id, p) => ({ id, ...p });
    scriptedTab(t, 5, [[0, REFUSED]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, url, timeoutMs: 6000 });
    const { value: reply } = await pump(t, r.done);
    assert.notEqual(reply.data && reply.data.code, 'SITE_ACCESS_DENIED', url);
  }
  for (const url of ['mailto:a@b.test', 'tel:+48123456789', 'myapp://open/1']) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'complete', ...o, url: '' });
    scriptedTab(t, 9, [[0, REFUSED]]);
    const r = await request(t, 'tabs.create', { url });
    const { value: reply } = await pump(t, r.done);
    assert.notEqual(reply.data && reply.data.code, 'SITE_ACCESS_DENIED', 'tabs open ' + url);
  }
  // upper case scheme and leading space are still a web address
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, REFUSED]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'HTTPS://example.org/' });
  assert.equal((await pump(t, r.done)).value.data.code, 'SITE_ACCESS_DENIED');
});

test('isWebAddress is http(s) only', () => {
  const t = bootPage({});
  const f = t.page.run('isWebAddress');
  for (const u of ['http://a.test', 'https://a.test/x', ' HTTPS://A.TEST']) assert.equal(f(u), true, u);
  for (const u of ['mailto:x@y.test', 'tel:1', 'javascript:1', 'about:blank', 'file:///x', 'ftp://a.test', '', undefined, null, 5]) {
    assert.equal(f(u), false, String(u));
  }
});

// Round 4, item 5b: a tab that already shows page A. What Safari does when the navigation goes to
// a refused website is unmeasured: the tab may go blank (the signature above), or keep reading A.
// The code says what it can know in each case and invents nothing in the second.
test('refused: from a tab showing page A that then reads blank and complete with nothing heard, it is the refusal', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, { url: 'https://a.test/', title: 'A', status: 'complete' }], [50, REFUSED]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://example.org/' });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.data.code, 'SITE_ACCESS_DENIED');
  assert.ok(ms <= 2500, ms + ' ms');
});

test('refused: from a tab showing page A that keeps reading A, nothing is called a denial; it times out and says the tab did not move', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, { url: 'https://a.test/', title: 'A', status: 'complete' }]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://example.org/', timeoutMs: 5000 });
  const { value: reply, ms } = await pump(t, r.done);
  assert.equal(reply.type, 'response', 'no SITE_ACCESS error invented');
  assert.equal(reply.data.timedOut, true);
  assert.equal(reply.data.url, 'https://a.test/', 'the landing is still A');
  assert.equal(reply.data.urlBefore, 'https://a.test/', 'with the url from before, so the server says the navigation did not take effect');
  assert.ok(ms >= 5000);
});

// Safari 27.0.1 run, item e: a goto to mailto:, tel:, a custom scheme or javascript: raises no event
// and leaves the tab on what it showed; navigate waited its whole 20 s and said "timed out" as
// well as "did not take effect". Silence on the same page for 1.5 s now ends the wait.
test('a goto to a non-web address that changes nothing ends after about 1.5 s: not timed out, not settled, still on the page', async () => {
  for (const url of ['mailto:a@b.test', 'tel:+48123456789', 'myapp://open/1', 'javascript:void(0)']) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.update = async (id, p) => ({ id, ...p });
    scriptedTab(t, 5, [[0, { url: 'favorites://', title: 'Start Page', status: 'complete' }]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, url, timeoutMs: 20000 });
    const { value: reply, ms } = await pump(t, r.done);
    assert.equal(reply.type, 'response', url);
    assert.notEqual(reply.data.timedOut, true, url);
    assert.notEqual(reply.data.settled, true, url + ': nothing loaded, so it is not a settled load');
    assert.equal(reply.data.noEffect, true, url);
    assert.equal(reply.data.url, 'favorites://', url);
    assert.equal(reply.data.urlBefore, 'favorites://', url + ': the server says the navigation did not take effect');
    assert.ok(ms >= 1500 && ms <= 3000, `${url}: ${ms} ms`);
  }
  // a web address that changes nothing keeps the full wait (the refusal rule and the timeout own it)
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, { url: 'https://a.test/', title: 'A', status: 'complete' }]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://b.test/', timeoutMs: 5000 });
  const { value: reply } = await pump(t, r.done);
  assert.equal(reply.data.timedOut, true);
  assert.notEqual(reply.data.noEffect, true);
});

// Round 4, item 10c: Firefox and Chrome navigate again on a goto to the address the tab is on,
// and answer. Safari raises no event and the address does not change, so the wait ran to its
// timeout for something that could not happen.
test('goto to the address the tab is already on settles after about 1.5 s of silence, not at the timeout', async () => {
  for (const url of ['https://a.test/page', 'https://a.test/page#frag', 'https://A.test:443/page']) {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.update = async (id, p) => ({ id, ...p });
    const onTab = url.includes('#') ? url : 'https://a.test/page';
    scriptedTab(t, 5, [[0, { url: onTab, title: 'A', status: 'complete' }]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, url, timeoutMs: 20000 });
    const { value: reply, ms } = await pump(t, r.done);
    assert.equal(reply.type, 'response', url);
    assert.equal(reply.data.settled, true, url);
    assert.notEqual(reply.data.timedOut, true, url);
    assert.ok(ms >= 1500 && ms <= 4000, `${url}: ${ms} ms`);
    assert.equal(reply.data.urlBefore, onTab);
  }
});

test('goto to the current address does not settle early when anything is heard (a reload that did start), nor for a different address', async () => {
  // a request heard for the tab: the 1.5 s shortcut is off
  {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.update = async (id, p) => ({ id, ...p });
    scriptedTab(t, 5, [[0, { url: 'https://a.test/page', title: 'A', status: 'complete' }]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://a.test/page', timeoutMs: 6000 });
    await settle();
    t.browser.webRequest.onBeforeRequest.fire({ tabId: 5, requestId: 'q1', type: 'main_frame', frameId: 0,
      url: 'https://a.test/page', method: 'GET', timeStamp: Date.now() });
    const { value: reply, ms } = await pump(t, r.done);
    assert.ok(ms >= 5900 || reply.data.settled !== true, `the shortcut was not taken (${ms} ms, settled ${reply.data.settled})`);
  }
  // a different address that the tab keeps not reaching is not the same-address case
  {
    const t = bootPage({ allSites: true, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.update = async (id, p) => ({ id, ...p });
    scriptedTab(t, 5, [[0, { url: 'https://a.test/page', title: 'A', status: 'complete' }]]);
    const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://b.test/', timeoutMs: 6000 });
    const { value: reply } = await pump(t, r.done);
    assert.equal(reply.data.timedOut, true);
  }
});

test('refused: a navigate that is slow to start (complete and empty for 0.5 s, then loading, then the page) is not a refusal', async () => {
  const t = bootPage({ allSites: true, fakeDate: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.update = async (id, p) => ({ id, ...p });
  scriptedTab(t, 5, [[0, REFUSED], [500, LOADING], [4000, { url: 'https://slow.test/', title: 'Slow', status: 'complete' }]]);
  const r = await request(t, 'navigation.navigate', { tabId: 5, url: 'https://slow.test/', wait: 'load' });
  let fired = false;
  let reply; let finished = false;
  r.done.then((v) => { reply = v; finished = true; });
  for (let i = 0; i < 300 && !finished; i++) {
    t.page.clock.tick(100); await settle();
    if (!fired && t.page.clock.now() >= 4000) {
      fired = true;
      t.browser.webNavigation.onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://slow.test/', timeStamp: Date.now() });
    }
  }
  assert.equal(reply.type, 'response', JSON.stringify(reply.data).slice(0, 200));
  assert.equal(reply.data.url, 'https://slow.test/');
});

test('none and partial access with a tab that never answers: the existing SITE_ACCESS_PENDING path, unchanged', async () => {
  for (const opts of [{ allSites: false, origins: [] }, { allSites: false, origins: ['https://other.test/*'] }]) {
    const t = bootPage({ ...opts, fakeDate: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.create = async (o) => ({ id: 9, windowId: 1, status: 'loading', ...o, url: '' });
    t.browser.tabs.get = () => new Promise(() => {});           // a never-answered site: tabs.get hangs
    const r = await request(t, 'tabs.create', { url: 'https://example.org/' });
    const { value: reply, ms } = await pump(t, r.done);
    assert.equal(reply.data.code, 'SITE_ACCESS_PENDING');
    assert.ok(ms >= 3000 && ms < 4000, String(ms));
  }
});
