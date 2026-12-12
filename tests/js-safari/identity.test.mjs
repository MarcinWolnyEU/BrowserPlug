/*
 * SAFARI TWIN of tests/js/identity.test.mjs: the browser identity carried in `extension_hello`
 * (extension-safari/background.js: getInstanceId / getBrowserIdentity / buildBrowserInfo /
 * safariVersionFromUA / getFileAccessState / sendExtensionHello).
 *
 * instance_id semantics are engine-independent (minted ONCE into storage.LOCAL, reused across
 * restarts, re-announced on every reconnect). What differs is browserInfo: Safari has no
 * runtime.getBrowserInfo() and no navigator.userAgentData, so identity is synthesized from the
 * user agent (`Version/x.y.z` is the real Safari version; the OS version in it is frozen),
 * navigator.vendor, and a top-level `engine: "webkit"` the server reads. The server never
 * infers Safari from the socket's peer process (the shared WebKit networking service).
 *
 * Like the originals: slice the connection block and instantiate it with a fake
 * WebSocket/timers/storage plus a configurable `navigator`. The second half drives the two
 * pure identity functions directly.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
// The connection block sends through the wire this registers on globalThis.
import '../../extension-safari/ws-crypto.js';
// The re-keying guard the connection block delegates to.
import '../../extension-safari/token-trust.js';
import { spyWires } from '../js/wire-spy.mjs';
import { randomUUID } from 'node:crypto';
import { SAFARI_UA } from './harness.mjs';

const wires = spyWires(globalThis.BrowserplugWsCrypto);

const BG_SRC = fs.readFileSync(
  new URL('../../extension-safari/background.js', import.meta.url), 'utf-8');

const RETRY_MS = 7777;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeStorageArea(backing = {}) {
  const area = {
    store: backing,
    sets: 0,
    fail: false,
    async get(defaults) {
      if (area.fail) throw new Error('storage unavailable');
      const out = {};
      const keys = defaults ? Object.keys(defaults) : Object.keys(area.store);
      for (const k of keys) {
        out[k] = (k in area.store) ? area.store[k] : (defaults ? defaults[k] : undefined);
      }
      return out;
    },
    async set(obj) {
      if (area.fail) throw new Error('storage unavailable');
      area.sets++;
      Object.assign(area.store, obj);
    }
  };
  return area;
}

// What Safari's navigator offers: a user agent with "Version/x.y.z", a vendor, and no
// userAgentData. `userAgent: undefined` models a page where the property is not there.
function makeNavigator(opts = {}) {
  const nav = {};
  if (opts.userAgent !== null) nav.userAgent = opts.userAgent === undefined ? SAFARI_UA : opts.userAgent;
  if (opts.vendor !== null) nav.vendor = opts.vendor === undefined ? 'Apple Computer, Inc.' : opts.vendor;
  return nav;
}

function loadModule(opts = {}) {
  const start = BG_SRC.indexOf('function connectToMCPServer()');
  const end = BG_SRC.indexOf('// --- Server-health probe over the WS', start);
  assert.ok(start >= 0 && end > start, 'connection block not found in background.js');
  const block = BG_SRC.slice(start, end);

  const deps = {
    local: opts.local || makeStorageArea(),
    sync: opts.sync || makeStorageArea(),
    manifestVersion: opts.manifestVersion || '1.5.0',
    platformInfo: opts.platformInfo === undefined ? { os: 'mac', arch: 'arm64' } : opts.platformInfo,
    navigator: makeNavigator(opts.nav || {}),
    fileAccess: opts.fileAccess === undefined ? false : opts.fileAccess,
    siteAccess: opts.siteAccess === undefined ? 'all' : opts.siteAccess,
    randomUUID
  };

  // eslint-disable-next-line no-new-func
  const factory = new Function('__deps', `
    const console = { log() {}, warn() {}, error(...a) { errors.push(a.join(' ')); }, trace() {} };
    const errors = [];
    const sockets = [];

    function WebSocket(url) {
      this.url = url;
      this.readyState = WebSocket.CONNECTING;
      this.sent = [];
      sockets.push(this);
    }
    WebSocket.CONNECTING = 0; WebSocket.OPEN = 1; WebSocket.CLOSING = 2; WebSocket.CLOSED = 3;
    WebSocket.prototype.send = function (m) {
      if (this.readyState !== WebSocket.OPEN) throw new Error('InvalidStateError');
      this.sent.push(m);
    };
    WebSocket.prototype.close = function () { this.readyState = WebSocket.CLOSING; };
    WebSocket.prototype.fireOpen = function () {
      this.readyState = WebSocket.OPEN;
      if (this.onopen) this.onopen();
    };
    WebSocket.prototype.fireClose = function () {
      this.readyState = WebSocket.CLOSED;
      if (this.onclose) this.onclose({ code: 1006, reason: '' });
    };

    let timerSeq = 1;
    const timers = new Map();
    function setTimeout(fn, ms) { const id = timerSeq++; timers.set(id, { fn, ms }); return id; }
    function clearTimeout(id) { timers.delete(id); }
    function setInterval() { return 0; }
    function clearInterval() {}

    // The page's own navigator, not Node's (which would say "Node.js/24" in its user agent).
    const navigator = __deps.navigator;

    let configLoaded = true;   // connectToMCPServer refuses until loadConfig has succeeded
    let websocket = null;
    let isConnected = false;
    let retryAttempts = 0;
    let connectionRetryAttempts = 0;
    let reconnectTimer = null;
    let connectionPhase = 'connecting';
    let nextRetryAt = null;
    let stoppedByUser = false;
    let serverHealthy = null;
    let serverVersion = null;
    let serverVersionAsked = false;
    let healthProbeFailures = 0;
    let healthOkThisConnection = false;
    let lastServerMcpPort = null;
    const MAX_ABSOLUTE_RETRIES = 50;
    const CONFIG = { hostname: 'localhost', port: 8772, retryInterval: ${RETRY_MS},
                     maxRetries: -1, pingTimeout: 5000 };
    const SITE = {
      state: () => __deps.siteAccess, onChange() {}, ready: () => Promise.resolve(__deps.siteAccess),
      refresh: () => Promise.resolve(__deps.siteAccess), guard: (c) => Promise.resolve().then(c),
      dedupeTabs: (t) => t, mapRejection: (e) => e, INSTRUCTION: ''
    };

    function setConnectionPhase(p) { connectionPhase = p; }
    function updateActionIndicator() {}
    function startHealthProbe() {}
    // Lives past the sliced block but ws.onopen calls it.
    function sendBrowserState() {}
    function stopHealthProbe() {}
    // Defined below the block; the Safari answer is fixed (no proxy API).
    async function getProxyPermissionState() { return { has_proxy_permission: false, proxy_supported: false }; }
    async function handleMessage() {}
    const window = {};
    const crypto = { randomUUID: () => __deps.randomUUID() };
    const browser = {
      runtime: {
        getManifest: () => ({ version: __deps.manifestVersion }),
        getPlatformInfo: __deps.platformInfo ? (async () => __deps.platformInfo) : undefined
      },
      extension: { isAllowedFileSchemeAccess: async () => __deps.fileAccess },
      browserAction: {},
      storage: { sync: __deps.sync, local: __deps.local }
    };

    ${block}

    return {
      connectToMCPServer, sendExtensionHello, disconnect, buildBrowserInfo, safariVersionFromUA,
      sockets, errors,
      hellos: () => sockets.flatMap(s => s.sent.filter(f => typeof f === 'string').map(JSON.parse))
        .filter(m => m.type === 'extension_hello'),
      helloOn: (i) => sockets[i].sent.filter(f => typeof f === 'string').map(JSON.parse).filter(m => m.type === 'extension_hello'),
      fireReconnectTimer: () => {
        for (const [id, t] of timers) {
          if (t.ms === ${RETRY_MS}) { timers.delete(id); t.fn(); return true; }
        }
        return false;
      }
    };
  `);
  const m = factory(deps);
  m.deps = deps;
  return m;
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

async function connected(opts) {
  const m = loadModule(opts);
  m.connectToMCPServer();
  m.sockets[0].fireOpen();
  await settle();
  return m;
}

// ---- instance_id: minted once, in storage.local ------------------------------

test('the hello carries an instance_id minted into storage.LOCAL (never storage.sync)', async () => {
  const m = await connected();
  const [hello] = m.hellos();

  assert.ok(hello, 'a hello was sent on connect');
  assert.match(hello.data.instance_id, UUID_RE, 'instance_id is a UUID');
  assert.equal(m.deps.local.store.instanceId, hello.data.instance_id,
    'the id is persisted in storage.local');
  assert.equal('instanceId' in m.deps.sync.store, false, 'nothing was written to storage.sync');
  assert.equal(m.deps.sync.sets, 0, 'storage.sync was never written at all');
});

test('the instance_id survives an extension reload / browser restart (same profile)', async () => {
  const profile = makeStorageArea();
  const first = await connected({ local: profile });
  const id = first.hellos()[0].data.instance_id;
  assert.equal(profile.sets, 1, 'minted exactly once');

  const second = await connected({ local: profile });

  assert.equal(second.hellos()[0].data.instance_id, id, 'the same identity comes back');
  assert.equal(profile.sets, 1, 'the stored id was reused, not re-minted');
});

test('a different profile gets a different instance_id', async () => {
  const a = await connected();
  const b = await connected();
  assert.notEqual(a.hellos()[0].data.instance_id, b.hellos()[0].data.instance_id);
});

test('concurrent hellos mint the id exactly once (getInstanceId memoizes the promise)', async () => {
  const m = loadModule();
  m.connectToMCPServer();
  m.sockets[0].fireOpen();
  await Promise.all([m.sendExtensionHello(), m.sendExtensionHello()]);
  await settle();

  const ids = new Set(m.hellos().map(h => h.data.instance_id));
  assert.equal(m.hellos().length >= 3, true, 'all three hellos went out');
  assert.equal(ids.size, 1, 'every hello carries the same id');
  assert.equal(m.deps.local.store.instanceId, [...ids][0]);
  assert.equal(m.deps.local.sets, 1, 'the id was written once, not once per caller');
});

// ---- the rest of the payload -------------------------------------------------

test('the hello says engine "webkit", names Safari, and keeps the fields the server reads', async () => {
  const m = await connected();
  const { data } = m.hellos()[0];

  assert.equal(data.version, '1.5.0');
  assert.equal(data.engine, 'webkit', 'the top-level engine discriminator');
  assert.equal(data.browserInfo.engine, 'webkit', 'and it is carried inside browserInfo too');
  assert.deepEqual(data.platform, { os: 'mac', arch: 'arm64' });
  // browser_major is Safari's own major from "Version/27.0.1", not the frozen OS version.
  assert.deepEqual(data.fileAccess, { can_read_files: false, browser_major: 27 });
  assert.deepEqual(data.proxyAccess, { has_proxy_permission: false, proxy_supported: false });
  assert.equal(data.tokenBootstrap, true);
});

test('browserInfo is synthesized from the user agent: name, Version/x.y.z, vendor, user agent', async () => {
  const m = await connected();
  const { browserInfo } = m.hellos()[0].data;

  assert.deepEqual(browserInfo, {
    engine: 'webkit', name: 'Safari', version: '27.0.1',
    vendor: 'Apple Computer, Inc.', userAgent: SAFARI_UA
  });
  assert.equal('userAgentData' in browserInfo, false, 'Safari has no userAgentData to forward');
});

test('the hello reports site access live: all, partial, none, and null while unknown', async () => {
  for (const [state, wire] of [['all', 'all'], ['partial', 'partial'], ['none', 'none'], ['unknown', null]]) {
    const m = await connected({ siteAccess: state });
    assert.equal(m.hellos()[0].data.siteAccess, wire, state);
  }
});

test('a hello goes out on every (re)connect, identity stable', async () => {
  const m = loadModule();
  m.connectToMCPServer();
  m.sockets[0].fireOpen();
  await settle();
  assert.equal(m.helloOn(0).length, 1);

  m.sockets[0].fireClose();
  assert.equal(m.fireReconnectTimer(), true, 'the reconnect loop is armed');
  m.sockets[1].fireOpen();
  await settle();

  const second = m.helloOn(1);
  assert.equal(second.length, 1, 'the reconnected socket re-announced the browser');
  assert.equal(second[0].data.instance_id, m.helloOn(0)[0].data.instance_id,
    'identity is stable across the reconnect');
});

// ---- connection token passthrough --------------------------------------------
// Tokens are minted at runtime here, never a literal value anywhere in the repo.

test('a configured connection token is proved by the handshake, never sent in a hello', async () => {
  const token = randomUUID();
  const sync = makeStorageArea({ connectionToken: token });
  const m = await connected({ sync });

  assert.equal(wires.tokenOf(m.sockets[0]), token);
  assert.equal(m.hellos().length, 0, 'no plaintext hello goes out while we hold a token');
  assert.equal('token' in wires.encryptedHelloOf(m.sockets[0]).data, false,
    'the sealed hello carries no token either');
});

test('no token configured (or a blank one) => the hello omits the key entirely', async () => {
  const none = await connected();
  assert.equal('token' in none.hellos()[0].data, false, 'unset: no token key');

  const blank = await connected({ sync: makeStorageArea({ connectionToken: '   ' }) });
  assert.equal('token' in blank.hellos()[0].data, false,
    'a blank token must not be offered as an answer to a server that requires one');
});

// ---- degradation --------------------------------------------------------------

test('a storage.local failure costs the instance_id, not the whole hello', async () => {
  const local = makeStorageArea();
  local.fail = true;
  const m = await connected({ local });

  const [hello] = m.hellos();
  assert.ok(hello, 'the hello still went out');
  assert.equal(hello.data.instance_id, null, 'identity degrades to null (server synthesizes one)');
  assert.equal(hello.data.version, '1.5.0', 'the fields the server acts on are intact');
  assert.equal(hello.data.engine, 'webkit');
  assert.equal(hello.data.browserInfo.name, 'Safari');
});

test('a failed mint is not cached, the next hello retries it', async () => {
  const local = makeStorageArea();
  local.fail = true;
  const m = await connected({ local });
  assert.equal(m.hellos()[0].data.instance_id, null);

  local.fail = false;
  await m.sendExtensionHello();
  await settle();

  const last = m.hellos().pop();
  assert.match(last.data.instance_id, UUID_RE, 'the retry minted the id');
  assert.equal(local.store.instanceId, last.data.instance_id);
});

test('a browser without getPlatformInfo still sends a valid hello', async () => {
  const m = await connected({ platformInfo: null });
  const { data } = m.hellos()[0];

  assert.match(data.instance_id, UUID_RE);
  assert.equal(data.platform, null);
  assert.equal(data.engine, 'webkit');
  assert.equal(data.version, '1.5.0');
});

test('a failing isAllowedFileSchemeAccess is a null can_read_files, not a lost hello', async () => {
  const m = loadModule({ fileAccess: undefined });
  m.deps.fileAccess = null;
  const hello = await (async () => { m.connectToMCPServer(); m.sockets[0].fireOpen(); await settle(); return m.hellos()[0]; })();
  assert.equal(hello.data.fileAccess.can_read_files, null);
  assert.equal(hello.data.fileAccess.browser_major, 27);
});

// ---- the two pure identity functions -----------------------------------------

test('safariVersionFromUA reads the real version after "Version/", up to three parts', () => {
  const read = (ua) => loadModule({ nav: { userAgent: ua } }).safariVersionFromUA();
  assert.equal(read(SAFARI_UA), '27.0.1');
  assert.equal(read('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.4 Safari/605.1.15'), '18.4');
  assert.equal(read('Mozilla/5.0 Version/26 Safari/605.1.15'), '26');
  assert.equal(read('Mozilla/5.0 Version/17.6.1.2 Safari/605.1.15'), '17.6.1', 'a fourth part is not taken');
});

test('safariVersionFromUA is null, never a throw, when the user agent says nothing usable', () => {
  const read = (nav) => loadModule({ nav }).safariVersionFromUA();
  assert.equal(read({ userAgent: 'Mozilla/5.0 Chrome/151.0.7100.5 Safari/537.36' }), null, 'Chrome also says Safari');
  assert.equal(read({ userAgent: '' }), null);
  assert.equal(read({ userAgent: null }), null, 'no navigator.userAgent at all');
});

test('buildBrowserInfo omits version when the UA has none, and falls back to Apple\'s vendor string', () => {
  const none = loadModule({ nav: { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15', vendor: null } }).buildBrowserInfo();
  assert.equal(none.engine, 'webkit');
  assert.equal(none.name, 'Safari');
  assert.equal('version' in none, false, 'no Version/ token: no version rather than a guessed one');
  assert.equal(none.vendor, 'Apple Computer, Inc.');

  const blankVendor = loadModule({ nav: { vendor: '' } }).buildBrowserInfo();
  assert.equal(blankVendor.vendor, 'Apple Computer, Inc.');
  const other = loadModule({ nav: { vendor: 'Some Fork' } }).buildBrowserInfo();
  assert.equal(other.vendor, 'Some Fork', 'a vendor the page reports is passed on');
});
