/*
 * The GLUE of multi-size screenshots in extension-chromium/background.js: the harness registry
 * (kept in storage.session across a service worker restart), the touch registration, the
 * viewports.prepare and viewports.capture handlers, the mirroring of page_act, the viewport that a
 * window resize and an ordinary screenshot report, and the lines in the message router and in
 * content.act that reach them.
 *
 * Chromium differs from Gecko in the capture: captureVisibleTab sees the active tab's viewport,
 * so the glue brings the harness to the front, packs the frames into passes, places them with a
 * CSS transform and crops each picture out of the shot. The twin of tests/js/viewports-glue.test.mjs
 * (same fake browser, same questions) plus the parts only this engine has. Nothing here runs a
 * real Chrome: the pass geometry is pinned by numbers, and the first live run is the integration
 * suite's job.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../../extension-gecko/viewports.js';

const BG_SRC = fs.readFileSync(new URL('../../extension-chromium/background.js', import.meta.url), 'utf8');
const V = globalThis.BrowserplugViewports;

function slice(startMarker, endMarker) {
  const start = BG_SRC.indexOf(startMarker);
  const end = BG_SRC.indexOf(endMarker, start + 1);
  assert.ok(start >= 0 && end > start, `${startMarker} .. ${endMarker} moved in background.js`);
  return BG_SRC.slice(start, end);
}
// The time limits are shrunk so a test of a page that never finishes loading takes milliseconds,
// not the seconds of the real constants. A test that needs the setup or capture limit short sets
// globalThis.__PREPARE_MS, globalThis.__CAPTURE_MS or globalThis.__SOFT_MARGIN first.
function glueSlice() {
  const text = slice('// ---- viewports (multi-size screenshots', '// ---- end viewports ----');
  for (const name of ['VIEWPORT_LOAD_MS = 15000', 'VIEWPORT_STUCK_MS = 3000', 'VIEWPORT_GRACE_MS = 600', 'VIEWPORT_PREPARE_MS = 45000',
                      'VIEWPORT_CAPTURE_MS = 40000', 'VIEWPORT_SOFT_MARGIN_MS = 8000']) {
    assert.ok(text.includes(`const ${name};`), `the constant ${name} moved`);
  }
  return text.replace('const VIEWPORT_LOAD_MS = 15000;', 'const VIEWPORT_LOAD_MS = 40;')
    .replace('const VIEWPORT_STUCK_MS = 3000;', 'const VIEWPORT_STUCK_MS = 20;')
    .replace('const VIEWPORT_GRACE_MS = 600;', 'const VIEWPORT_GRACE_MS = 5;')
    .replace('const VIEWPORT_PREPARE_MS = 45000;', `const VIEWPORT_PREPARE_MS = ${globalThis.__PREPARE_MS || 45000};`)
    .replace('const VIEWPORT_CAPTURE_MS = 40000;', `const VIEWPORT_CAPTURE_MS = ${globalThis.__CAPTURE_MS || 40000};`)
    .replace('const VIEWPORT_SOFT_MARGIN_MS = 8000;', `const VIEWPORT_SOFT_MARGIN_MS = ${globalThis.__SOFT_MARGIN || 8000};`);
}

const SOURCE = { id: 1, url: 'https://shop.example/p?x=1#h', windowId: 9, index: 3, active: true, status: 'complete' };
const STORE_KEY = 'browserplugViewportHarness';

// A browser with one source tab, and a page that answers viewports.js's functions by name.
function world(opts = {}) {
  const log = { created: [], updated: [], removed: [], registered: [], unregistered: [], captures: [], calls: [],
                sent: [], acts: [], events: [], worlds: {}, stored: [] };
  const state = {
    nextTab: 100, shell: null, keep: opts.keep !== false, installFailures: opts.installFailures || 0,
    touchBad: opts.touchBad || 0, maxScroll: opts.maxScroll, frames: null,
    registerFails: !!opts.registerFails, captureFails: opts.captureFails || [],
    registeredScripts: (opts.registeredScripts || []).map((id) => ({ id })),
    session: opts.session || {}, staged: null, lastStage: null, viewportInfo: opts.viewportInfo || { cw: 1167, ch: 799, dpr: 1.25 },
    scroll: {}, gen: null, shells: new Map(), probes: 0,
  };
  const tabs = new Map([[1, { ...SOURCE, url: opts.sourceUrl || SOURCE.url }]]);
  for (const t of opts.existingTabs || []) tabs.set(t.id, t);
  const removedListeners = [];
  const webListeners = { onBeforeRequest: [], onCompleted: [], onErrorOccurred: [], onHeadersReceived: [] };
  const webErrListeners = webListeners.onErrorOccurred;
  const framesFor = (cfg) => cfg.frames.map((f) => ({
    index: f.index, state: 'ready', ...(opts.noFrameIds ? {} : { frameId: 500 + f.index }), url: cfg.sourceUrl, readyState: 'complete',
    viewport: { w: f.w, h: f.h, dpr: 1.25 }, contentHeight: (opts.heights && opts.heights[f.index]) || opts.contentHeight || 2000,
  }));
  // The shell a tab shows: none when a test blanked state.shell (a page took the tab over), else the
  // one built in that tab (state.shells), else state.shell. A test makes one tab foreign with
  // state.shells.set(id, null).
  const shellOf = (tabId) => (state.shell === null ? null : (state.shells.has(tabId) ? state.shells.get(tabId) : state.shell));
  const handlers = {
    pageInstallShell(cfg, tabId) {
      log.events.push('install');
      log.calls.push(['install', cfg]);
      if (state.installFailures > 0) { state.installFailures--; return { ok: false, reason: 'the tab is at https://other.example, not ' + cfg.origin }; }
      state.shell = cfg;
      state.shells.set(tabId, cfg);
      state.gen = cfg.gen;
      if (opts.afterInstall) opts.afterInstall({ webErrListeners, webListeners, state, tabs });
      return { ok: true, count: cfg.frames.length, swept: false };
    },
    pageProbeFrames(arg, tabId) {
      log.calls.push(['probe']);
      state.probes++;
      if (state.onProbe) state.onProbe(state.probes);
      if (opts.probeThrows && opts.probeThrows()) throw new Error('the page did not answer');
      if (opts.probeDelay) return new Promise((r) => setTimeout(r, opts.probeDelay)).then(() => handlers.probeNow(tabId));
      return handlers.probeNow(tabId);
    },
    probeNow(tabId) {
      const cfg = shellOf(tabId);
      return { shell: !!cfg, token: cfg ? cfg.token : null, laid: opts.laid !== false, frames: state.frames || (cfg ? framesFor(cfg) : []) };
    },
    pageSettleFrames(cfg) { log.calls.push(['settle', cfg]); return { settled: true }; },
    pageScrollFrames(items, tabId) {
      log.calls.push(['scroll', items]);
      return items.map((i) => {
        const f = (shellOf(tabId) || state.shell).frames.find((x) => x.index === i.index);
        if (f) state.scroll[i.index] = Math.min(i.y, state.maxScroll ?? 1e9);
        return f ? { index: i.index, scrollY: state.scroll[i.index], rect: { x: 16, y: 16 + i.index * 4000, w: f.w, h: f.h } }
                 : { index: i.index, missing: true };
      });
    },
    pageStage(cfg) {
      log.calls.push(['stage', cfg.items, cfg.gen]);
      if (cfg.gen != null && state.gen != null && cfg.gen !== state.gen) return { stale: true };
      state.staged = cfg.items;
      return { ...state.viewportInfo };
    },
    pageUnstage(cfg) {
      log.calls.push(['unstage', cfg.sizes, cfg.gen]);
      if (cfg.gen != null && state.gen != null && cfg.gen !== state.gen) return false;
      state.staged = null;
      return true;
    },
    pageCheckTouch(indices) {
      log.calls.push(['checkTouch', indices]);
      if (opts.touchCheckFails) throw new Error('the frame is gone');
      const bad = state.touchBad > 0; if (bad) state.touchBad--;
      return indices.map((index) => ({ index, ok: !bad }));
    },
    pageReloadFrames(indices) { log.calls.push(['reload', indices]); return true; },
    pageScrollbars(cfg) { log.calls.push(['scrollbars', cfg]); return cfg.indices; },
    pageMeasureViewport() { return opts.viewport === undefined ? { w: 494, h: 601, dpr: 1 } : opts.viewport; },
  };
  const answerFunc = (injection) => {
    const fn = injection.func;
    log.worlds[fn.name] = injection.world;
    if (fn.name === 'pageFrameIndex') {
      // every frame of the tab answers, the top one with null; opts.unreadable lists frames that cannot reach their holder
      log.calls.push(['frameIds', injection.target.allFrames]);
      const cfg = shellOf(injection.target.tabId);
      return [{ frameId: 0, result: null }].concat(cfg ? cfg.frames.filter((f) => !(opts.unreadable || []).includes(f.index))
        .map((f) => ({ frameId: 500 + f.index, result: f.index })) : []);
    }
    return [{ result: handlers[fn.name]((injection.args || [])[0], injection.target.tabId) }];
  };
  const browser = {
    tabs: {
      get: async (id) => { const t = tabs.get(id); if (!t) throw new Error('No tab with id ' + id); return { ...t }; },
      create: async (o) => {
        log.created.push(o); log.events.push('create');
        const t = { id: state.nextTab++, url: o.url, windowId: o.windowId, active: false, status: 'complete' };
        tabs.set(t.id, t);
        return { ...t };
      },
      update: async (id, o) => { if (o.url && tabs.get(id)) tabs.get(id).discarded = false; log.updated.push([id, o]); log.events.push('update ' + id + ' ' + JSON.stringify(o)); if (o.url) tabs.get(id).url = o.url; },
      remove: async (id) => { log.removed.push(id); tabs.delete(id); },
      query: async () => [{ id: 1 }],
      onRemoved: { addListener: (fn) => removedListeners.push(fn) },
    },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => webListeners.onBeforeRequest.push(fn) },
      onCompleted: { addListener: (fn) => webListeners.onCompleted.push(fn) },
      onErrorOccurred: { addListener: (fn) => webErrListeners.push(fn) },
      onHeadersReceived: { addListener: (fn, filter, extra) => { webListeners.onHeadersReceived.push(fn); log.headerSpec = extra; } },
    },
    webNavigation: { getAllFrames: async () => {
      state.measures = (state.measures || 0) + 1;
      if (state.onMeasure) state.onMeasure(state.measures);
      return opts.allFrames || [];
    } },
    scripting: {
      executeScript: async (injection) => answerFunc(injection),
      registerContentScripts: async (list) => {
        log.events.push('register');
        if (state.registerFails) throw new Error('registerContentScripts is not allowed here');
        log.registered.push(...list);
        state.registeredScripts.push(...list.map((s) => ({ id: s.id })));
      },
      getRegisteredContentScripts: async (f) => state.registeredScripts.filter((s) => !f || !f.ids || f.ids.includes(s.id)),
      unregisterContentScripts: async (f) => {
        log.unregistered.push(...f.ids);
        state.registeredScripts = state.registeredScripts.filter((s) => !f.ids.includes(s.id));
      },
    },
    storage: {
      onChanged: { addListener() {} },
      sync: { get: async (d) => ({ ...d, keepViewportTab: state.keep }) },
    },
  };
  const chrome = {
    storage: {
      session: {
        get: async (d) => ({ ...d, ...state.session }),
        set: async (items) => { log.stored.push(items); Object.assign(state.session, JSON.parse(JSON.stringify(items))); },
      },
    },
  };
  // captureVisibleTab: what the shot shows is what the last stage put in the viewport
  const canvases = [];
  class FakeOffscreen {
    constructor(w, h) {
      this.w = w; this.h = h;
      this.ctx = { calls: [], fillRect() {}, fillText() {}, measureText: (t) => ({ width: t.length * 5 }),
        save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
        drawImage(...a) { this.calls.push(a); } };
      canvases.push(this);
    }
    getContext() { return this.ctx; }
    async convertToBlob(o) { return { type: o.type, quality: o.quality }; }
  }
  const env = {
    browser, chrome, OffscreenCanvas: FakeOffscreen, globalThis: { BrowserplugViewports: V },
    executeScriptWithRetry: async (injection) => {
      const t = tabs.get(injection.target.tabId);
      if (t && t.discarded) throw new Error('the tab is discarded');
      return answerFunc(injection);
    },
    waitForCommit: async (tabId, since, ms) => {
      const url = tabs.get(tabId) && tabs.get(tabId).url;
      return { committed: !(opts.noCommit && opts.noCommit(url)), url };
    },
    humanizeNetError: (e) => 'humanized ' + e,
    resolveTabId: async (data) => { if (data.tabId == null) data.tabId = 1; return data.tabId; },
    ACT_MIN_STEP_MS: 1200,
    isPrivilegedUrl: (u) => !u || /^(about|chrome|moz-extension|edge|chrome-extension):/.test(u),
    runActSteps: async (tabId, data, frameId) => { log.acts.push({ tabId, frameId, budgetMs: data.budgetMs, steps: data.steps, at: Date.now() }); return { ok: true, frameId }; },
    sendResponse: (id, action, data) => log.sent.push({ ok: true, id, action, data }),
    sendError: (id, code, message, details) => log.sent.push({ ok: false, id, code, message, details }),
    raceCapture: (p) => p,
    captureVisiblePaced: async (windowId, o) => {
      if (state.captureFails.length) { const e = state.captureFails.shift(); if (e) { const err = new Error(e); throw err; } }
      if (opts.captureDelay) await new Promise((r) => setTimeout(r, opts.captureDelay));
      if (state.onCapture) { const f = state.onCapture; state.onCapture = null; await f(); }
      log.captures.push({ windowId, ...o, staged: state.staged, scrolls: { ...state.scroll }, at: Date.now() });
      return 'shot:' + log.captures.length;
    },
    loadBitmap: async (url) => ({ url, shot: log.captures[Number(url.slice(5)) - 1], width: Math.round(state.viewportInfo.cw * state.viewportInfo.dpr), height: Math.round(state.viewportInfo.ch * state.viewportInfo.dpr) }),
    blobToDataURL: async (blob) => `data:${blob.type};q=${blob.quality}`,
  };
  // eslint-disable-next-line no-new-func
  const mod = new Function(...Object.keys(env), `
    ${glueSlice()}
    return { VIEWPORT_HARNESS, VIEWPORT_BY_SOURCE, VIEWPORT_TOUCH, VIEWPORT_FRAME_REQS, viewportPrepare, viewportCapture,
             viewportMirrorAct, viewportTouched, viewportExpectHarness, viewportCloseIfOurs, viewportMakeRoom, viewportHold, viewportRelease, viewportOwnership, viewportOfWindow, handleViewportsAction, viewportReady, viewportIsHarness, viewportSerial };
  `)(...Object.values(env));
  return { ...mod, log, state, tabs, removedListeners, webErrListeners, webListeners, canvases };
}

const prepare = (w, viewports, extra = {}) => w.viewportPrepare({ tabId: 1, viewports, fullPage: false, ...extra });
const PHONE = { w: 375, h: 812 };
const DESKTOP = { w: 1280, h: 800 };
const settleTimers = () => new Promise((r) => setTimeout(r, 0));

// ---- viewports.prepare ----------------------------------------------------------------------

test('prepare opens one background tab next to the source, on the origin, and builds the shell in it', async () => {
  const w = world();
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.deepEqual(w.log.created, [{ active: false, url: 'https://shop.example/robots.txt', windowId: 9, index: 4 }]);
  const install = w.log.calls.find((c) => c[0] === 'install')[1];
  assert.equal(install.origin, 'https://shop.example');
  assert.equal(install.sourceUrl, SOURCE.url);
  assert.deepEqual(install.frames.map((f) => [f.index, f.label, f.w, f.h, f.touch, f.name]),
    [[0, 'A', 375, 812, false, ''], [1, 'B', 1280, 800, false, '']]);
  assert.equal(r.harnessTabId, 100);
  assert.equal(r.reused, false);
  assert.deepEqual(r.frames[0], { index: 0, label: 'A', w: 375, h: 812, touch: false, frameId: 500, url: SOURCE.url, ok: true,
    viewport: { w: 375, h: 812, dpr: 1.25 }, contentHeight: 2000 });
  assert.deepEqual(w.log.removed, []);
  assert.deepEqual(w.log.updated, [], 'the source tab is never changed');
});

test('the shell is built in the main world (it stops the seed page\'s timers), everything else is read in the isolated world', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }], { fullPage: true });
  assert.equal(w.log.worlds.pageInstallShell, 'MAIN');
  assert.equal(w.log.worlds.pageCheckTouch, 'MAIN', 'the touch check reads the page\'s own navigator');
  assert.equal(w.log.worlds.pageProbeFrames, 'ISOLATED', 'chrome.runtime.getFrameId needs the extension world');
  assert.equal(w.log.worlds.pageSettleFrames, 'ISOLATED');
  assert.equal(w.log.worlds.pageScrollFrames, 'ISOLATED');
});

test('a second shot of the same source tab rebuilds the frames in the same harness tab', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.equal(w.log.created.length, 1);
  assert.equal(r.reused, true);
  assert.equal(r.frames.length, 2);
});

test('with no sizes, prepare on a harness re-measures it; on any other tab it says so and creates nothing', async () => {
  const w = world();
  await assert.rejects(() => w.viewportPrepare({ tabId: 1, viewports: [] }), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  await prepare(w, [PHONE]);
  const before = w.log.calls.filter((c) => c[0] === 'install').length;
  w.state.frames = [{ index: 0, state: 'ready', frameId: 777, url: 'https://shop.example/x', readyState: 'complete', viewport: { w: 375, h: 812, dpr: 1.25 }, contentHeight: 3100 }];
  const r = await w.viewportPrepare({ tabId: 100, viewports: [], fullPage: true });
  assert.equal(w.log.calls.filter((c) => c[0] === 'install').length, before);
  assert.equal(r.frames[0].frameId, 777);
  assert.equal(w.log.created.length, 1);
});

test('a source that is not an http(s) page is refused before any tab is opened', async () => {
  for (const url of ['file:///C:/x.html', 'chrome://settings', 'chrome-extension://abc/popup.html', 'about:blank']) {
    const w = world({ sourceUrl: url });
    await assert.rejects(() => prepare(w, [PHONE]), (e) => e.code === 'VIEWPORT_SOURCE_UNSUPPORTED', url);
    assert.deepEqual(w.log.created, [], url);
  }
});

test('a shell that cannot be built is tried on the seed file, then on the page itself, then reported and closed', async () => {
  const w = world({ installFailures: 1 });
  await prepare(w, [PHONE]);
  assert.deepEqual(w.log.updated, [[100, { url: 'https://shop.example/robots.txt' }]]);
  const dead = world({ installFailures: 9 });
  await assert.rejects(() => prepare(dead, [PHONE]), (e) => e.code === 'VIEWPORT_HARNESS_FAILED' && /could not build the viewport frames/.test(e.message));
  assert.deepEqual(dead.log.updated.map((u) => u[1].url), ['https://shop.example/robots.txt', 'https://shop.example/p?x=1']);
  assert.deepEqual(dead.log.removed, [100]);
  assert.equal(dead.VIEWPORT_HARNESS.size, 0);
});

test('a frame the server refuses to frame is reported with the reason; every frame failing closes the harness', async () => {
  const w = world({
    allFrames: [{ frameId: 501, url: 'https://shop.example/p?x=1' }],
    afterInstall: ({ webErrListeners }) => webErrListeners[0]({ type: 'sub_frame', tabId: 100, frameId: 501, error: 'net::ERR_BLOCKED_BY_RESPONSE' }),
  });
  w.state.frames = [
    { index: 0, state: 'ready', frameId: 500, url: SOURCE.url, readyState: 'complete', viewport: { w: 375, h: 812, dpr: 1 }, contentHeight: 900 },
    { index: 1, state: 'unreachable', frameId: 501 },
  ];
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.equal(r.frames[1].ok, false);
  assert.match(r.frames[1].error, /refuses to be shown in a frame.*ERR_BLOCKED_BY_RESPONSE/);
  assert.equal(r.frames[0].ok, true);

  const all = world();
  all.state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }];
  const reply = await prepare(all, [PHONE]);
  assert.equal(reply.harnessClosed, true);
  assert.deepEqual(all.log.removed, [100]);
});

test('a seed document that forbids frames (they stay blank) is replaced by the page itself, once', async () => {
  let installs = 0;
  const w = world({ afterInstall: ({ state }) => {
    installs++;
    state.frames = installs === 1 ? [{ index: 0, state: 'loading', readyState: 'complete', url: 'about:blank' }] : null;
  } });
  const r = await prepare(w, [PHONE]);
  assert.equal(installs, 2, 'the shell was built again');
  assert.deepEqual(w.log.updated, [[100, { url: 'https://shop.example/p?x=1' }]], 'on the page itself, fragment dropped');
  assert.equal(r.frames[0].ok, true);
  assert.equal(w.VIEWPORT_HARNESS.get(100).seedIndex, 1);
  const again = await prepare(w, [PHONE]);
  assert.equal(installs, 3, 'a rebuild of a harness already on the page is in place');
  assert.equal(again.frames[0].ok, true);

  const dead = world({ afterInstall: ({ state }) => { state.frames = [{ index: 0, state: 'loading', readyState: 'complete', url: 'about:blank' }]; } });
  const r2 = await prepare(dead, [PHONE]);
  assert.equal(dead.log.calls.filter((c) => c[0] === 'install').length, 2, 'one retry, not a loop');
  assert.equal(r2.frames[0].ok, false);
  assert.equal(r2.harnessClosed, true);
});

// ---- touch ----------------------------------------------------------------------------------

test('a touch size registers the main-world touch script for the origin BEFORE the frames load', async () => {
  const w = world();
  const r = await prepare(w, [{ ...PHONE, touch: true }, DESKTOP]);
  assert.deepEqual(w.log.registered, [{
    id: 'browserplug-vp-touch:https://shop.example', matches: ['https://shop.example/*'], js: ['viewports-touch.js'],
    allFrames: true, runAt: 'document_start', world: 'MAIN', persistAcrossSessions: false,
  }]);
  assert.ok(w.log.events.indexOf('register') < w.log.events.indexOf('install'));
  assert.equal('warnings' in r, false);
});

test('a touch frame that came up before the script was in place is loaded once more; if it still is not faked, the reply says so', async () => {
  const once = world({ touchBad: 1 });
  const r1 = await prepare(once, [{ ...PHONE, touch: true }]);
  assert.deepEqual(once.log.calls.filter((c) => c[0] === 'reload').map((c) => c[1]), [[0]]);
  assert.equal('warnings' in r1, false);
  const never = world({ touchBad: 9 });
  const r2 = await prepare(never, [{ ...PHONE, touch: true }]);
  assert.equal(never.log.calls.filter((c) => c[0] === 'reload').length, 1);
  assert.match(r2.warnings[0], /touch emulation did not take effect in A/);
});

test('a registration that fails is a warning; a leftover one is cleared; a kept one is not made twice', async () => {
  const bad = world({ registerFails: true });
  const r = await prepare(bad, [{ ...PHONE, touch: true }]);
  assert.equal(r.frames[0].ok, true);
  assert.match(r.warnings[0], /touch emulation is unavailable.*not allowed here/);
  // A registration nobody owns (the worker restarted before it was removed) is cleared at first
  // use, and the script is then registered for the harness that wants it.
  const stray = world({ registeredScripts: ['browserplug-vp-touch:https://shop.example'] });
  await prepare(stray, [{ ...PHONE, touch: true }]);
  assert.deepEqual(stray.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
  assert.equal(stray.log.registered.length, 1);
  const twice = world();
  await prepare(twice, [{ ...PHONE, touch: true }]);
  await prepare(twice, [{ ...PHONE, touch: true }, DESKTOP]);
  assert.equal(twice.log.registered.length, 1, 'a harness that is rebuilt with touch keeps its registration');
});

test('the registration is removed when the last touch harness goes: closed, or rebuilt without touch', async () => {
  const closed = world();
  await prepare(closed, [{ ...PHONE, touch: true }]);
  closed.removedListeners[0](100);
  await settleTimers();
  assert.deepEqual(closed.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
  const rebuilt = world();
  await prepare(rebuilt, [{ ...PHONE, touch: true }]);
  await prepare(rebuilt, [PHONE]);
  await settleTimers();
  assert.deepEqual(rebuilt.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
});

test('a touch frame says whether the fake took effect, and a plain frame says nothing', async () => {
  const ok = world();
  const r = await prepare(ok, [{ ...PHONE, touch: true }, DESKTOP]);
  assert.equal(r.frames[0].touchApplied, true);
  assert.equal('touchApplied' in r.frames[1], false, 'a plain frame has no such field');
  assert.equal((await prepare(world({ touchBad: 1 }), [{ ...PHONE, touch: true }])).frames[0].touchApplied, true, 'fixed by the reload');
  const never = await prepare(world({ touchBad: 9 }), [{ ...PHONE, touch: true }]);
  assert.equal(never.frames[0].touchApplied, false);
  assert.match(never.warnings[0], /^touch emulation did not take effect in A/, 'the warning text is as it was');
  const noScript = await prepare(world({ registerFails: true }), [{ ...PHONE, touch: true }]);
  assert.equal(noScript.frames[0].touchApplied, false, 'no registration, no fake');
  assert.match(noScript.warnings[0], /touch emulation is unavailable/);
  const broken = world();
  broken.state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }];
  assert.equal((await prepare(broken, [{ ...PHONE, touch: true }])).frames[0].touchApplied, false, 'a frame that did not load is not faked');
});

test('a re-measure of a harness says what is faked now', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }]);
  w.state.touchBad = 9;                       // the frame was reloaded since, without the script
  const r = await w.viewportPrepare({ tabId: 100, viewports: [] });
  assert.equal(r.frames[0].touchApplied, false);
  w.state.touchBad = 0;
  assert.equal((await w.viewportPrepare({ tabId: 100, viewports: [] })).frames[0].touchApplied, true);
});

// ---- a window that is covered is not painted -------------------------------------------------------

function pacedCapture(visibility, failure = 'image readback failed') {
  const calls = [];
  const browser = {
    tabs: {
      captureVisibleTab: async (windowId, opts) => { calls.push(['capture', windowId]); if (failure) throw new Error(failure); return 'data:image/png;base64,AAAA'; },
      query: async (q) => { calls.push(['query', q]); return [{ id: 7 }]; },
    },
    scripting: { executeScript: async (inj) => { calls.push(['visibility', inj.target.tabId]); if (visibility instanceof Error) throw visibility; return [{ result: visibility }]; } },
  };
  const src = slice('let _lastVisibleCaptureAt = 0;', '// Ensure a tab is the ACTIVE tab of its window');
  // eslint-disable-next-line no-new-func
  const fn = new Function('browser', `${src}; return captureVisiblePaced;`)(browser);
  return { fn, calls };
}

test('a capture that fails with "image readback failed" in a window that is not painted says so, with the code the others use', async () => {
  const { fn, calls } = pacedCapture('hidden');
  await assert.rejects(() => fn(3, { format: 'png' }), (e) => {
    assert.equal(e.message, 'the browser window is covered or not painted (visibilityState hidden); bring it to the front and retry');
    assert.equal(e.code, 'WINDOW_NOT_PAINTED');
    return true;
  });
  assert.deepEqual(calls.map((c) => c[0]), ['capture', 'query', 'visibility'], 'the active tab of that window was asked');
});

test('the same failure in a visible tab, in a tab that cannot be read, or of another kind keeps its own message', async () => {
  await assert.rejects(() => pacedCapture('visible').fn(3, {}), (e) => e.message === 'image readback failed' && e.code === undefined);
  await assert.rejects(() => pacedCapture(new Error('no host permission')).fn(3, {}), (e) => e.message === 'image readback failed');
  const other = pacedCapture('hidden', 'This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.');
  await assert.rejects(() => other.fn(3, {}), (e) => /QUOTA|quota/.test(e.message));
  assert.deepEqual(other.calls.map((c) => c[0]), ['capture'], 'nothing is read for an error that is not the readback');
  const fine = pacedCapture('hidden', null);
  assert.equal(await fine.fn(3, {}), 'data:image/png;base64,AAAA');
  assert.deepEqual(fine.calls.map((c) => c[0]), ['capture']);
});

test('all three capture paths go through captureVisiblePaced, so each says it', () => {
  const calls = BG_SRC.match(/raceCapture\(captureVisiblePaced\(/g) || [];
  assert.equal(calls.length, 3, 'the viewport shot, the region shot and a harness pass');
  assert.equal((BG_SRC.match(/captureVisibleTab\(/g) || []).length, 1, 'and nothing calls the browser API around it');
});

// ---- the registry and the service worker ------------------------------------------------------

test('closing the harness forgets it; closing the source only drops the link to it', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  w.removedListeners[0](1);
  assert.equal(w.VIEWPORT_BY_SOURCE.size, 0);
  assert.equal(w.VIEWPORT_HARNESS.size, 1);
  w.removedListeners[0](100);
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
});

test('the registry is written to storage.session without the frame reports', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }]);
  const last = w.log.stored.at(-1)[STORE_KEY];
  assert.equal(last.length, 1);
  assert.deepEqual(Object.keys(last[0]).sort(), ['gen', 'harnessTabId', 'lastUsed', 'origin', 'seedIndex', 'sourceTabId', 'sourceUrl', 'token', 'touchOrigin', 'want']);
  assert.match(last[0].token, /^[0-9a-f]{24}$/, 'the token that tells the shell from any other page is kept');
  assert.equal(typeof last[0].lastUsed, 'number');
  assert.equal(last[0].harnessTabId, 100);
  assert.equal(last[0].touchOrigin, 'https://shop.example');
  w.removedListeners[0](100);
  assert.deepEqual(w.log.stored.at(-1)[STORE_KEY], [], 'and emptied when the harness closes');
});

test('after a worker restart the registry comes back, touch is registered again, and a stray registration goes', async () => {
  const row = { harnessTabId: 100, sourceTabId: 1, sourceUrl: SOURCE.url, origin: 'https://shop.example',
                want: V.normalizeViewports([{ ...PHONE, touch: true }]), touchOrigin: 'https://shop.example',
                seedIndex: 0, token: 'restored-token', lastUsed: 12345, gen: 1 };
  const w = world({
    session: { [STORE_KEY]: [row, { ...row, harnessTabId: 55 }] },          // 55 was closed meanwhile
    existingTabs: [{ id: 100, url: 'https://shop.example/robots.txt', windowId: 9, status: 'complete' }],
    registeredScripts: ['browserplug-vp-touch:https://gone.example', 'browserplug-vp-touch:https://shop.example'],
  });
  w.state.shell = { frames: row.want, sourceUrl: SOURCE.url, gen: 1, token: 'restored-token' };      // the tab still shows our shell
  await w.viewportReady();
  assert.deepEqual([...w.VIEWPORT_HARNESS.keys()], [100]);
  assert.equal(w.VIEWPORT_HARNESS.get(100).lastUsed, 12345, 'when it was last used is not reset by the restart');
  assert.deepEqual([...w.VIEWPORT_BY_SOURCE], [[1, 100]]);
  assert.deepEqual(w.log.unregistered, ['browserplug-vp-touch:https://gone.example']);
  assert.equal(w.log.registered.length, 0, 'the registration of this origin was still there, so it is reused');
  assert.equal(w.VIEWPORT_TOUCH.has('https://shop.example'), true);
  const out = await w.viewportMirrorAct(100, { steps: [{ action: 'tap', target: 'x' }] });
  assert.deepEqual(out.mirrored.map((m) => m.frameId), [500], 'the restored harness is mirrored again');
});

// ---- viewports.capture ----------------------------------------------------------------------

const LAYOUT = {
  scale: 0.5, width: 420, height: 400,
  tiles: [
    { index: 0, caption: { x: 0, y: 0, w: 188, h: 18, text: 'A 375x812' },
      segments: [{ srcY: 0, srcH: 812, dstX: 0, dstY: 18, dstW: 187, dstH: 406 }, { srcY: 812, srcH: 812, dstX: 189, dstY: 18, dstW: 187, dstH: 406 }] },
    { index: 1, caption: { x: 0, y: 430, w: 640, h: 18, text: 'B 1280x800' },
      segments: [{ srcY: 0, srcH: 800, dstX: 0, dstY: 448, dstW: 640, dstH: 400 }] },
  ],
};
const capture = (w, over = {}) => w.viewportCapture({ harnessTabId: 100, format: 'png', quality: 90, layout: LAYOUT, ...over });

test('capture brings the harness to the front, shoots frames packed into passes, and puts the other tab back', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  w.log.events.length = 0;
  const r = await capture(w);
  const activations = w.log.events.filter((e) => e.startsWith('update'));
  assert.deepEqual(activations, ['update 100 {"active":true}', 'update 1 {"active":true}'], 'harness forward, then the previous tab back');
  assert.equal(w.log.captures.length, 2, 'A and B share one shot, A\'s second column needs another');
  for (const c of w.log.captures) assert.deepEqual([c.windowId, c.format], [9, 'png'], 'the window of the harness tab, lossless pieces');
  assert.equal(r.closed, false);
  assert.deepEqual(r.warnings, []);
  assert.match(r.dataUrl, /^data:image\/png/);
  assert.equal(w.canvases.length, 1);
  assert.equal(w.canvases[0].ctx.calls.length, 3, 'three pieces drawn');
});

test('the first pass places A\'s first column and B in one viewport, at the output scale', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  await capture(w);
  const stages = w.log.calls.filter((c) => c[0] === 'stage').map((c) => c[1]);
  assert.deepEqual(stages[0], [], 'first, everything hidden, only to learn the viewport');
  assert.equal(stages[1].length, 2);
  const byIndex = Object.fromEntries(stages[1].map((s) => [s.index, s.css]));
  // dpr 1.25, scale 0.5 -> k = 0.4: one device pixel of the shot is one output pixel
  assert.match(byIndex[0], /position:fixed;left:0px;top:0px;width:375px;height:812px/);
  assert.match(byIndex[0], /transform:scale\(0\.4\)/);
  assert.match(byIndex[1], /left:151\.2px;top:0px;width:1280px;height:800px/, 'B right of A: 189 device px / 1.25');
  assert.match(byIndex[1], /clip-path:inset\(0px 0px 0px 0px\)/);
  assert.equal(stages[2].length, 1, 'the second pass holds only A\'s second column');
  assert.equal(stages[2][0].index, 0);
  assert.deepEqual(w.log.calls.filter((c) => c[0] === 'scroll').map((c) => c[1])[1], [{ index: 0, y: 812 }]);
});

test('each picture is cropped out of the shot where its block was placed', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  await capture(w);
  // drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh), as the fake canvas saw it, in drawing order
  const crops = w.canvases[0].ctx.calls.map((a) => a.slice(1));
  assert.deepEqual(crops[0], [0, 0, 187, 406, 0, 18, 187, 406], 'A, column one: top left of the first shot, into its segment');
  assert.deepEqual(crops[1], [0, 0, 187, 406, 189, 18, 187, 406], 'A, column two: top left of the second shot, into the next column');
  assert.deepEqual(crops[2], [189, 0, 640, 400, 0, 448, 640, 400], 'B: 189 device px in, past A and its gap');
});

test('every frame is hidden again, put back at the top and unstaged after the shot, even when it fails', async () => {
  const w = world({ captureFails: ['boom', 'boom'] });
  await prepare(w, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(w), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED');
  const names = w.log.calls.map((c) => c[0]);
  assert.ok(names.lastIndexOf('unstage') > names.lastIndexOf('stage'), 'unstaged last');
  assert.deepEqual(w.log.calls.find((c) => c[0] === 'unstage')[1], { 0: { w: 375, h: 812 }, 1: { w: 1280, h: 800 } });
  assert.deepEqual(w.log.calls.filter((c) => c[0] === 'scroll').at(-1)[1], [{ index: 0, y: 0 }, { index: 1, y: 0 }]);
  assert.equal(w.log.events.filter((e) => e.startsWith('update')).at(-1), 'update 1 {"active":true}', 'the previous tab is back');
});

test('a block bigger than the window is cut into pieces that are drawn side by side', async () => {
  const w = world({ viewportInfo: { cw: 400, ch: 300, dpr: 1 } });
  await prepare(w, [DESKTOP]);
  const wide = { scale: 0.5, width: 700, height: 500, tiles: [{ index: 0, caption: { x: 0, y: 0, w: 640, h: 18, text: 'A' },
    segments: [{ srcY: 0, srcH: 800, dstX: 0, dstY: 18, dstW: 640, dstH: 400 }] }] };
  await capture(w, { layout: wide });
  assert.equal(w.log.captures.length, 4, '640x400 output px in a 400x300 shot: two columns, two rows, one frame per shot');
  const at = w.canvases[0].ctx.calls.map((d) => [d[5], d[6]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  assert.deepEqual(at, [[0, 18], [0, 218], [320, 18], [320, 218]], 'the four pieces tile the segment');
});

test('the viewport tab is closed after the shot when the user switched "keep" off', async () => {
  const w = world({ keep: false });
  await prepare(w, [PHONE, DESKTOP]);
  const r = await capture(w);
  assert.equal(r.closed, true);
  assert.deepEqual(w.log.removed, [100]);
  const kept = world();
  await prepare(kept, [PHONE, DESKTOP]);
  assert.equal((await capture(kept)).closed, false);
});

test('a layout that is not usable, or a tab that is not a harness, is refused before the tab is moved', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  w.log.events.length = 0;
  await assert.rejects(() => capture(w, { layout: { ...LAYOUT, scale: 3 } }), (e) => e.code === 'INVALID_PARAMETER');
  await assert.rejects(() => capture(w, { harnessTabId: 4242 }), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.deepEqual(w.log.events.filter((e) => e.startsWith('update')), [], 'nothing was activated');
});

test('a harness that was navigated away is forgotten and reported', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  w.tabs.get(100).url = 'https://shop.example/their-page';   // navigated away: not just reloaded
  w.state.shell = null;
  await assert.rejects(() => capture(w), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
});

// ---- a segment taller than its frame: full page ----------------------------------------------

const FIXTURE = JSON.parse(fs.readFileSync(new URL('../js/fixtures/viewports-layouts.json', import.meta.url), 'utf8'));

// What one block of a pass shows, read back from the style the glue gave its frame: the shot
// position of the block, and which source rows of the frame it covers.
function parseStage(css) {
  const num = (re) => Number(re.exec(css)[1]);
  const inset = /clip-path:inset\(([-\d.]+)px ([-\d.]+)px ([-\d.]+)px ([-\d.]+)px\)/.exec(css);
  return { left: num(/left:([-\d.]+)px/), top: num(/top:([-\d.]+)px/), k: num(/scale\(([\d.]+)\)/), h: num(/height:([\d.]+)px/),
           T: Number(inset[1]), B: Number(inset[3]), L: Number(inset[4]) };
}
function drawsOf(w, seg, dpr = 1) {
  return w.canvases[0].ctx.calls
    .map((a) => {
      const [image, sx, sy, sw, sh, dx, dy, dw, dh] = a;
      const item = image.shot.staged.find((it) => {
        const c = parseStage(it.css);
        return Math.abs((c.left + c.L * c.k) * dpr - sx) < 1.5 && Math.abs((c.top + c.T * c.k) * dpr - sy) < 1.5;
      });
      const c = parseStage(item.css);
      const scroll = image.shot.scrolls[item.index];
      return { rows: [scroll + c.T, scroll + c.h - c.B], index: item.index, dx, dy, dw, dh };
    })
    .filter((d) => d.dx >= seg.dstX && d.dx + d.dw <= seg.dstX + seg.dstW && d.dy >= seg.dstY && d.dy + d.dh <= seg.dstY + seg.dstH)
    .sort((a, b) => a.dy - b.dy);
}

for (const c of FIXTURE.cases) {
  test(`full page, planner layout "${c.name}": every source row of every segment is captured once, at one scale`, async () => {
    const w = world({ heights: Object.fromEntries(c.frames.map((f) => [f.index, f.contentHeight])), viewportInfo: { cw: 1600, ch: 1000, dpr: 1 } });
    await w.viewportPrepare({ tabId: 1, viewports: c.frames.map((f) => ({ w: f.w, h: f.h })), fullPage: c.fullPage });
    const r = await w.viewportCapture({ harnessTabId: 100, format: 'png', quality: 90, layout: c.layout });
    assert.deepEqual(r.warnings, []);
    const scale = c.layout.scale;
    // A block is a whole number of output pixels, so the source rows it covers are known to within
    // one output pixel (1/scale rows): below what the picture can show.
    const tol = 1 / scale + 0.01;
    for (const tile of c.layout.tiles) {
      const frame = c.frames.find((f) => f.index === tile.index);
      for (const seg of tile.segments) {
        const draws = drawsOf(w, seg);
        assert.ok(draws.length >= Math.ceil(seg.srcH / frame.h));
        assert.equal(draws[0].rows[0], seg.srcY);
        draws.forEach((d, i) => {
          if (i) assert.ok(Math.abs(d.rows[0] - draws[i - 1].rows[1]) <= tol, 'no row missing or taken twice: ' + JSON.stringify([draws[i - 1].rows, d.rows]));
          assert.ok(d.rows[1] - d.rows[0] <= frame.h + tol);
          assert.equal(d.index, tile.index);
        });
        assert.ok(Math.abs(draws.at(-1).rows[1] - (seg.srcY + seg.srcH)) <= tol);
        assert.equal(draws[0].dy, seg.dstY);
        draws.forEach((d, i) => { if (i) assert.equal(d.dy, draws[i - 1].dy + draws[i - 1].dh); });
        assert.equal(draws.at(-1).dy + draws.at(-1).dh, seg.dstY + seg.dstH);
        for (const d of draws) {
          assert.ok(Math.abs(d.dh - (d.rows[1] - d.rows[0]) * scale) <= 1.5, `slice ${d.rows} drawn ${d.dh} px tall at scale ${scale}`);
          assert.ok(Math.abs(d.dw - frame.w * scale) <= 1.5);
        }
      }
    }
  });
}

// ---- a harness is reused only while it is still ours ---------------------------------------------

test('a harness tab the user navigated away is left alone, and a fresh one is opened', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  w.state.shell = null;                                      // the user's own page now: it has no shell of ours in it
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.equal(r.harnessTabId, 101);
  assert.equal(r.reused, false);
  assert.deepEqual(w.log.removed, []);
  assert.deepEqual([...w.VIEWPORT_HARNESS.keys()], [101]);
});

test('a harness tab whose shell is gone is not rebuilt in place, and an empty re-measure of it says so', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  w.state.shell = null;
  await assert.rejects(() => w.viewportPrepare({ tabId: 100, viewports: [] }), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
  assert.deepEqual(w.log.removed, []);
});

test('after a worker restart a tab is adopted unless it is gone or shows something that is not our shell', async () => {
  const row = { harnessTabId: 100, sourceTabId: 1, sourceUrl: SOURCE.url, origin: 'https://shop.example',
                want: V.normalizeViewports([PHONE]), touchOrigin: null, seedIndex: 0, token: 'restored-token', lastUsed: 7, gen: 1 };
  const tab = (extra = {}) => ({ id: 100, url: 'https://shop.example/robots.txt', windowId: 9, status: 'complete', ...extra });
  const adopted = async (existing, setup) => {
    const w = world({ session: { [STORE_KEY]: [row] }, existingTabs: [existing], ...(setup && setup.opts) });
    if (setup && setup.shell !== undefined) w.state.shell = setup.shell;
    await w.viewportReady();
    return w.VIEWPORT_HARNESS.size === 1;
  };
  const ours = { frames: row.want, sourceUrl: SOURCE.url, gen: 1, token: 'restored-token' };
  assert.equal(await adopted(tab(), { shell: ours }), true, 'our shell, our token');
  assert.equal(await adopted(tab({ url: 'https://shop.example/their-page' }), { shell: null }), false, 'a page of the user\'s');
  assert.equal(await adopted(tab(), { shell: null }), false, 'the same address, but no shell in it: the user reloaded it');
  assert.equal(await adopted(tab(), { shell: { ...ours, token: 'another harness' } }), false, 'a shell with another token');
  assert.equal(await adopted(tab({ url: 'about:preferences' }), { shell: ours }), false, 'a privileged page');
  assert.equal(await adopted(tab({ discarded: true }), { shell: ours }), true, 'unloaded by the browser: it is rebuilt when used');
  assert.equal(await adopted(tab(), { shell: ours, opts: { probeThrows: () => true } }), true, 'one that cannot be read just now is kept, and asked again at each use');
});

test('after a worker restart the least recently used harness is still the one closed: lastUsed is stored and not reset', async () => {
  const A = world();
  for (const id of [2, 3, 4, 5]) A.tabs.set(id, { ...SOURCE, id, url: 'https://shop.example/p' + id, index: id + 2 });
  for (const id of [1, 2, 3, 4]) await A.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  const rows = JSON.parse(JSON.stringify(A.state.session[STORE_KEY]));
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.lastUsed > 0), 'every row says when it was last used');
  rows.forEach((r, i) => { r.lastUsed = [400, 100, 300, 200][i]; });
  const existing = [...rows.map((r) => ({ id: r.harnessTabId, url: 'https://shop.example/robots.txt', windowId: 9, status: 'complete' })),
    ...[2, 3, 4, 5].map((id) => ({ id, url: 'https://shop.example/p' + id, windowId: 9, index: id + 2, status: 'complete' }))];
  const B = world({ session: { [STORE_KEY]: rows }, existingTabs: existing });
  B.state.shell = { frames: [], sourceUrl: SOURCE.url, gen: 0, token: 'no tab shows this one' };      // what a tab with no shell of its own would show
  for (const r of rows) B.state.shells.set(r.harnessTabId, { frames: r.want, sourceUrl: r.sourceUrl, gen: r.gen, token: r.token });
  await B.viewportReady();
  assert.deepEqual([...B.VIEWPORT_HARNESS.values()].map((r) => r.lastUsed), [400, 100, 300, 200]);
  const r = await B.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false });
  assert.deepEqual(B.log.removed, [101], 'the one that was used longest ago before the restart');
  assert.deepEqual(r.warnings, ['closed viewport tab 101 (limit 4)']);
});

// ---- stuck frames ---------------------------------------------------------------------------------

test('a frame whose request is still pending is a slow server, not a refused frame', async () => {
  let installs = 0;
  const w = world({ afterInstall: ({ webListeners, state }) => {
    installs++;
    state.frames = [{ index: 0, state: 'loading', readyState: 'loading', url: 'about:blank', frameId: 500 }];
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });
  } });
  const r = await prepare(w, [PHONE]);
  assert.equal(installs, 1);
  assert.match(r.frames[0].error, /did not finish loading/);
});

test('ERR_BLOCKED_BY_CSP on a frame is the holder\'s policy: the page itself becomes the seed', async () => {
  let installs = 0;
  const w = world({ afterInstall: ({ webListeners, state }) => {
    installs++;
    if (installs === 1) {
      state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }];
      webListeners.onErrorOccurred[0]({ type: 'sub_frame', tabId: 100, frameId: 500, error: 'net::ERR_BLOCKED_BY_CSP' });
    } else state.frames = null;
  } });
  const r = await prepare(w, [PHONE]);
  assert.equal(installs, 2);
  assert.equal(r.frames[0].ok, true);
  assert.equal(w.VIEWPORT_HARNESS.get(100).seedIndex, 1);
  const dead = world({ afterInstall: ({ webListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }];
    webListeners.onErrorOccurred[0]({ type: 'sub_frame', tabId: 100, frameId: 500, error: 'net::ERR_BLOCKED_BY_CSP' });
  } });
  const r2 = await prepare(dead, [PHONE]);
  assert.match(r2.frames[0].error, /Content-Security-Policy of the document that holds the frames/, 'not blamed on the framed server');
});

test('ERR_BLOCKED_BY_RESPONSE (X-Frame-Options) is the framed server\'s refusal: no second seed', async () => {
  let installs = 0;
  const w = world({ afterInstall: ({ webListeners, state }) => {
    installs++;
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }];
    webListeners.onErrorOccurred[0]({ type: 'sub_frame', tabId: 100, frameId: 500, error: 'net::ERR_BLOCKED_BY_RESPONSE' });
  } });
  const r = await prepare(w, [PHONE]);
  assert.equal(installs, 1);
  assert.match(r.frames[0].error, /refuses to be shown in a frame/);
});

// ---- nothing is left behind -----------------------------------------------------------------------

test('a seed that does not commit is closed again and the page itself is tried; none committing closes them all', async () => {
  const w = world({ noCommit: (url) => /robots\.txt$/.test(url) });
  const r = await prepare(w, [PHONE]);
  assert.deepEqual(w.log.removed, [100]);
  assert.equal(r.harnessTabId, 101);
  const dead = world({ noCommit: () => true });
  await assert.rejects(() => prepare(dead, [PHONE]), (e) => e.code === 'VIEWPORT_HARNESS_FAILED');
  assert.deepEqual(dead.log.removed, [100, 101]);
});

test('a page that takes the tab over right after the shell is built is left alone: forgotten, with the touch registration, not closed', async () => {
  const w = world({ afterInstall: ({ state }) => { state.shell = null; } });
  await assert.rejects(() => prepare(w, [{ ...PHONE, touch: true }]), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  await settleTimers();
  assert.deepEqual(w.log.removed, [], 'whatever is in the tab now is not ours to close');
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
  assert.equal(w.VIEWPORT_TOUCH.size, 0);
  assert.deepEqual(w.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
});

test('an error after the tab was opened here, with the tab still ours, closes it and the touch registration it added', async () => {
  const w = world({ probeThrows: () => true });
  await assert.rejects(() => prepare(w, [{ ...PHONE, touch: true }]), (e) => /did not answer/.test(e.message));
  await settleTimers();
  assert.deepEqual(w.log.removed, [100]);
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
  assert.equal(w.VIEWPORT_TOUCH.size, 0);
  assert.deepEqual(w.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
});

// ---- time limits ---------------------------------------------------------------------------------

test('a setup that outlives its limit is answered with an error and then stops working', async () => {
  globalThis.__PREPARE_MS = 120;
  try {
    const w = world({ probeDelay: 70 });
    await w.handleViewportsAction(7, 'viewports.prepare', { tabId: 1, viewports: [PHONE] });
    assert.equal(w.log.sent[0].code, 'VIEWPORT_STALLED');
    await new Promise((r) => setTimeout(r, 250));
    const probes = w.log.calls.filter((c) => c[0] === 'probe').length;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(w.log.calls.filter((c) => c[0] === 'probe').length, probes);
    assert.deepEqual(w.log.removed, [100]);
  } finally { delete globalThis.__PREPARE_MS; }
});

test('a capture that runs out of time draws what it has, says what is missing, and puts the other tab back', async () => {
  globalThis.__CAPTURE_MS = 550;       // the soft stop is at 550 - 100 = 450 ms
  globalThis.__SOFT_MARGIN = 100;
  try {
    const c = FIXTURE.cases[0];
    const w = world({ heights: Object.fromEntries(c.frames.map((f) => [f.index, f.contentHeight])), captureDelay: 40, viewportInfo: { cw: 1600, ch: 1000, dpr: 1 } });
    await w.viewportPrepare({ tabId: 1, viewports: c.frames.map((f) => ({ w: f.w, h: f.h })), fullPage: true });
    w.log.events.length = 0;
    const r = await w.viewportCapture({ harnessTabId: 100, format: 'png', layout: c.layout });
    assert.match(r.warnings.find((m) => /stopped after/.test(m)), /stopped after \d+ of \d+ passes of pictures \(time limit\)/);
    assert.ok(w.log.captures.length >= 1);
    assert.equal(w.log.events.filter((e) => e.startsWith('update')).at(-1), 'update 1 {"active":true}');
  } finally { delete globalThis.__CAPTURE_MS; delete globalThis.__SOFT_MARGIN; }
});

test('a capture told to stop does not keep flipping the active tab', async () => {
  const w = world({ captureDelay: 30 });
  await prepare(w, [PHONE, DESKTOP]);
  const run = { aborted: false };
  w.state.onCapture = async () => { run.aborted = true; };
  w.log.events.length = 0;
  await assert.rejects(() => w.viewportCapture({ harnessTabId: 100, format: 'png', layout: LAYOUT }, run), (e) => e.code === 'VIEWPORT_STALLED');
  assert.equal(w.log.captures.length, 1, 'no second pass');
  assert.deepEqual(w.log.events.filter((e) => e.startsWith('update')), ['update 100 {"active":true}', 'update 1 {"active":true}'], 'forward once, back once');
});

// ---- one call at a time, one registration per origin -------------------------------------------------

test('two setups of one source tab at once build one harness, and the touch registration is shared and removed with the last', async () => {
  const w = world();
  await Promise.all([
    w.handleViewportsAction(1, 'viewports.prepare', { tabId: 1, viewports: [PHONE] }),
    w.handleViewportsAction(2, 'viewports.prepare', { tabId: 1, viewports: [DESKTOP] }),
  ]);
  assert.equal(w.log.created.length, 1);
  assert.deepEqual(w.log.sent.map((m) => [m.ok, m.data && m.data.reused]), [[true, false], [true, true]]);

  const t = world();
  t.tabs.set(2, { ...SOURCE, id: 2, url: 'https://shop.example/q', index: 7 });
  await Promise.all([
    t.handleViewportsAction(1, 'viewports.prepare', { tabId: 1, viewports: [{ ...PHONE, touch: true }] }),
    t.handleViewportsAction(2, 'viewports.prepare', { tabId: 2, viewports: [{ ...PHONE, touch: true }] }),
  ]);
  assert.equal(t.log.registered.length, 1);
  const [first, second] = [...t.VIEWPORT_HARNESS.keys()];
  t.removedListeners[0](first);
  await settleTimers();
  assert.deepEqual(t.log.unregistered, []);
  t.removedListeners[0](second);
  await settleTimers();
  assert.deepEqual(t.log.unregistered, ['browserplug-vp-touch:https://shop.example']);
});

// ---- the limit on kept tabs, keep off, the screenshot flag --------------------------------------------

test('a fifth harness closes the one used longest ago, and says so', async () => {
  const w = world();
  for (const id of [2, 3, 4, 5]) w.tabs.set(id, { ...SOURCE, id, url: 'https://shop.example/p' + id, index: id + 2 });
  for (const id of [1, 2, 3, 4]) await w.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  [100, 101, 102, 103].forEach((id, i) => { w.VIEWPORT_HARNESS.get(id).lastUsed = [100, 50, 300, 200][i]; });
  const r = await w.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false });
  assert.deepEqual(w.log.removed, [101]);
  assert.deepEqual(r.warnings, ['closed viewport tab 101 (limit 4)']);
  assert.equal(w.VIEWPORT_HARNESS.size, 4);
});

test('a failed capture closes the tab too when "keep" is off, and keeps it when it is on; the other tab comes back either way', async () => {
  const off = world({ keep: false, captureFails: ['a', 'b', 'c'] });
  await prepare(off, [PHONE, DESKTOP]);
  off.log.events.length = 0;
  await assert.rejects(() => capture(off), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED');
  assert.deepEqual(off.log.removed, [100]);
  assert.equal(off.log.events.filter((e) => e.startsWith('update')).at(-1), 'update 1 {"active":true}');
  const on = world({ keep: true, captureFails: ['a', 'b', 'c'] });
  await prepare(on, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(on), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED');
  assert.deepEqual(on.log.removed, []);
});

test('each mirrored row says whether its frame is a touch frame', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }, DESKTOP]);
  const out = await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }] });
  assert.deepEqual(out.mirrored.map((m) => [m.label, m.touch]), [['A', true], ['B', false]]);
});

// ---- minor guards -------------------------------------------------------------------------------------

test('a staging call that arrives after the shell was rebuilt touches nothing, and the old capture does not unstage the new shell', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  w.state.onCapture = async () => { await prepare(w, [PHONE, DESKTOP]); };     // a rebuild in the middle of the shot
  w.log.calls.length = 0;
  await assert.rejects(() => capture(w), (e) => e.code === 'VIEWPORT_STALLED' && /rebuilt while its picture was being taken/.test(e.message));
  const names = w.log.calls.map((c) => c[0]);
  const lastInstall = names.lastIndexOf('install');
  assert.ok(lastInstall >= 0);
  assert.equal(names.slice(lastInstall).includes('unstage'), false, 'no unstage of the shell that is now there');
  const stale = w.log.calls.filter((c) => c[0] === 'stage').at(-1);
  assert.notEqual(stale[2], w.VIEWPORT_HARNESS.get(100).gen, 'the late staging call named the old build');
});

test('a viewport tab with no layout, or no pixel ratio, is not divided by', async () => {
  const none = world({ viewportInfo: { cw: 0, ch: 0, dpr: 0 } });
  await prepare(none, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(none), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED' && /has no layout/.test(e.message));
  assert.equal(none.log.events.filter((e) => e.startsWith('update')).at(-1), 'update 1 {"active":true}', 'and the other tab is back');
  const noRatio = world({ viewportInfo: { cw: 1167, ch: 799, dpr: 0 } });
  await prepare(noRatio, [PHONE, DESKTOP]);
  const r = await capture(noRatio);
  assert.match(r.dataUrl, /^data:image\/png/);
  assert.match(noRatio.log.calls.filter((c) => c[0] === 'stage')[1][1][0].css, /scale\(0\.5\)/, 'a ratio of 1 stands in for 0');
});

test('a viewport tab that has no layout before the shot is called out in the warnings', async () => {
  const w = world({ laid: false });
  await prepare(w, [PHONE, DESKTOP]);
  const r = await capture(w);
  assert.match(r.warnings[0], /not laid out \(its window is minimized or has no size\)/);
});

// ---- rounds 3 and 4: whose a tab is, who may close it, the queue, the budget --------------------------

const TAKEN_OVER = 'https://shop.example/invoices/42/edit';        // the user's own page, in a tab that was a harness
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const installsOf = (w) => w.log.calls.filter((c) => c[0] === 'install').length;
const probesOf = (w) => w.log.calls.filter((c) => c[0] === 'probe').length;
const moreTabs = (w, ids) => { for (const id of ids) w.tabs.set(id, { ...SOURCE, id, url: 'https://shop.example/p' + id, index: id + 2 }); };

test('whose a tab is comes from the token in its shell: not from its address, and a privileged page is never ours', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  const rec = w.VIEWPORT_HARNESS.get(100);
  const built = w.log.calls.find((c) => c[0] === 'install')[1];
  assert.match(built.token, /^[0-9a-f]{24}$/, 'a random string, made per harness');
  assert.equal(rec.token, built.token, 'the record keeps what the shell was built with');
  w.tabs.get(100).url = 'https://shop.example/pushed-by-the-page';        // the address says nothing
  assert.equal(await w.viewportOwnership(rec), 'ours');
  w.state.shells.set(100, { ...built, token: 'another harness\'s token' });
  assert.equal(await w.viewportOwnership(rec), 'foreign', 'a shell with another token is not ours');
  w.state.shells.set(100, null);
  assert.equal(await w.viewportOwnership(rec), 'foreign', 'a page with no shell is not ours');
  w.tabs.get(100).url = 'about:preferences';
  const probes = probesOf(w);
  assert.equal(await w.viewportOwnership(rec), 'foreign');
  assert.equal(probesOf(w), probes, 'a privileged page is not even probed');
  w.tabs.delete(100);
  assert.equal(await w.viewportOwnership(rec), 'foreign', 'and a tab that is gone is not ours');
  const other = world();
  await prepare(other, [PHONE]);
  assert.notEqual(other.VIEWPORT_HARNESS.get(100).token, rec.token, 'each harness has its own');
});

test('a tab at the shell\'s address with no shell in it is the user\'s: never rebuilt, never closed, whatever seed it was built on', async () => {
  for (const noCommit of [null, (u) => /robots\.txt$/.test(u)]) {
    const w = world(noCommit ? { noCommit } : {});
    const r = await prepare(w, [PHONE]);
    assert.equal(w.VIEWPORT_HARNESS.get(r.harnessTabId).seedIndex, noCommit ? 1 : 0, noCommit ? 'built on the page itself' : 'built on the seed file');
    w.state.shell = null;                                   // reloaded, or the page is open there now: same address
    const before = installsOf(w);
    const out = await w.viewportMirrorAct(r.harnessTabId, { tabId: r.harnessTabId, steps: [{ action: 'click', target: 'x' }], budgetMs: 20000 });
    assert.equal(out, null, 'the act goes on as an ordinary one');
    assert.equal(installsOf(w), before, 'no shell is written over that page');
    assert.deepEqual(w.log.acts, []);
    assert.deepEqual(w.log.removed.filter((id) => id === r.harnessTabId), [], 'and it stays open');
    assert.equal(w.VIEWPORT_HARNESS.size, 0, 'but it is not a harness any more');
  }
});

test('a tab the browser unloaded is loaded onto its seed and rebuilt, and touch is checked again', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }, DESKTOP]);
  const checks = () => w.log.calls.filter((c) => c[0] === 'checkTouch').length;
  const was = { installs: installsOf(w), checks: checks() };
  w.tabs.get(100).discarded = true;
  w.log.updated.length = 0;
  const r = await w.viewportPrepare({ tabId: 100, viewports: [] });
  assert.equal(installsOf(w), was.installs + 1, 'the shell was built again for the same sizes');
  assert.deepEqual(w.log.updated.map((u) => u[1].url), ['https://shop.example/robots.txt'], 'loaded onto its seed; nothing was tried in the unloaded tab');
  assert.ok(checks() > was.checks, 'the touch fake was read again after the rebuild');
  assert.equal(r.frames[0].touchApplied, true);
  assert.equal(w.VIEWPORT_HARNESS.get(100).owner, null);
  assert.deepEqual(w.log.removed, []);
  // a capture, a sizes call and a mirrored act do the same
  w.tabs.get(100).discarded = true;
  assert.match((await capture(w)).dataUrl, /^data:image\/png/);
  w.tabs.get(100).discarded = true;
  w.log.updated.length = 0;
  const again = await w.viewportPrepare({ tabId: 1, viewports: [PHONE] });
  assert.equal(again.reused, true);
  assert.deepEqual(w.log.updated.map((u) => u[1].url), ['https://shop.example/robots.txt'], 'a rebuild with sizes loads the seed too, not in place');
  w.tabs.get(100).discarded = true;
  assert.equal((await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }] })).mirrored.length, 1);
  assert.equal(w.VIEWPORT_HARNESS.size, 1);
});

test('a probe that fails says nothing about whose the tab is: the call fails with VIEWPORT_STALLED and changes nothing', async () => {
  const opts = {};
  const w = world(opts);
  await prepare(w, [PHONE, DESKTOP]);
  const rec = w.VIEWPORT_HARNESS.get(100);
  const state = () => JSON.stringify({ installs: installsOf(w), created: w.log.created.length, removed: w.log.removed, updated: w.log.updated,
    acts: w.log.acts, captures: w.log.captures.length, registry: [...w.VIEWPORT_HARNESS.keys()] });
  const before = state();
  opts.probeThrows = () => true;
  const stalled = (e) => e.code === 'VIEWPORT_STALLED' && /could not be read just now/.test(e.message) && /nothing was changed/.test(e.message);
  await assert.rejects(() => w.viewportPrepare({ tabId: 100, viewports: [] }), stalled);
  await assert.rejects(() => w.viewportPrepare({ tabId: 1, viewports: [PHONE] }), stalled);
  await assert.rejects(() => capture(w), stalled);
  await assert.rejects(() => w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'click', target: 'x' }] }), stalled);
  assert.equal(state(), before, 'no tab opened, closed or loaded, no shell built, no step run');
  assert.equal(rec.owner, null, 'and each call gave the record back');
  assert.equal(await w.viewportIsHarness(100), false, 'an ordinary screenshot is allowed for a tab that cannot be read');
  assert.equal(w.VIEWPORT_HARNESS.size, 1, 'which is not forgotten');
  opts.probeThrows = null;
  assert.equal((await w.viewportPrepare({ tabId: 1, viewports: [PHONE] })).reused, true, 'and once it can be read it is ours again');
});

test('a tab the user navigated away is never closed by the "keep off" rule: it is forgotten', async () => {
  const w = world({ keep: false });
  await prepare(w, [PHONE]);
  w.state.shell = null;
  await assert.rejects(() => capture(w), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.deepEqual(w.log.removed, [], 'their page is still open');
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
});

test('"keep off" checks the tab right before it closes it, even when the capture itself went well', async () => {
  const w = world({ keep: false });
  await prepare(w, [PHONE, DESKTOP]);
  w.state.onCapture = async () => { w.state.shell = null; };          // the user takes the tab over while the pictures are taken
  const r = await capture(w).catch((e) => e);
  assert.deepEqual(w.log.removed, [], 'not closed');
  assert.equal(w.VIEWPORT_HARNESS.size, 0, 'forgotten');
  if (!(r instanceof Error)) assert.equal(r.closed, false, 'and the reply does not claim it was closed');
});

test('a reused harness whose frames all failed is closed only if it is still ours at that moment', async () => {
  const dead = [{ index: 0, state: 'unreachable', frameId: 500 }];
  const twin = world();
  await prepare(twin, [PHONE]);
  twin.state.frames = dead;
  const gone = await prepare(twin, [PHONE]);
  assert.equal(gone.harnessClosed, true);
  assert.deepEqual(twin.log.removed, [100], 'ours: closed');
  const w = world();
  await prepare(w, [PHONE]);
  w.state.frames = dead;
  const start = w.state.measures;
  // the last measurement of the call is the one before the close: the user takes the tab over right after it
  w.state.onMeasure = (n) => { if (n - start === 2) w.state.shell = null; };
  const again = await prepare(w, [PHONE]);
  assert.equal(again.harnessClosed, true, 'it is no longer a harness');
  assert.deepEqual(w.log.removed, [], 'but the tab was not closed: it is not ours any more');
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
});

test('an abandoned prepare that finishes late does not close the harness that a later call took over', async () => {
  globalThis.__PREPARE_MS = 120;
  try {
    const opts = { probeDelay: 220 };
    const w = world(opts);
    await w.handleViewportsAction(1, 'viewports.prepare', { tabId: 1, viewports: [PHONE], fullPage: false });
    assert.equal(w.log.sent[0].code, 'VIEWPORT_STALLED');
    assert.equal(w.VIEWPORT_HARNESS.size, 1, 'the tab it opened is in the registry');
    opts.probeDelay = 0;
    await w.handleViewportsAction(2, 'viewports.prepare', { tabId: 1, viewports: [PHONE, DESKTOP], fullPage: false });
    assert.equal(w.log.sent[1].ok, true);
    assert.deepEqual([w.log.sent[1].data.harnessTabId, w.log.sent[1].data.reused], [100, true], 'the retry reuses the harness');
    await nap(350);                                         // the first call\'s step ends and it unwinds
    assert.deepEqual(w.log.removed, [], 'it did not close the tab the second call is using');
    assert.equal(w.VIEWPORT_HARNESS.size, 1);
    assert.equal(w.VIEWPORT_HARNESS.get(100).owner, null);
    assert.equal(w.VIEWPORT_HARNESS.get(100).want.length, 2, 'and did not rewrite it');
  } finally { delete globalThis.__PREPARE_MS; }
});

test('an abandoned prepare whose late probe shows stuck frames does not rebuild the shell, and closes the tab nobody else took', async () => {
  globalThis.__PREPARE_MS = 100;
  try {
    const w = world({ probeDelay: 180, afterInstall: ({ state }) => { state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }]; } });
    await w.handleViewportsAction(1, 'viewports.prepare', { tabId: 1, viewports: [PHONE] });
    assert.equal(w.log.sent[0].code, 'VIEWPORT_STALLED');
    const installs = installsOf(w);
    await nap(450);                                         // the probe that was out comes back, shows blank frames, and the call unwinds
    assert.equal(installsOf(w), installs, 'no second shell is built after the caller was answered');
    assert.deepEqual(w.log.removed, [100], 'the tab it opened is closed: nobody took it');
    assert.equal(w.VIEWPORT_HARNESS.size, 0);
  } finally { delete globalThis.__PREPARE_MS; }
});

test('an abandoned call stops at its first line: no page is touched, nothing is held, nothing is closed', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  const rec = w.VIEWPORT_HARNESS.get(100);
  const used = rec.lastUsed;
  const was = { calls: w.log.calls.length, events: w.log.events.length, updated: w.log.updated.length, captures: w.log.captures.length };
  const aborted = () => ({ aborted: true });
  const stalled = (e) => e.code === 'VIEWPORT_STALLED';
  await assert.rejects(() => w.viewportCapture({ harnessTabId: 100, format: 'png', quality: 90, layout: LAYOUT }, aborted()), stalled);
  await assert.rejects(() => w.viewportPrepare({ tabId: 1, viewports: [PHONE, DESKTOP, { w: 768, h: 1024, touch: true }], fullPage: false }, aborted()), stalled);
  await assert.rejects(() => w.viewportPrepare({ tabId: 100, viewports: [] }, aborted()), stalled);
  assert.equal(w.log.calls.length, was.calls, 'the page was not asked anything');
  assert.equal(w.log.events.length, was.events, 'no tab opened, no script registered');
  assert.equal(w.log.updated.length, was.updated, 'no tab loaded');
  assert.equal(w.log.captures.length, was.captures);
  assert.deepEqual(w.log.removed, []);
  assert.equal(rec.owner, null);
  assert.equal(rec.lastUsed, used, 'and it was not even counted as used');
  assert.equal(rec.want.length, 2, 'the record still describes the old frames');
  // a fifth harness: the abandoned call closes nothing to make room
  const full = world();
  moreTabs(full, [2, 3, 4, 5]);
  for (const id of [1, 2, 3, 4]) await full.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  await assert.rejects(() => full.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false }, aborted()), stalled);
  assert.deepEqual(full.log.removed, []);
  assert.equal(full.log.created.length, 4, 'and opens nothing');
});

// ---- the limit on kept tabs ------------------------------------------------------------------------

test('a fifth harness closes the one used longest ago, however recent that was, and says so', async () => {
  const w = world();
  moreTabs(w, [2, 3, 4, 5]);
  for (const id of [1, 2, 3, 4]) await w.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  assert.equal(w.VIEWPORT_HARNESS.size, 4);
  [100, 101, 102, 103].forEach((id, i) => { w.VIEWPORT_HARNESS.get(id).lastUsed = [Date.now() - 20, Date.now() - 50, Date.now() - 10, Date.now() - 30][i]; });
  const r = await w.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false });
  assert.deepEqual(w.log.removed, [101], 'the least recently used, though all four were used a moment ago');
  assert.deepEqual(r.warnings, ['closed viewport tab 101 (limit 4)']);
  assert.equal(w.VIEWPORT_HARNESS.size, 4);
});

test('a burst of shots of different tabs never leaves more than four harness tabs open', async () => {
  const w = world();
  moreTabs(w, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (let id = 1; id <= 10; id++) await w.viewportPrepare({ tabId: id, viewports: [PHONE, DESKTOP], fullPage: false });
  assert.equal(w.VIEWPORT_HARNESS.size, 4);
  assert.equal(w.log.removed.length, 6);
  assert.equal(w.log.created.length, 10);
});

test('a harness with a call in flight is never the one closed; when all four are in flight the fifth opens over the limit', async () => {
  const w = world();
  moreTabs(w, [2, 3, 4, 5, 6]);
  for (const id of [1, 2, 3, 4]) await w.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  [100, 101, 102, 103].forEach((id, i) => { w.VIEWPORT_HARNESS.get(id).lastUsed = [1, 2, 3, 4][i]; });
  const holdOldest = w.viewportHold(w.VIEWPORT_HARNESS.get(100));                 // a call is using the oldest
  const r = await w.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false });
  assert.deepEqual(w.log.removed, [101], 'the oldest one that is free');
  for (const id of [102, 103, 104]) w.viewportHold(w.VIEWPORT_HARNESS.get(id));
  const over = await w.viewportPrepare({ tabId: 6, viewports: [PHONE], fullPage: false });
  assert.deepEqual(over.warnings, ['5 viewport tabs open']);
  assert.deepEqual(w.log.removed, [101], 'nothing else was closed');
  assert.equal(w.VIEWPORT_HARNESS.size, 5);
  void r; void holdOldest;
});

test('a tab the user has taken over is only forgotten when the cap asks it to make room; one that cannot be read is skipped', async () => {
  const opts = {};
  const w = world(opts);
  moreTabs(w, [2, 3, 4, 5, 6]);
  for (const id of [1, 2, 3, 4]) await w.viewportPrepare({ tabId: id, viewports: [PHONE], fullPage: false });
  [100, 101, 102, 103].forEach((id, i) => { w.VIEWPORT_HARNESS.get(id).lastUsed = [100, 50, 300, 200][i]; });
  w.state.shells.set(101, null);                                  // the oldest is the user's own page now
  const r = await w.viewportPrepare({ tabId: 5, viewports: [PHONE], fullPage: false });
  assert.deepEqual(w.log.removed, [], 'nothing was closed');
  assert.equal(r.warnings, undefined, 'and no closure is claimed');
  assert.equal(w.tabs.has(101), true, 'their page is still there');
  assert.equal(w.VIEWPORT_HARNESS.size, 4, 'room was made by forgetting it');
  assert.equal(w.VIEWPORT_HARNESS.has(101), false);
  // the oldest of the four now is 100; it cannot be read just now, so the next one is closed instead
  let n = 0;
  opts.probeThrows = () => n++ === 0;
  const r2 = await w.viewportPrepare({ tabId: 6, viewports: [PHONE], fullPage: false });
  assert.deepEqual(w.log.removed, [103], '100 stayed (unknown), 103 was the next oldest');
  assert.deepEqual(r2.warnings, ['closed viewport tab 103 (limit 4)']);
  assert.equal(w.VIEWPORT_HARNESS.has(100), true);
});

test('any page tool that names a harness tab counts as using it', async () => {
  const w = world();
  await prepare(w, [PHONE]);
  w.VIEWPORT_HARNESS.get(100).lastUsed = 1;
  w.viewportTouched(100);
  assert.ok(Date.now() - w.VIEWPORT_HARNESS.get(100).lastUsed < 1000);
  w.viewportTouched(1);                              // not a harness: nothing happens
  // resolveTabId is the one place every page tool goes through, and it calls the hook
  const resolve = BG_SRC.slice(BG_SRC.indexOf('async function resolveTabId('), BG_SRC.indexOf('async function waitForSettle('));
  assert.match(resolve, /if \(typeof viewportTouched === 'function'\) viewportTouched\(tabId\);/);
});

// ---- the queue -------------------------------------------------------------------------------------

test('a call waiting its turn does not release the call running before it, whatever its own limit', async () => {
  const w = world();
  const order = [];
  let finishA;
  const a = w.viewportSerial('k', () => new Promise((r) => { finishA = () => { order.push('A done'); r(); }; }), 1000);
  const b = w.viewportSerial('k', async () => { order.push('B'); }, 20);
  const c = w.viewportSerial('k', async () => { order.push('C'); }, 1000);
  await nap(80);                                          // B's limit has passed several times over, while it was waiting
  assert.deepEqual(order, [], 'neither B nor C has started: A is still running');
  finishA();
  await Promise.all([a, b, c]);
  assert.deepEqual(order, ['A done', 'B', 'C']);
});

test('a call that hangs inside the browser gives up its place when its own time is up, counted from when it started', async () => {
  const w = world();
  const t0 = Date.now();
  const hung = w.viewportSerial('k', () => new Promise(() => {}), 60);
  hung.catch(() => {});
  const ran = [];
  const next = w.viewportSerial('k', async () => { ran.push(Date.now() - t0); return 'ran'; }, 500);
  assert.equal(await next, 'ran');
  assert.ok(ran[0] >= 55 && ran[0] < 400, 'it ran when the first one\'s time was up, not never: ' + ran[0]);
  const t1 = Date.now();
  await w.viewportSerial('j', async () => {}, 5000);
  await w.viewportSerial('j', async () => {}, 5000);
  assert.ok(Date.now() - t1 < 500, 'a call that finishes sooner releases the place at once');
});

test('a call queued behind another is not started once its own time is up', async () => {
  globalThis.__PREPARE_MS = 80;
  try {
    const w = world({ probeDelay: 120 });
    const slow = w.handleViewportsAction(1, 'viewports.prepare', { tabId: 1, viewports: [PHONE] });
    const queued = w.handleViewportsAction(2, 'viewports.prepare', { tabId: 1, viewports: [DESKTOP] });
    await Promise.all([slow, queued]);
    assert.deepEqual(w.log.sent.map((m) => m.code), ['VIEWPORT_STALLED', 'VIEWPORT_STALLED']);
    await nap(300);
    assert.equal(installsOf(w), 1, 'the queued call built nothing');
    assert.equal(w.log.created.length, 1);
  } finally { delete globalThis.__PREPARE_MS; }
});

test('a mirrored page_act that waited out its whole budget behind another call is not run', async () => {
  const opts = {};
  const w = world(opts);
  await prepare(w, [PHONE, DESKTOP]);
  opts.probeDelay = 250;
  const slow = w.handleViewportsAction(7, 'viewports.prepare', { tabId: 1, viewports: [PHONE], fullPage: false });
  await nap(5);                                          // the slow call is in the queue before the act arrives
  const mirrored = w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'click', target: 'Delete' }], budgetMs: 200 });
  mirrored.catch(() => {});
  await slow;
  await assert.rejects(mirrored, (e) => e.code === 'VIEWPORT_STALLED' && /was not run/.test(e.message));
  assert.deepEqual(w.log.acts, [], 'no click was sent after the server had given up');
});

test('short-budget acts queued behind a capture neither run late nor let the next call overlap the capture', async () => {
  const opts = {};
  const w = world(opts);
  await prepare(w, [PHONE, DESKTOP]);
  opts.captureDelay = 120;
  const t0 = Date.now();
  const cap = w.handleViewportsAction(7, 'viewports.capture', { harnessTabId: 100, format: 'png', quality: 90, layout: LAYOUT });
  await nap(20);
  const step = [{ action: 'click', target: 'x' }];
  const b = w.viewportMirrorAct(100, { tabId: 100, steps: step, budgetMs: 60 }).catch((e) => e.code);
  const c = w.viewportMirrorAct(100, { tabId: 100, steps: step, budgetMs: 8000 }).catch((e) => e.code);
  await cap;
  assert.equal(await b, 'VIEWPORT_STALLED', 'B\'s time was up before its turn: it is not run');
  const out = await c;
  assert.equal(out.mirrored.length, 2);
  const lastShot = Math.max(...w.log.captures.map((x) => x.at));
  assert.ok(w.log.acts.length > 0 && w.log.acts.every((a) => a.at >= lastShot), 'C\'s steps came after the last picture: ' + JSON.stringify([w.log.acts.map((a) => a.at - t0), lastShot - t0]));
});

// ---- page_act on a harness --------------------------------------------------------------------------

test('page_act with expectHarness is checked once its turn comes: a tab taken over while it waited is refused, not acted on', async () => {
  for (const expectHarness of [true, false]) {
    const opts = {};
    const w = world(opts);
    await prepare(w, [PHONE, DESKTOP]);
    opts.captureDelay = 150;
    const cap = w.handleViewportsAction(7, 'viewports.capture', { harnessTabId: 100, format: 'png', quality: 90, layout: LAYOUT });
    await nap(20);
    const act = w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'click', target: 'Delete' }], budgetMs: 20000, ...(expectHarness ? { expectHarness } : {}) });
    act.catch(() => {});
    await nap(30);
    w.state.shells.set(100, null);                         // the user takes the tab over while the act waits
    await cap;
    if (expectHarness) {
      await assert.rejects(act, (e) => e.code === 'NOT_A_VIEWPORT_TAB' && /nothing was done in it/.test(e.message));
    } else {
      assert.equal(await act, null, 'without it the act goes on as an ordinary one, as before');
    }
    assert.deepEqual(w.log.acts, [], 'the mirror ran no step');
    assert.equal(w.VIEWPORT_HARNESS.size, 0, 'and the tab is forgotten');
  }
  const w = world();
  await assert.rejects(() => w.viewportMirrorAct(1, { tabId: 1, steps: [], expectHarness: true }), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.equal(await w.viewportMirrorAct(1, { tabId: 1, steps: [] }), null);
});

test('page_act with expectHarness and a frame id is refused for a tab that is not ours or was unloaded', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  await w.viewportExpectHarness(100);                    // ours: nothing thrown
  await assert.rejects(() => w.viewportExpectHarness(4242), (e) => e.code === 'NOT_A_VIEWPORT_TAB' && /nothing was done in it/.test(e.message));
  w.tabs.get(100).discarded = true;                      // unloaded: its frames have new ids
  await assert.rejects(() => w.viewportExpectHarness(100), (e) => e.code === 'NOT_A_VIEWPORT_TAB' && /frames have new ids/.test(e.message));
  w.tabs.get(100).discarded = false;
  w.state.shell = null;
  await assert.rejects(() => w.viewportExpectHarness(100), (e) => e.code === 'NOT_A_VIEWPORT_TAB');
  assert.equal(w.VIEWPORT_HARNESS.size, 0, 'and it is forgotten');
  assert.match(BG_SRC, /const hasFrame = data\.frameId !== undefined && data\.frameId !== null;\s*if \(data\.expectHarness === true && VPORTS && hasFrame\) await viewportExpectHarness\(actTabId\);\s*const mirrored = !hasFrame && VPORTS \? await viewportMirrorAct\(actTabId, data\) : null;/);
});

test('a mirror is refused only when each frame\'s share is under what one step takes; its rows say touchApplied', async () => {
  const w = world();
  await prepare(w, [{ ...PHONE, touch: true }, DESKTOP, { w: 768, h: 1024 }]);
  const ten = Array.from({ length: 10 }, () => ({ action: 'click', target: 'x' }));
  // ten steps: the extension does not add them up, the server worked out the time for them
  const out = await w.viewportMirrorAct(100, { tabId: 100, steps: ten, budgetMs: 3 * 1300 + 100 });
  assert.equal(out.mirrored.length, 3);
  assert.deepEqual(out.mirrored.map((m) => [m.label, m.touch, m.touchApplied]), [['A', true, true], ['B', false, false], ['C', false, false]]);
  w.log.acts.length = 0;
  await assert.rejects(() => w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }], budgetMs: 3 * 1100 }), (e) => {
    assert.equal(e.code, 'MIRROR_BUDGET');
    assert.equal(e.details.frames, 3);
    assert.deepEqual(e.details.frameRows.map((r) => [r.label, r.w, r.h, r.touch, r.touchApplied, r.frameId]),
      [['A', 375, 812, true, true, 500], ['B', 1280, 800, false, false, 501], ['C', 768, 1024, false, false, 502]]);
    assert.match(e.message, /has only \d(\.\d)? s for each, and one step takes at least 1\.2 s, so nothing was run/);
    return true;
  });
  assert.deepEqual(w.log.acts, [], 'nothing ran');
  assert.equal((await w.viewportMirrorAct(100, { tabId: 100, steps: ten })).mirrored.length, 3, 'with no budget there is nothing to compare');
});

// ---- the tab screenshot ----------------------------------------------------------------------------

test('a harness tab is not photographed as a page: the tab screenshot says it is one, before capturing anything', async () => {
  const opts = {};
  const w = world(opts);
  await prepare(w, [PHONE]);
  assert.equal(await w.viewportIsHarness(100), true);
  assert.equal(await w.viewportIsHarness(1), false, 'an ordinary tab');
  w.state.shells.set(100, null);
  assert.equal(await w.viewportIsHarness(100), false, 'a tab that is not ours any more is photographed as the page it is');
  assert.equal(w.VIEWPORT_HARNESS.size, 0, 'and forgotten');
  const handler = BG_SRC.slice(BG_SRC.indexOf("case 'tabs.screenshot':"), BG_SRC.indexOf("default:\n        sendError(id, 'UNKNOWN_ACTION', `Unknown tabs action"));
  const ask = handler.indexOf('if (VPORTS && !data.selector && await viewportIsHarness(data.tabId)) {');
  assert.ok(ask > 0, 'the handler asks first');
  assert.match(handler, /await viewportIsHarness\(data\.tabId\)\) \{\s*sendResponse\(id, action, \{ harness: true \}\);\s*break;\s*\}/);
  assert.ok(ask < handler.search(/const shot = await capture/), 'before any capture');
  assert.doesNotMatch(handler, /shot\.harness|harness \?/, 'no picture of a harness carries the flag, no error carries it either');
});

test('errors carry their details out through the content handler', () => {
  assert.match(BG_SRC, /sendError\(id, error\.code, error\.message, error\.details \|\| \{\}\);\s*\} else \{\s*sendError\(id, 'API_ERROR', `Content API error/);
});

// ---- what a failed call says ------------------------------------------------------------------------

test('a failed capture says why: its first error, and not a warning about the tab being hidden', async () => {
  const w = world({ raf: false, captureFails: ['boom', 'bam', 'bim', 'bum'] });
  await prepare(w, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(w), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED' && e.message === 'no viewport could be captured: boom');
  const dead = world();
  dead.state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }, { index: 1, state: 'unreachable', frameId: 501 }];
  await prepare(dead, [PHONE, DESKTOP]).catch(() => {});
  assert.equal(dead.VIEWPORT_HARNESS.size, 0, 'every frame failed, so there is no harness to capture from');
});

test('a capture that fails with "keep" off says in its error that it closed the tab', async () => {
  const off = world({ keep: false, captureFails: ['a', 'b', 'c', 'd'] });
  await prepare(off, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(off), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED' && e.details && e.details.closed === true);
  assert.deepEqual(off.log.removed, [100]);
  const on = world({ keep: true, captureFails: ['a', 'b', 'c', 'd'] });
  await prepare(on, [PHONE, DESKTOP]);
  await assert.rejects(() => capture(on), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED' && !(e.details && e.details.closed));
  // and the router puts the details in the error it sends
  const routed = world({ keep: false, captureFails: ['a', 'b', 'c', 'd'] });
  await prepare(routed, [PHONE, DESKTOP]);
  await routed.handleViewportsAction(5, 'viewports.capture', { harnessTabId: 100, format: 'png', layout: LAYOUT });
  assert.deepEqual([routed.log.sent[0].code, routed.log.sent[0].details], ['VIEWPORT_CAPTURE_FAILED', { closed: true }]);
});

test('the soft stop is counted back from the hard limit of this call, which started when it was queued', async () => {
  const c = FIXTURE.cases[0];
  const heights = Object.fromEntries(c.frames.map((f) => [f.index, f.contentHeight]));
  const w = world({ heights });
  await w.viewportPrepare({ tabId: 1, viewports: c.frames.map((f) => ({ w: f.w, h: f.h })), fullPage: true });
  // 9 s of a 10 s limit already spent waiting in the queue: with the 8 s margin there is nothing left
  const run = { aborted: false, startedAt: Date.now() - 9000, ms: 10000 };
  await assert.rejects(() => w.viewportCapture({ harnessTabId: 100, format: 'png', layout: c.layout }, run),
    (e) => e.code === 'VIEWPORT_CAPTURE_FAILED' && /ran out of time/.test(e.message));
  assert.equal(w.log.captures.length, 0, 'not one picture was started');
  // a call with most of its time left takes them all
  const fresh = await w.viewportCapture({ harnessTabId: 100, format: 'png', layout: c.layout }, { aborted: false, startedAt: Date.now(), ms: 40000 });
  assert.deepEqual(fresh.warnings.filter((m) => /stopped after/.test(m)), []);
});

test('a read that cannot be made does not fail the call: the touch check warns and the frames say they are not verified', async () => {
  const w = world({ touchCheckFails: true });
  const r = await prepare(w, [{ ...PHONE, touch: true }, DESKTOP]);
  assert.equal(r.frames[0].ok, true);
  assert.equal(r.frames[0].touchApplied, false);
  assert.match(r.warnings[0], /^could not check touch emulation: the frame is gone/);
  const again = await w.viewportPrepare({ tabId: 100, viewports: [] });
  assert.equal(again.frames[0].touchApplied, false);
  assert.ok(again.warnings.some((m) => /could not check touch emulation/.test(m)));
});

// ---- round 5: the framing header, scrollbars in full-page shots ---------------------------------------

test('a refused frame says which header refused it: X-Frame-Options through onHeadersReceived, with or without the request error', async () => {
  const fire = (withError) => ({ webListeners, webErrListeners }) => {
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 100, frameId: 500, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
    if (withError) webErrListeners[0]({ type: 'sub_frame', tabId: 100, frameId: 500, error: 'net::ERR_BLOCKED_BY_RESPONSE' });
  };
  const withErr = world({ afterInstall: (env) => { env.state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }]; fire(true)(env); } });
  const alone = await prepare(withErr, [PHONE]);
  assert.equal(alone.harnessClosed, true, 'every frame failed');
  assert.match(alone.frames[0].error, /X-Frame-Options: DENY/);
  // the reply of a harness with a second, working frame carries the refusal of the first
  const mixed = world({ afterInstall: ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 },
      { index: 1, state: 'ready', frameId: 501, url: SOURCE.url, readyState: 'complete', viewport: { w: 1280, h: 800, dpr: 1.25 }, contentHeight: 2000 }];
    fire(true)({ webListeners, webErrListeners });
  } });
  const both = await prepare(mixed, [PHONE, DESKTOP]);
  assert.equal(both.frames[0].ok, false);
  assert.equal(both.frames[0].error, 'the server refuses to be shown in a frame (X-Frame-Options: DENY) [net::ERR_BLOCKED_BY_RESPONSE]');
  assert.equal(both.frames[1].ok, true);
  const noErr = world({ afterInstall: ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 },
      { index: 1, state: 'ready', frameId: 501, url: SOURCE.url, readyState: 'complete', viewport: { w: 1280, h: 800, dpr: 1.25 }, contentHeight: 2000 }];
    fire(false)({ webListeners, webErrListeners });
  } });
  const bare = await prepare(noErr, [PHONE, DESKTOP]);
  assert.equal(bare.frames[0].error, 'the server refuses to be shown in a frame (X-Frame-Options: DENY)');
  assert.equal(noErr.log.headerSpec[0], 'responseHeaders', 'the listener asks for the response headers');
});

test('the header of an earlier request is not blamed on the next one for the same frame', async () => {
  const w = world({ afterInstall: ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 },
      { index: 1, state: 'ready', frameId: 501, url: SOURCE.url, readyState: 'complete', viewport: { w: 1280, h: 800, dpr: 1.25 }, contentHeight: 2000 }];
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 100, frameId: 500, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });        // the frame was loaded again
    webListeners.onCompleted[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });
  } });
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.doesNotMatch(r.frames[0].error, /X-Frame-Options: /, 'the generic wording names the headers, never a value');
  const other = world({ afterInstall: ({ webListeners, state }) => {
    // headers of a tab that is not a harness, or of a frame that is not a sub_frame, are not kept
    state.frames = [{ index: 0, state: 'unreachable', frameId: 500 }, { index: 1, state: 'unreachable', frameId: 501 }];
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 1, frameId: 500, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
    webListeners.onHeadersReceived[0]({ type: 'main_frame', tabId: 100, frameId: 501, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
  } });
  await prepare(other, [PHONE, DESKTOP]).catch(() => {});
  assert.equal(other.VIEWPORT_FRAME_REQS.size, 0, 'nothing was recorded for them');
});

test('a refused frame that never gets an id is still named: it takes the refusal of the harness\'s refused direct child', async () => {
  // Chrome cannot run a script in the error page of a refused frame, so no id comes for it; its request
  // (a sub_frame whose parent is the top frame) was logged under an id nobody asked about.
  const refuse = (extra = {}) => ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable' },
      { index: 1, state: 'ready', ...(extra.ids ? { frameId: 501 } : {}), url: SOURCE.url, readyState: 'complete', viewport: { w: 1280, h: 800, dpr: 1.25 }, contentHeight: 2000 }];
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 77, parentFrameId: 0 });
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 100, frameId: 77, parentFrameId: 0, responseHeaders: [{ name: 'X-Frame-Options', value: 'deny' }] });
    if (extra.error !== false) webErrListeners[0]({ type: 'sub_frame', tabId: 100, frameId: 77, parentFrameId: 0, error: 'net::ERR_BLOCKED_BY_RESPONSE' });
    if (extra.nested) webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 88, parentFrameId: 501 });
  };
  const withError = world({ noFrameIds: true, afterInstall: refuse() });
  const r = await prepare(withError, [PHONE, DESKTOP]);
  assert.equal(r.frames[0].ok, false);
  assert.equal(r.frames[0].error, 'the server refuses to be shown in a frame (X-Frame-Options: deny) [net::ERR_BLOCKED_BY_RESPONSE]');
  assert.equal(r.frames[1].ok, true, 'the frame that loaded does not take the refusal of the other');
  assert.equal(installsOf(withError), 1, 'a refusal by the framed server is not a reason to try the page itself as the seed');
  const headerOnly = world({ noFrameIds: true, afterInstall: refuse({ error: false }) });
  assert.equal((await prepare(headerOnly, [PHONE, DESKTOP])).frames[0].error, 'the server refuses to be shown in a frame (X-Frame-Options: deny)');
  // a frame inside a frame (parent is not the top frame) has nothing to say about the harness's frames
  const nested = world({ noFrameIds: true, afterInstall: ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable' }];
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 88, parentFrameId: 501 });
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 100, frameId: 88, parentFrameId: 501, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
    webErrListeners[0]({ type: 'sub_frame', tabId: 100, frameId: 88, parentFrameId: 501, error: 'net::ERR_BLOCKED_BY_RESPONSE' });
  } });
  const none = await prepare(nested, [PHONE]);
  assert.doesNotMatch(none.frames[0].error, /X-Frame-Options: |ERR_BLOCKED/, 'the generic wording');
});

function barCalls(w, from) { return w.log.calls.slice(from).filter((c) => c[0] === 'scrollbars').map((c) => c[1]); }

test('a full-page shot hides the scrollbar of the frames it cuts into slices, for its length, and gives it back', async () => {
  const c = FIXTURE.cases.find((x) => /phone 5000 and desktop 2500/.test(x.name));
  const heights = Object.fromEntries(c.frames.map((f) => [f.index, f.contentHeight]));
  const w = world({ heights });
  await w.viewportPrepare({ tabId: 1, viewports: c.frames.map((f) => ({ w: f.w, h: f.h })), fullPage: true });
  const from = w.log.calls.length;
  await w.viewportCapture({ harnessTabId: 100, format: 'png', quality: 90, layout: c.layout });
  const cut = c.layout.tiles.filter((t) => t.segments.some((g) => g.srcH > c.frames.find((f) => f.index === t.index).h)).map((t) => t.index).sort();
  assert.ok(cut.length > 0);
  assert.deepEqual(barCalls(w, from), [{ on: true, indices: cut }, { on: false, indices: cut }]);
  const calls = w.log.calls.slice(from);
  const on = calls.findIndex((x) => x[0] === 'scrollbars' && x[1].on);
  const off = calls.findIndex((x) => x[0] === 'scrollbars' && !x[1].on);
  const slices = calls.map((x, i) => [x, i]).filter(([x]) => x[0] === 'scroll' && x[1].some((it) => it.y > 0)).map(([, i]) => i);
  assert.ok(slices.length > 0 && slices.every((i) => i > on && i < off), 'every slice is taken between the two');
});

test('a shot of one viewport keeps the frames\' scrollbars', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  const from = w.log.calls.length;
  await capture(w);
  assert.deepEqual(barCalls(w, from), []);
});

test('a full-page shot that fails still gives the scrollbars back', async () => {
  const c = FIXTURE.cases.find((x) => /phone 5000 and desktop 2500/.test(x.name));
  const heights = Object.fromEntries(c.frames.map((f) => [f.index, f.contentHeight]));
  const w = world({ heights, captureFails: Array.from({ length: 40 }, () => 'boom') });
  await w.viewportPrepare({ tabId: 1, viewports: c.frames.map((f) => ({ w: f.w, h: f.h })), fullPage: true });
  const from = w.log.calls.length;
  await assert.rejects(() => w.viewportCapture({ harnessTabId: 100, format: 'png', quality: 90, layout: c.layout }), (e) => e.code === 'VIEWPORT_CAPTURE_FAILED');
  const bars = barCalls(w, from);
  assert.equal(bars.length, 2);
  assert.deepEqual([bars[0].on, bars[1].on], [true, false]);
});

// ---- round 5, chromium: frame ids from the background, a zoomed page --------------------------------

test('frame ids come from the background when the page cannot name them (Chrome Canary\'s browser.runtime has no getFrameId)', async () => {
  const w = world({ noFrameIds: true });
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.deepEqual(r.frames.map((f) => f.frameId), [500, 501], 'found by asking every frame for its own index');
  assert.equal(r.frames.every((f) => f.ok), true);
  const ask = w.log.calls.find((c) => c[0] === 'frameIds');
  assert.equal(ask[1], true, 'all frames of the tab are asked at once');
  assert.match(BG_SRC, /target: \{ tabId: rec\.harnessTabId, allFrames: true \}, func: VPORTS\.page\.frameIndex/);
  const out = await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }] });
  assert.deepEqual(out.mirrored.map((m) => [m.label, m.frameId]), [['A', 500], ['B', 501]], 'mirroring finds its frames');
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(w.log.acts.map((a) => a.frameId), [500, 501]);
});

test('the frame ids are asked for once for a build of the shell, not at every poll', async () => {
  const w = world({ noFrameIds: true });
  await prepare(w, [PHONE, DESKTOP]);
  const asks = () => w.log.calls.filter((c) => c[0] === 'frameIds').length;
  const first = asks();
  assert.ok(first >= 1 && first <= 3, 'a few probes during one prepare: ' + first);
  await new Promise((r) => setTimeout(r, 450));      // longer than the refresh interval: only the kept ids stop a second question
  await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }] });
  await capture(w);
  assert.equal(asks(), first, 'later reads reuse them');
  await prepare(w, [PHONE, DESKTOP]);              // a rebuild is a new shell with new frames
  assert.ok(asks() > first, 'and a rebuild asks again');
});

test('a frame that cannot reach its holder has no id and is skipped by a mirror, the others are found', async () => {
  const w = world({ noFrameIds: true, unreadable: [0] });
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.deepEqual(r.frames.map((f) => f.frameId), [undefined, 501]);
  const out = await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'x' }] });
  assert.deepEqual(out.mirrored.map((m) => m.frameId), [501]);
  assert.deepEqual(out.skipped.map((m) => m.label), ['A']);
});

test('a page that does give its frame ids is not asked again from the background', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP]);
  assert.equal(w.log.calls.filter((c) => c[0] === 'frameIds').length, 0);
});

test('with no ids from the page, a refused frame is still tied to its request error and header', async () => {
  const w = world({ noFrameIds: true, afterInstall: ({ webListeners, webErrListeners, state }) => {
    state.frames = [{ index: 0, state: 'unreachable' },
      { index: 1, state: 'ready', url: SOURCE.url, readyState: 'complete', viewport: { w: 1280, h: 800, dpr: 1.25 }, contentHeight: 2000 }];
    webListeners.onBeforeRequest[0]({ type: 'sub_frame', tabId: 100, frameId: 500 });
    webListeners.onHeadersReceived[0]({ type: 'sub_frame', tabId: 100, frameId: 500, responseHeaders: [{ name: 'X-Frame-Options', value: 'DENY' }] });
    webErrListeners[0]({ type: 'sub_frame', tabId: 100, frameId: 500, error: 'net::ERR_BLOCKED_BY_RESPONSE' });
  } });
  const r = await prepare(w, [PHONE, DESKTOP]);
  assert.equal(r.frames[0].frameId, 500, 'the frame that failed has its id too');
  assert.equal(r.frames[0].error, 'the server refuses to be shown in a frame (X-Frame-Options: DENY) [net::ERR_BLOCKED_BY_RESPONSE]');
});

test('a page zoomed in or out: the capture uses the harness tab\'s own pixel ratio, so the bitmap has the size asked', async () => {
  const zoomed = world({ viewportInfo: { cw: 1167, ch: 799, dpr: 1.132 } });
  await prepare(zoomed, [PHONE, DESKTOP]);
  const shot = await capture(zoomed);
  assert.deepEqual(shot.warnings.filter((m) => !/background/.test(m)), []);
  const stages = zoomed.log.calls.filter((c) => c[0] === 'stage').map((c) => c[1]);
  const byIndex = Object.fromEntries(stages[1].map((s) => [s.index, s.css]));
  assert.match(byIndex[0], new RegExp('transform:scale\\(' + (0.5 / 1.132).toString().slice(0, 8)), 'one device pixel of the shot is one output pixel: k = scale over the real ratio');
  const crops = zoomed.canvases[0].ctx.calls.map((a) => a.slice(1));
  assert.deepEqual(crops[0], [0, 0, 187, 406, 0, 18, 187, 406], 'the same crop of the first shot as at any other ratio');
});

// ---- mirroring page_act, the window, the router -----------------------------------------------------

test('mirroring runs the steps in each usable frame in list order, with a share of the time each', async () => {
  const w = world();
  await prepare(w, [PHONE, DESKTOP, { w: 768, h: 1024 }]);
  w.state.frames = [
    { index: 0, state: 'ready', frameId: 500, url: SOURCE.url, readyState: 'complete', viewport: { w: 375, h: 812, dpr: 1 }, contentHeight: 900 },
    { index: 1, state: 'unreachable', frameId: 501 },
    { index: 2, state: 'ready', frameId: 502, url: SOURCE.url, readyState: 'complete', viewport: { w: 768, h: 1024, dpr: 1 }, contentHeight: 900 },
  ];
  const out = await w.viewportMirrorAct(100, { tabId: 100, steps: [{ action: 'tap', target: 'Menu' }], budgetMs: 20000 });
  assert.deepEqual(w.log.acts.map((a) => [a.tabId, a.frameId]), [[100, 500], [100, 502]]);
  assert.ok(w.log.acts[0].budgetMs <= 10000 && w.log.acts[1].budgetMs > 9000);
  assert.deepEqual(out.mirrored.map((m) => [m.label, m.frameId]), [['A', 500], ['C', 502]]);
  assert.deepEqual(out.skipped.map((s) => s.label), ['B']);
  assert.equal(await w.viewportMirrorAct(1, { steps: [] }), null, 'any other tab is acted on as before');
  w.tabs.get(100).url = 'https://shop.example/their-page';
  w.state.shell = null;
  assert.equal(await w.viewportMirrorAct(100, { steps: [] }), null);
  assert.equal(w.VIEWPORT_HARNESS.size, 0);
});

test('after a resize the window\'s own viewport is read, and an unreadable one is left out', async () => {
  assert.deepEqual(await world().viewportOfWindow(9), { viewport: { w: 494, h: 601, dpr: 1 }, tabId: 1 }, 'and the tab it was read in');
  assert.equal(await world({ viewport: { w: 0, h: 0, dpr: 1 } }).viewportOfWindow(9), null);
});

test('the router answers viewports.prepare and viewports.capture, and reports a failure with its code', async () => {
  const w = world();
  await w.handleViewportsAction(7, 'viewports.prepare', { tabId: 1, viewports: [PHONE, DESKTOP] });
  assert.equal(w.log.sent[0].data.harnessTabId, 100);
  await w.handleViewportsAction(8, 'viewports.capture', { harnessTabId: 100, format: 'png', layout: LAYOUT });
  assert.match(w.log.sent[1].data.dataUrl, /^data:image\/png/);
  await w.handleViewportsAction(9, 'viewports.capture', { harnessTabId: 4242, layout: LAYOUT });
  assert.deepEqual([w.log.sent[2].ok, w.log.sent[2].code], [false, 'NOT_A_VIEWPORT_TAB']);
  await w.handleViewportsAction(10, 'viewports.explode', {});
  assert.equal(w.log.sent[3].code, 'UNKNOWN_ACTION');
});

test('the message router sends viewports.* to its handler, and content.act reaches the mirror', () => {
  assert.match(BG_SRC, /case 'viewports':\s*await handleViewportsAction\(id, action, data\);/);
  assert.match(BG_SRC, /const mirrored = !hasFrame && VPORTS \? await viewportMirrorAct\(actTabId, data\) : null;/);
  assert.match(BG_SRC, /sendResponse\(id, action, mirrored \|\| await runActSteps\(actTabId, data, data\.frameId\)\);/);
  assert.match(BG_SRC, /const measured = resized && VPORTS \? await viewportOfWindow\(data\.windowId\) : null;\s*const windowViewport = measured \? measured\.viewport : null;/);
  assert.match(BG_SRC, /settledWindow = await browser\.windows\.get\(data\.windowId\);/);
  assert.match(BG_SRC, /windowViewport \? \{ window: settledWindow, viewport: windowViewport, tabId: measured\.tabId \}/);
});

// ---- the viewport of an ordinary screenshot -----------------------------------------------------

function loadRegion(metrics) {
  const region = slice('// Region capture (an element', '// Element-only screenshot');
  // eslint-disable-next-line no-new-func
  return new Function('metrics', `
    class OffscreenCanvas { constructor() {} getContext() { return { drawImage() {} }; } async convertToBlob() { return {}; } }
    const browser = { tabs: {
      get: async (id) => ({ id, windowId: 1, active: true }),
    }, scripting: { executeScript: async () => [{ result: metrics }] } };
    async function forceEagerImagesInRegion() {}
    async function settleForCapture() { return { settled: true }; }
    async function loadBitmap() { return {}; }
    async function blobToDataURL() { return 'data:image/png;base64,AAAA'; }
    async function captureVisiblePaced() { return 'data:image/png;base64,AAAA'; }
    function raceCapture(p) { return p; }
    async function grabVisibleViewport() { return { dataUrl: 'x', windowId: 1 }; }
    ${region}
    return { captureRegion };
  `)(metrics);
}

test('a full-page capture reports the viewport it measured: the inner size and the pixel ratio', async () => {
  const m = loadRegion({ sh: 800, cw: 1152, ch: 799, iw: 1167, ih: 799, dpr: 1.25, sx: 0, sy: 0 });
  const shot = await m.captureRegion(5, null, 'png', 90, 0);
  assert.equal(shot.method, 'fullPage');
  assert.deepEqual(shot.viewport, { w: 1167, h: 799, dpr: 1.25 });
});

test('without the inner size (an older measurement) the client size stands in', async () => {
  const m = loadRegion({ sh: 100, cw: 100, ch: 100, dpr: 1, sx: 0, sy: 0 });
  assert.deepEqual((await m.captureRegion(5, null, 'png', 90, 0)).viewport, { w: 100, h: 100, dpr: 1 });
});

test('the measurement asks the page for its inner size, and the paint probe of a viewport shot does too', () => {
  const region = slice('// Region capture (an element', '// Element-only screenshot');
  assert.match(region, /iw: window\.innerWidth, ih: window\.innerHeight/);
  assert.match(BG_SRC, /vw: window\.innerWidth, vh: window\.innerHeight, dpr: window\.devicePixelRatio \|\| 1/);
  assert.match(BG_SRC, /if \(state && !shot\.viewport && state\.vw > 0 && state\.vh > 0\) \{\s*shot\.viewport = \{ w: state\.vw, h: state\.vh, dpr: state\.dpr \};/);
});
