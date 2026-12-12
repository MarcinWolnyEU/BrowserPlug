/*
 * Shared helpers for tests/js-safari/: a controllable clock, a Safari-shaped `browser`, and
 * loaders that evaluate extension-safari/ sources in a Node vm context the way Safari's
 * background page does (classic scripts sharing one global scope).
 *
 * Nothing here knows an anchor or a function of background.js; each test owns its slices.
 */
import fs from 'node:fs';
import vm from 'node:vm';

export const SAFARI_DIR = new URL('../../extension-safari/', import.meta.url);

export function readSafari(rel) {
  return fs.readFileSync(new URL(rel, SAFARI_DIR), 'utf-8');
}

// The source between two exact anchors, start inclusive and end exclusive. Throws when an
// anchor is missing, so a renamed comment fails loudly instead of slicing nothing.
export function sliceBetween(src, start, end) {
  const a = src.indexOf(start);
  if (a < 0) throw new Error(`slice start anchor not found: ${start}`);
  const b = src.indexOf(end, a);
  if (b < 0) throw new Error(`slice end anchor not found: ${end}`);
  return src.slice(a, b);
}

// A clock the test moves by hand. setTimeout/clearTimeout/setInterval/clearInterval for a vm
// context, plus tick(ms) to run what is due in order.
export function makeClock() {
  let now = 0;
  let seq = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    pending: () => [...timers.values()].map((t) => t.at - now),
    setTimeout(fn, ms = 0) { const id = seq++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return seq++; },
    clearInterval() {},
    tick(ms) {
      const end = now + ms;
      for (;;) {
        let nextId = null;
        for (const [id, t] of timers) {
          if (t.at <= end && (nextId === null || t.at < timers.get(nextId).at)) nextId = id;
        }
        if (nextId === null) break;
        const t = timers.get(nextId);
        timers.delete(nextId);
        now = Math.max(now, t.at);
        t.fn();
      }
      now = end;
    }
  };
  return clock;
}

// Let promise chains and one macrotask drain.
export async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

// An extension event object that records its listeners and can be fired.
export function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn, ...rest) { listeners.push({ fn, rest }); },
    removeListener(fn) {
      const i = listeners.findIndex((l) => l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener(fn) { return listeners.some((l) => l.fn === fn); },
    fire(...args) { return listeners.map((l) => l.fn(...args)); }
  };
}

/*
 * Safari's WebExtension surface on macOS, as the port measured it (safari-port.md section 3):
 *   present: tabs, windows, runtime, storage, alarms, webRequest, webNavigation (without
 *            onHistoryStateUpdated, onReferenceFragmentUpdated, onCreatedNavigationTarget,
 *            onTabReplaced), contextMenus, browserAction, permissions, i18n, extension, dom,
 *            cookies
 *   absent:  scripting, action, proxy, sidebarAction, sidePanel, offscreen, userScripts,
 *            history, theme, contentScripts, menus
 * An absent namespace is simply not a property, so an unguarded `browser.proxy.onRequest`
 * throws the same TypeError it throws in Safari. `overrides` replaces whole namespaces.
 */
export function makeSafariBrowser(overrides = {}) {
  const storageArea = (backing = {}) => ({
    store: backing,
    async get(keys) {
      const out = {};
      if (keys === null || keys === undefined) return { ...backing };
      if (typeof keys === 'string') keys = [keys];
      if (Array.isArray(keys)) {
        for (const k of keys) if (k in backing) out[k] = backing[k];
        return out;
      }
      for (const k of Object.keys(keys)) out[k] = (k in backing) ? backing[k] : keys[k];
      return out;
    },
    async set(obj) { Object.assign(backing, obj); },
    async remove(keys) { for (const k of [].concat(keys)) delete backing[k]; },
    async clear() { for (const k of Object.keys(backing)) delete backing[k]; }
  });
  const events = (names) => Object.fromEntries(names.map((n) => [n, makeEvent()]));

  const browser = {
    tabs: {
      ...events(['onCreated', 'onUpdated', 'onMoved', 'onActivated', 'onHighlighted', 'onDetached',
        'onAttached', 'onRemoved', 'onReplaced', 'onZoomChange']),
      async query() { return []; },
      async get(id) { return { id, url: 'https://example.org/', windowId: 1 }; },
      async create(p) { return { id: 99, windowId: 1, ...p }; },
      async remove() {},
      async update(id, p) { return { id, ...p }; },
      async executeScript() { return []; },
      async insertCSS() {},
      async sendMessage() {},
      async captureVisibleTab() { return 'data:image/png;base64,AAAA'; },
      async getCurrent() { return undefined; }
    },
    windows: {
      ...events(['onCreated', 'onRemoved', 'onFocusChanged']),
      async getAll() { return []; },
      async get(id) { return { id, tabs: [] }; },
      async getCurrent() { return { id: 1 }; },
      async getLastFocused() { return { id: 1 }; },
      async create() { return null; },
      async update(id, p) { return { id, ...p }; },
      async remove() {},
      WINDOW_ID_NONE: -1
    },
    runtime: {
      ...events(['onMessage', 'onConnect', 'onInstalled', 'onStartup', 'onSuspend', 'onMessageExternal']),
      id: 'net.marcinwolny.browserplug.Extension (TEAM)',
      getManifest: () => ({ version: '1.1.0', manifest_version: 2 }),
      getURL: (p) => `safari-web-extension://TEST-UUID/${p}`,
      async getPlatformInfo() { return { os: 'mac', arch: 'arm64' }; },
      async sendMessage() {},
      async getDocumentId() { return 'doc'; },
      openOptionsPage() {}
    },
    storage: {
      ...events(['onChanged']),
      local: storageArea(),
      sync: storageArea(),
      session: undefined
    },
    alarms: {
      ...events(['onAlarm']),
      create() {}, // returns undefined in Safari, not a promise
      async get() { return undefined; },
      async clear() { return true; }
    },
    webRequest: events(['onBeforeRequest', 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived',
      'onAuthRequired', 'onBeforeRedirect', 'onResponseStarted', 'onCompleted', 'onErrorOccurred']),
    webNavigation: {
      ...events(['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred']),
      async getAllFrames() { return []; },
      async getFrame() { return null; }
    },
    contextMenus: { ...events(['onClicked']), create() {}, remove() {}, removeAll() {}, update() {} },
    browserAction: {
      ...events(['onClicked']),
      async setIcon() {}, async setTitle() {}, async setBadgeText() {},
      async setBadgeBackgroundColor() {}, async getBadgeText() { return ''; },
      async getBadgeBackgroundColor() { return [0, 0, 0, 0]; }
    },
    permissions: {
      ...events(['onAdded', 'onRemoved']),
      async contains() { return true; },
      async getAll() { return { permissions: ['tabs'], origins: ['*://*/*'] }; },
      async request() { return false; },
      async remove() { return false; }
    },
    i18n: { getMessage: (k) => k, getUILanguage: () => 'en' },
    extension: { async isAllowedFileSchemeAccess() { return false; }, getURL: (p) => `safari-web-extension://TEST-UUID/${p}` },
    dom: { openOrClosedShadowRoot: () => null },
    cookies: { ...events(['onChanged']), async getAll() { return []; }, async get() { return null; } }
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete browser[k]; else browser[k] = v;
  }
  return browser;
}

export const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15';

/*
 * A vm context that looks like Safari's background page: one global scope, `window` ===
 * globalThis, `browser` === `chrome`, a hand-moved clock, a WebSocket that records itself.
 * Scripts run in it with run(src, filename); top-level const/let are shared between scripts,
 * as they are between the entries of background.scripts.
 */
export function makePage({ browser = makeSafariBrowser(), clock = makeClock(), userAgent = SAFARI_UA,
  extra = {} } = {}) {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
  }
  FakeWebSocket.CONNECTING = 0; FakeWebSocket.OPEN = 1; FakeWebSocket.CLOSING = 2; FakeWebSocket.CLOSED = 3;

  const logs = [];
  const sandbox = {
    browser, chrome: browser,
    navigator: { userAgent, vendor: 'Apple Computer, Inc.', language: 'en-US', languages: ['en-US'], platform: 'MacIntel', onLine: true },
    WebSocket: FakeWebSocket,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    console: {
      log() {}, info() {}, debug() {}, trace() {},
      warn: (...a) => logs.push(['warn', a.join(' ')]),
      error: (...a) => logs.push(['error', a.join(' ')])
    },
    crypto: globalThis.crypto,
    TextEncoder, TextDecoder, URL, URLSearchParams, AbortController, Blob,
    structuredClone, queueMicrotask,
    fetch: async () => { throw new Error('network is not available in this test'); },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    ...extra
  };
  const context = vm.createContext(sandbox);
  // `window` and `self` are the page's own global, not the sandbox object behind it.
  vm.runInContext('var window = globalThis; var self = globalThis;', context);
  return {
    context, sandbox, browser, clock, sockets, logs,
    run(src, filename = 'script.js') { return vm.runInContext(src, context, { filename }); }
  };
}

/*
 * What the sliced twins of the gecko tests need above the code they slice. background.js
 * declares these helpers near its top (SITE, siteGuard, queryTabs, getTab, execInTab, listen);
 * a slice does not include them. Here they are pass-throughs to the stub `browser` the test
 * already builds, so the sliced glue behaves as it does on gecko and the twin proves the
 * PORTED code, not the Safari layers: those have their own tests (site-access, inject, boot).
 * Paste the string into the factory body before the sliced block.
 */
export const SAFARI_PRELUDE = `
    const SITE = {
      state: () => 'all', onChange() {}, ready: () => Promise.resolve('all'),
      refresh: () => Promise.resolve('all'), guard: (c) => Promise.resolve().then(c),
      dedupeTabs: (t) => t, mapRejection: (e) => e, INSTRUCTION: '',
      forget() {}, noteAnswered() {}, isAnswered: () => false, REQUEST_CEILING_MS: 25000,
      deniedWatch: () => ({ observe: () => false }), deniedPageError: () => new Error('site access denied')
    };
    function navigationHeard() { return true; }
    function forgetOwnNavigation() {}
    function isWebAddress(u) { return typeof u === 'string' && /^\s*https?:/i.test(u); }
    function sameAddress(a, b) { try { return new URL(a).href === new URL(b).href; } catch (e) { return false; } }
    let configLoaded = true;
    const BAKED = false;
    function siteGuard(call) { return SITE.guard(call); }
    async function queryTabs(filter) { return browser.tabs.query(filter || {}); }
    function getTab(tabId) { return browser.tabs.get(tabId); }
    function execInTab(tabId, details) { return browser.tabs.executeScript(tabId, details); }
    const bodyArmedTabs = new Set();
    function requestType(d) {
      return (d.type === 'main_frame' && typeof d.frameId === 'number' && d.frameId > 0) ? 'sub_frame' : d.type;
    }
    function isSiteAccessError(e) {
      return !!(e && typeof e.code === 'string' && e.code.indexOf('SITE_ACCESS_') === 0);
    }
    function listen(event, handler, ...rest) {
      try {
        if (event && typeof event.addListener === 'function') { event.addListener(handler, ...rest); return true; }
      } catch (e) { /* as background.js */ }
      return false;
    }
`;
