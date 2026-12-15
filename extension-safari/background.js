/*
 * BrowserPlug Safari Extension - Background Script (Manifest V2, persistent page;
 * port of extension-gecko/background.js)
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Same wire actions, wire contract and error codes as the gecko and chromium trees; only
 * the platform mechanisms differ (.tmp/dev-docs/safari-port.md, section 3): code strings
 * go in with tabs.executeScript but their results come back by message, response bodies
 * come from the MAIN-world wrapper (content-main.js), screenshots are captureVisibleTab,
 * and every call that touches a tab runs behind site-access.js.
 *
 * The page is loaded from manifest.json's background.scripts, config.js first. A classic
 * script's top-level const/let is shared by every script in that list, which is how
 * BUILD_CONFIG (config.js) and the vendor modules reach this file.
 */

// Fail closed. config.js carries BUILD_CONFIG; the test harness overwrites it with the
// port of its own server. If the file is missing (a bake that failed), a build without it
// must not run: it would dial the developer's live :8772. A throw here stops the script
// before any listener is registered.
if (typeof BUILD_CONFIG === 'undefined') {
  throw new Error('BrowserPlug: config.js did not load; refusing to start (fail closed)');
}

// SINGLE CONNECTION CONSTRAINT: Only one WebSocket connection to MCP server allowed
let websocket = null;
let isConnected = false;
let connectionRetryAttempts = 0;

// Safari has no sidebar, proxy, history, userScripts, scripting (MV2) or action (MV2)
// namespaces. Reading one of them is undefined, and calling `.addListener` on an
// undefined event at top level aborts this whole page (every const after it stays in the
// temporal dead zone). Every optional event goes through this instead.
function listen(event, handler, ...rest) {
  try {
    if (event && typeof event.addListener === 'function') {
      event.addListener(handler, ...rest);
      return true;
    }
  } catch (e) {
    console.warn('Could not register a listener:', (e && e.message) || e);
  }
  return false;
}

// tabs.executeScript, tabs.query/get, windows.get(populate) and captureVisibleTab do not
// settle on a site Safari has not granted. They go through here (site-access.js; the object
// below is only what a build without that file gets: no limit, nothing mapped).
const SITE = globalThis.browserplugSiteAccess || {
  state: () => 'unknown', guard: (c) => Promise.resolve().then(() => (typeof c === 'function' ? c() : c)),
  dedupeTabs: (t) => t, mapRejection: (e) => e, classifyDenial: async (e) => e, onChange: () => {},
  ready: () => Promise.resolve('unknown'), refresh: () => Promise.resolve('unknown'),
  noteAnswered: () => {}, isAnswered: () => false, forget: () => {}, boundMs: () => 3000,
  originAllowed: async () => true, fetchGate: (o, run) => run(), INSTRUCTION: '', REQUEST_CEILING_MS: 25000,
  deniedWatch: () => ({ observe: () => false }), deniedPageError: () => new Error('site access denied')
};
function siteGuard(call, what, ms, opts) { return SITE.guard(call, what, ms, opts); }
async function queryTabs(filter) {
  return SITE.dedupeTabs(await siteGuard(() => browser.tabs.query(filter || {}), 'tabs.query'));
}
// SITE_ACCESS_PENDING / _DENIED: Safari will not talk to this tab, which no amount of polling
// changes. A loop that swallows injection errors "because a navigation is in flight" must let
// these through, or it re-injects every few seconds (each attempt another pending Safari call)
// until its own timeout and the agent never hears the instruction.
function isSiteAccessError(e) {
  return !!(e && typeof e.code === 'string' && e.code.indexOf('SITE_ACCESS_') === 0);
}
// A guard on a tab that fails with an access error says the tab does not answer NOW, so what the
// tab "answered" before (site-access.js) cannot be trusted by the next call: it probes again.
function forgetOnAccessError(tabId, promise) {
  return promise.catch((e) => { if (isSiteAccessError(e)) SITE.forget(tabId); throw e; });
}
function getTab(tabId) { return forgetOnAccessError(tabId, siteGuard(() => browser.tabs.get(tabId), 'tabs.get')); }
// webNavigation.getAllFrames reads the tab's frames, which Safari holds back for a tab it has not
// let this extension touch, like tabs.get.
function getFrames(tabId) {
  return forgetOnAccessError(tabId,
    siteGuard(() => browser.webNavigation.getAllFrames({ tabId }), 'webNavigation.getAllFrames'));
}

// ---- Running code in a page --------------------------------------------------------
// Safari's tabs.executeScript({code}) differs from Firefox's in three ways that every
// injected string here has to survive (measured on 27.0.1):
//   - a throw in the code returns [null] with no error, so the string is run inside a
//     wrapper that catches it and hands the error back as data;
//   - a Promise completion value is NOT awaited ([null] for a resolved one too), so code
//     that returns a promise reports its answer with runtime.sendMessage and a correlation
//     id, and the background waits for that message;
//   - the code runs in the same isolated world as a manifest content script, so `(0, eval)`
//     keeps global-scope semantics and works under a strict page CSP.
// execInTab() is the one door: everything that used tabs.executeScript with a code string
// goes through it, and its result has the shape executeScript's has on Firefox (an array,
// one entry per frame), or it rejects with the error the page code threw.
const PAGE_RESULTS = new Map();           // correlation id -> pending call
let pageCallSeq = 0;

// The page side. `code` is evaluated as a global-scope script: its completion value is the
// result, exactly what tabs.executeScript({code}) gives on Firefox. The wrapper never
// throws: a sync answer comes back as {__bpSync, value}, a promise answers by message and
// leaves {__bpAsync, fid} behind, a failure comes back as {__bpThrew}.
//
// fid names THIS injected copy. Every frame of an allFrames call runs the same code with the
// same cid, and the marker it returns is not tied to a frame id, so the copy picks an id of its
// own, hands it back in the marker and carries it in its message: answers are matched to
// markers by fid. sender.frameId IS set on these messages (measured: 0 for the top frame, the
// webNavigation id for a subframe), but the array executeScript returns carries no frame ids, so
// nothing ties a marker to a frame id; the fid is what does.
//
// `deadline` (ms since the epoch) makes a late run inert. Safari holds an injection behind a
// per-site prompt and runs it when the user answers Allow, possibly long after the caller was
// told it failed; past the deadline the code is not evaluated, so a click cannot fire after
// the agent was told it did not happen.
//
// A result that runtime.sendMessage cannot carry (a DOM node, a cycle, a BigInt) throws in
// the page: nothing would arrive and the call would wait for its limit, so the catch sends the
// failure itself, worded so that NON_CLONABLE_RE recognises it. pagehide answers for a frame
// whose document goes away before its promise settles.
function pageEnvelope(code, cid, deadline) {
  return '(function(){' +
    'var cid=' + JSON.stringify(cid) + ';' +
    (typeof deadline === 'number' ? 'if(Date.now()>' + Math.round(deadline) + ')return {__bpLate:true};' : '') +
    'function errOf(e){var m=e&&e.message;return {name:e&&e.name,message:(m===undefined||m===null)?String(e):String(m),stack:e&&e.stack};}' +
    'var v;' +
    'try{v=(0,eval)(' + JSON.stringify(code) + ');}catch(e){return {__bpThrew:errOf(e)};}' +
    'if(!v||typeof v.then!=="function")return {__bpSync:true,value:(v===undefined?null:v)};' +
    'var rt=null;try{rt=(typeof browser!=="undefined"&&browser.runtime)||(typeof chrome!=="undefined"&&chrome.runtime)||null;}catch(e){}' +
    'if(!rt||typeof rt.sendMessage!=="function")return {__bpThrew:{name:"Error",message:"runtime.sendMessage is not available in the injected script"}};' +
    'var fid=Math.random().toString(36).slice(2)+Date.now().toString(36);' +
    'function post(m){m.type="bp_async";m.cid=cid;m.fid=fid;var p=rt.sendMessage(m);if(p&&p.catch)p.catch(function(){});}' +
    'function send(m){try{post(m);}catch(e){try{post({threw:{name:"DataCloneError",message:"non-structured-clonable: the page script\'s result could not be sent out of the page ("+String(e&&e.message||e)+")"}});}catch(e2){}}}' +
    // The pagehide listener answers for a document that goes away before its promise settles. It
    // is removed as soon as the call has answered (and is {once:true}), so a poller that makes a
    // call every 250 ms does not leave a listener per call on the page, each sending a `gone`
    // for a call that finished long ago when the page finally unloads.
    'var onHide=function(){try{post({gone:true});}catch(e){}};' +
    'var unhide=function(){try{window.removeEventListener("pagehide",onHide);}catch(e){}};' +
    'try{window.addEventListener("pagehide",onHide,{once:true});}catch(e){}' +
    'Promise.resolve(v).then(function(r){unhide();send({value:(r===undefined?null:r)});},function(e){unhide();send({threw:errOf(e)});});' +
    'return {__bpAsync:true,fid:fid};' +
    '})()';
}

function pageThrow(info) {
  const e = new Error(info && info.message !== undefined ? String(info.message) : 'the page script failed');
  if (info && info.name) e.name = String(info.name);
  if (info && info.stack) e.pageStack = String(info.stack);
  return e;
}

// The answers of the frames of one call arrive as bp_async messages, from content scripts
// the page code started. Registered once, here, so a message is never lost to a late add.
listen(browser.runtime.onMessage, (message, sender) => {
  if (!message || message.type !== 'bp_async' || typeof message.cid !== 'string' ||
      typeof message.fid !== 'string') return;
  const rec = PAGE_RESULTS.get(message.cid);
  if (!rec) return;   // abandoned, or not ours
  const tabId = sender && sender.tab ? sender.tab.id : null;
  if (tabId !== rec.tabId) return;
  if (rec.answers.has(message.fid)) return;
  rec.answers.set(message.fid, message);
  rec.progress();
});

// A document that is replaced or a tab that closes takes its pending page calls with it:
// they answer with nothing, which is what Chrome reports for such a call ([null]) and what
// runActStepWithDeadline already reads as "the page was replaced".
function pageCallsLost(tabId, frameId, at) {
  for (const rec of PAGE_RESULTS.values()) {
    if (rec.tabId !== tabId || rec.dispatchedAt > at) continue;
    // The top frame's commit replaces every document in the tab; a subframe's replaces
    // only its own.
    const hit = frameId === null || frameId === 0 || (rec.frameId !== null && rec.frameId === frameId);
    if (hit) rec.lose();
  }
}
// Tabs that were told body capture is armed: told by a broadcast, or by the get_monitor_state
// answer a page pulls when it loads (broadcastMonitorState, further down). Disarming goes to
// these and nobody else, so it never has to list the browser's tabs, which raises Safari's
// per-site prompt with nobody there to answer it. A tab leaves the set only when it closes, or
// when a disarm has been sent to it: a navigation does not remove it, because the page of the
// new document may have pulled the armed state before (or after) the commit event, and the two
// are not ordered.
const bodyArmedTabs = new Set();

// What a tab has "answered" (site-access.js) is true of one document of one site. A navigation to
// a site nobody has answered, or one the user denied, fires NO navigation event at all (measured),
// so a memory cleared only by onCommitted goes stale and the next injection runs unbounded on a tab
// that will never answer. So it is also cleared the moment anything starts a navigation on the
// tab: onBeforeNavigate for the top frame, a url change or a "loading" status reported by
// tabs.onUpdated, and every navigation this extension issues itself (forgetOwnNavigation).
listen(browser.webNavigation.onBeforeNavigate, (d) => { if (d.frameId === 0) SITE.forget(d.tabId); });
listen(browser.tabs.onUpdated, (tabId, changeInfo) => {
  if (changeInfo && (changeInfo.url !== undefined || changeInfo.status === 'loading')) SITE.forget(tabId);
});
function forgetOwnNavigation(tabId) { SITE.forget(tabId); }

listen(browser.webNavigation.onCommitted, (d) => {
  if (d.frameId === 0) SITE.forget(d.tabId);   // a new document has to prove access again
  // bodyArmedTabs is NOT trimmed here: a page that pulled the armed state before this event
  // arrived (the two are not ordered) is armed, and stopping the monitor has to reach it.
  pageCallsLost(d.tabId, d.frameId, d.timeStamp || Date.now());
});
listen(browser.tabs.onRemoved, (tabId) => {
  SITE.forget(tabId);
  bodyArmedTabs.delete(tabId);
  pageCallsLost(tabId, null, Date.now());
});

// Whether Safari shows this extension the tab's page: tabs.get answers with an http(s) address
// on an origin the extension holds. A tab Safari withholds reads url "" or does not answer (held
// behind a prompt), so the read gets 1 s of its own. Asked only when an injection's bound runs
// out: a page busy for longer than the bound is still a page we may touch.
async function tabPageShown(tabId) {
  let timer = null;
  const tab = await Promise.race([
    Promise.resolve().then(() => browser.tabs.get(tabId)).catch(() => null),
    new Promise((r) => { timer = setTimeout(() => r(null), 1000); })]);
  clearTimeout(timer);
  if (!tab || typeof tab.url !== 'string' || !/^https?:/i.test(tab.url)) return false;
  try { return await SITE.originAllowed(new URL(tab.url).origin); } catch (e) { return false; }
}

// One injection call, with the access rules of site-access.js applied to it.
//   - A file is small and idempotent: it is the access test itself, under the bound.
//   - Code on a tab that has not answered yet is preceded by a trivial injection `0` under the
//     bound. That one is the call that raises Safari's prompt (the only one: the code itself is
//     never queued behind a prompt, so nothing can run after the caller was told it failed) and
//     it separates access from execution: once it has answered, the real code is not timed, so
//     a slow script (a read of a huge DOM) is never mistaken for a missing permission.
//   - A refusal reads "does not have access to this tab" both for a denied site and for a tab
//     whose navigation has not committed; classifyDenial tells them apart by reading the tab.
async function injectOnce(tabId, details, opts) {
  const o = opts || {};
  try {
    return await siteGuard(() => browser.tabs.executeScript(tabId, details), 'tabs.executeScript',
      undefined, { raw: true, unbounded: !!o.unbounded, ceilingMs: o.ceilingMs, proven: () => tabPageShown(tabId) });
  } catch (e) {
    // Whatever failed, what this tab has "answered" so far is no longer to be trusted: the next call
    // on it proves access again instead of running unbounded on a memory that may be stale.
    SITE.forget(tabId);
    throw await SITE.classifyDenial(e, () => getTab(tabId));
  }
}

async function execInTab(tabId, details, opts = {}) {
  // Nothing here runs without an upper bound: the probe, the code and the wait for its answer
  // share one ceiling counted from now (25 s unless the caller names another).
  const startedAt = Date.now();
  const ceilingTotal = opts.timeoutMs || SITE.REQUEST_CEILING_MS;
  const left = () => Math.max(1000, ceilingTotal - (Date.now() - startedAt));
  // The "answered" memory is per tab AND frame: the top frame answering says nothing about a
  // subframe of another origin, and an allFrames call is proven by its own allFrames probe.
  const frameKey = details.allFrames ? 'all' : (details.frameId === undefined ? 0 : details.frameId);
  // A file is run as it is: no completion value to wrap, and it throws loudly on its own.
  if (details.code === undefined) {
    const out = await injectOnce(tabId, details, { ceilingMs: ceilingTotal });
    SITE.noteAnswered(tabId, frameKey);
    return out;
  }
  if (!SITE.isAnswered(tabId, frameKey)) {
    // The probe goes where the code will: same frame, same allFrames, same runAt (an early DOM
    // watch is injected at document_start, and a probe at the default would hold it back).
    const probe = { code: '0' };
    for (const k of ['frameId', 'allFrames', 'runAt']) if (details[k] !== undefined) probe[k] = details[k];
    await injectOnce(tabId, probe, { ceilingMs: ceilingTotal });
    SITE.noteAnswered(tabId, frameKey);
  }
  const cid = 'bp' + Date.now().toString(36) + '.' + (++pageCallSeq);
  const rec = {
    tabId, dispatchedAt: Date.now(), answers: new Map(), fids: null,
    frameId: details.frameId === undefined ? null : details.frameId, allFrames: !!details.allFrames,
    progress: null, lose: null, finish: null
  };
  PAGE_RESULTS.set(cid, rec);
  let maxTimer = null;
  const waiting = new Promise((resolve) => { rec.finish = resolve; });
  // Done when every frame that returned a marker has answered. There is no grace period after
  // the first answer: a frame that is still working is not a frame that is gone, and a frame
  // that is gone says so (pagehide, or the commit that replaced it).
  rec.progress = () => {
    if (rec.fids === null) return;                        // the injection has not returned yet
    if (rec.fids.every((f) => rec.answers.has(f))) rec.finish('all');
  };
  rec.lose = () => rec.finish('lost');
  try {
    // The deadline written into the code is the ceiling itself. The probe has proven access, so
    // the code is never queued behind a prompt; the deadline stops only a script Safari held for
    // longer than the call is allowed to run, which nobody is waiting for any more. A shorter
    // deadline (the access bound) would skip the code of a granted page that was merely busy.
    const deadline = Date.now() + left();
    // No ACCESS bound (the probe has proven access, and the code's own running time is its own),
    // but still the ceiling.
    const injected = await injectOnce(tabId,
      Object.assign({}, details, { code: pageEnvelope(details.code, cid, deadline) }),
      { unbounded: true, ceilingMs: left() });
    const entries = Array.isArray(injected) ? injected : [];
    rec.fids = entries.filter((r) => r && r.__bpAsync && typeof r.fid === 'string').map((r) => r.fid);
    let how = 'all';
    if (rec.fids.length > 0) {
      const maxMs = left();
      maxTimer = setTimeout(() => rec.finish('timeout'), maxMs);
      rec.progress();
      how = await waiting;
    }
    if (how === 'timeout') {
      SITE.forget(tabId);
      const e = new Error('the page script did not report back within ' + Math.round(ceilingTotal / 1000) + ' s');
      e.busy = true;
      throw e;
    }
    if (entries.length && entries.every((r) => r && r.__bpLate)) {
      // Nothing ran. Flagged transient so that executeScriptWithRetry waits longer between tries.
      const e = new Error('Safari ran the injected script after the call\'s ' + Math.round(ceilingTotal / 1000) +
        ' s ceiling, so it was skipped (a script that runs that late could act after the call was given up on)');
      e.transient = true;
      throw e;
    }
    return entries.map((r) => {
      if (r && r.__bpThrew) throw pageThrow(r.__bpThrew);
      if (r && r.__bpSync) return r.value;
      if (r && r.__bpAsync) {
        const m = rec.answers.get(r.fid);
        if (!m || m.gone) return null;                    // lost with its document
        if (m.threw) throw pageThrow(m.threw);
        return m.value === undefined ? null : m.value;
      }
      return null;                                        // no access to that frame, or skipped late
    });
  } finally {
    clearTimeout(maxTimer);
    PAGE_RESULTS.delete(cid);
  }
}

// Debug logging configuration - set to true to send extension logs to server
const ENABLE_DEBUG_LOGGING_TO_SERVER = false;

// Enhanced console logging that sends to server when available
if (ENABLE_DEBUG_LOGGING_TO_SERVER) {
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;

  // Buffer to store logs before WebSocket connection is established
  let logBuffer = [];

  function createLogMessage(level, args) {
    return {
      id: `debug_${Date.now()}`,
      type: "debug_log",
      action: "extension.debug",
      data: {
        level: level,
        message: args.map(arg => typeof arg === 'object' ? JSON.stringify(arg) : String(arg)).join(' '),
        timestamp: new Date().toISOString()
      }
    };
  }

  function sendLogMessage(logMessage) {
    if (websocket && websocket.readyState === WebSocket.OPEN) {
      try {
        return wireSend(logMessage);
      } catch (e) {
        // Ignore errors sending debug logs
      }
    }
    return false;
  }

  function flushLogBuffer() {
    if (logBuffer.length > 0 && websocket && websocket.readyState === WebSocket.OPEN) {
      const bufferedLogs = [...logBuffer];
      logBuffer = [];
      bufferedLogs.forEach(logMessage => {
        sendLogMessage(logMessage);
      });
    }
  }

  function enhancedLog(...args) {
    // Always log to console
    originalConsoleLog(...args);

    const logMessage = createLogMessage("log", args);

    // Try to send immediately, otherwise buffer it
    if (!sendLogMessage(logMessage)) {
      logBuffer.push(logMessage);
      // Keep buffer size reasonable
      if (logBuffer.length > 100) {
        logBuffer = logBuffer.slice(-50);
      }
    }
  }

  function enhancedError(...args) {
    // Always log to console
    originalConsoleError(...args);

    const logMessage = createLogMessage("error", args);

    // Try to send immediately, otherwise buffer it
    if (!sendLogMessage(logMessage)) {
      logBuffer.push(logMessage);
      // Keep buffer size reasonable
      if (logBuffer.length > 100) {
        logBuffer = logBuffer.slice(-50);
      }
    }
  }

  // Replace console methods with enhanced versions
  console.log = enhancedLog;
  console.error = enhancedError;

  // Export flush function to be called when WebSocket connects
  window.flushDebugLogBuffer = flushLogBuffer;
}

// Default configuration - will be loaded from storage
// A baked build (BUILD_CONFIG non-null) starts with NO port: the live 8772 is a default for an
// ordinary install, and a baked copy whose loadConfig refuses must have nothing dialable left.
// `configLoaded` is the second lock: connectToMCPServer does not run until loadConfig has
// succeeded, whoever asks (the init, the reconnect watchdog, the popup's Reconnect, a retry timer).
const BAKED = !!BUILD_CONFIG && typeof BUILD_CONFIG === 'object';
let configLoaded = false;
// Why a baked build refused its configuration (null otherwise). BUILD_CONFIG cannot change while
// the extension runs, so the refusal is final: initializeExtension stops retrying, and the toolbar
// and popup say "stopped" with this reason instead of "Connecting to ws://localhost:null…".
let configRefused = null;
let CONFIG = {
  hostname: 'localhost',
  port: BAKED ? null : 8772,
  retryInterval: 5000, // milliseconds (5 seconds default)
  maxRetries: -1, // -1 for infinite retries, or set a number
  pingTimeout: 5000 // ping timeout in milliseconds
};

let retryAttempts = 0;
const MAX_ABSOLUTE_RETRIES = 50; // Absolute maximum to prevent infinite loops

// Connection state surfaced to the popup for a live status line.
let reconnectTimer = null;
let connectionPhase = 'connecting'; // connected | connecting | waiting | stopped | gaveup
let nextRetryAt = null;             // epoch ms of the next scheduled reconnect (during 'waiting')
let stoppedByUser = false;          // user clicked Stop; suppress auto-reconnect + watchdog
let waitingTicker = null;           // 1s interval that ticks the toolbar countdown while 'waiting'

// Server health verified OVER the WebSocket, not just "socket is OPEN". A crashed
// or wedged server can leave a half-open socket that still reads OPEN, so we send a
// tiny request and require a timely response before calling the link green.
//   null  = unknown / first probe in flight
//   true  = server answered a health probe recently
//   false = socket claims OPEN but the server is not answering (wedged / half-open)
let serverHealthy = null;
let lastHealthOkAt = null;          // epoch ms of the last successful probe
let healthProbeTimer = null;        // setInterval handle while connected
let healthProbeFailures = 0;        // consecutive failures (drives the auto-reconnect)
let healthOkThisConnection = false; // has any probe succeeded since this socket opened?
// The server's REAL MCP HTTP port, learned over the WS health probe. The WS is on
// the correct port regardless of any HTTP-side drift, so this is authoritative and
// lets the Health pane self-correct a stale/guessed port. null until first learned.
let lastServerMcpPort = null;
// The server's own version, for the badge that says it is older than this extension.
// The health reply carries it; a server from before that field is asked once per
// connection through server.get_connections. null means unknown, and unknown never
// badges.
let serverVersion = null;
let serverVersionAsked = false;
const HEALTH_PROBE_INTERVAL_MS = 15000;
const HEALTH_PROBE_FAILURES_BEFORE_RECONNECT = 2;

// --- Live toolbar indicator ------------------------------------------------
// Reflect the connection phase on the toolbar ICON and tooltip so the state is
// visible WITHOUT opening the popup. The six phases collapse onto the four
// icon states here (connected: plug seated, green; unhealthy: seated, amber;
// connecting: pulled back, amber; disconnected: pulled clear, red; see
// assets/icons/README.md), and toolbar-icon.js owns everything downstream of
// that, including which of the two
// Firefox glyph sets reads against the toolbar. The tooltip (hover) carries what
// the icon cannot: which URL, which attempt, why a live socket is not counted
// healthy.
//
// The badge carries TEXT in one case only: a healthy connection to a server older than
// this extension shows an orange "!" (version-skew.js decides). Every other phase writes
// it empty: the old glyphs ("...", a dot, the retry count) said what the icon says now,
// and a button that says it twice is just noisier. The badge COLOUR is written in every
// phase: with the text empty nothing renders it, and the popup reads colour and text
// back as the one piece of connection state it can have synchronously on first paint,
// with no message round-trip that could momentarily paint a false "Disconnected" -- see
// renderConnection() in popup/popup.js.
//
// So toolbar-icon.js is no longer optional in practice: without it the button
// keeps its default picture and only the hover text moves.
function updateActionIndicator() {
  const ba = browser.browserAction;
  if (!ba || !ba.setBadgeText) return; // API unavailable (e.g. during teardown)

  const wsUrl = `ws://${CONFIG.hostname}:${CONFIG.port}`;
  let color, title, icon, badgeText = '';
  switch (connectionPhase) {
    case 'connected':
      if (serverHealthy === false) {
        // Socket is up but the server isn't answering health probes. The plug stays
        // SEATED and turns amber: plugged in with nothing answering is a different
        // thing to say than the pulled-back plug's "still dialling".
        color = '#f0ad4e'; icon = 'unhealthy';
        title = `BrowserPlug: Connected, but server not responding to health checks - ${wsUrl}`;
      } else if (serverHealthy === null) {
        // Just connected; first health probe is in flight. Brief, sub-second.
        color = '#1976d2'; icon = 'connecting'; title = `BrowserPlug: Connected, verifying server health\u2026 (${wsUrl})`;
      } else {
        // The one state somebody hovers to confirm rather than to diagnose, so it
        // answers "what is this button for?" instead of naming the socket.
        color = '#2e7d32'; icon = 'connected';
        title = 'BrowserPlug: Browser is connected to server which then can be used by AI Agents through MCP';
        if (serverIsOutdated()) {
          // The one phase that shows badge text. The icon stays the healthy plug: the
          // connection works, it is the server's build that is behind. Orange, not the
          // amber of "unhealthy", so the popup can tell the two apart by colour alone.
          badgeText = '!'; color = '#fd7e14';
          title = `BrowserPlug: Connected, but the server (v${serverVersion}) is older than this extension `
            + `(v${browser.runtime.getManifest().version}). Click for how to update.`;
        }
      }
      break;
    case 'connecting':
      color = '#1976d2'; icon = 'connecting'; title = `BrowserPlug: Connecting to ${wsUrl}\u2026`;
      break;
    case 'waiting': {
      let when = '';
      if (nextRetryAt) {
        const s = Math.max(0, Math.ceil((nextRetryAt - Date.now()) / 1000));
        when = `, next try in ~${s}s`;
      }
      const max = (CONFIG.maxRetries > 0) ? `/${CONFIG.maxRetries}` : '';
      color = '#f0ad4e'; icon = 'connecting';
      title = `BrowserPlug: Reconnecting, attempt ${retryAttempts}${max}${when}`;
      break;
    }
    case 'stopped':
      color = '#757575'; icon = 'disconnected'; title = `BrowserPlug: Stopped`;
      break;
    case 'gaveup':
      color = '#757575'; icon = 'disconnected'; title = `BrowserPlug: Cannot connect after ${retryAttempts} attempts - ${wsUrl}`;
      break;
    default:
      color = '#757575'; icon = 'disconnected'; title = `BrowserPlug: Disconnected`;
  }

  try {
    // Written on every pass, empty in every phase but the outdated-server one, not once
    // at startup: an in-place update leaves the old build's glyph sitting on the button
    // until the browser restarts.
    ba.setBadgeText({ text: badgeText });
    ba.setBadgeBackgroundColor({ color });
    ba.setTitle({ title });
    if (globalThis.browserplugToolbarIcon) globalThis.browserplugToolbarIcon.apply(icon);
  } catch (e) {
    console.error('updateActionIndicator failed:', e);
  }
}

// True when the server's version is known and lower than this extension's. Sits between
// updateActionIndicator() and setConnectionPhase() because the tests slice that span.
function serverIsOutdated() {
  const skew = globalThis.browserplugVersionSkew;
  const rt = browser.runtime;
  if (!skew || !rt || typeof rt.getManifest !== 'function') return false;
  return skew.serverIsOlder(rt.getManifest().version, serverVersion);
}

// Single choke point for phase changes so the toolbar indicator always tracks
// the real state. Set nextRetryAt / retryAttempts BEFORE calling this wherever
// the icon or tooltip depends on them.
function setConnectionPhase(phase) {
  connectionPhase = phase;
  updateActionIndicator();
  // While waiting, tick the tooltip every second so the "next try in ~Xs"
  // countdown stays live on the toolbar (and in the popup, which mirrors it).
  if (phase === 'waiting') {
    if (!waitingTicker) waitingTicker = setInterval(updateActionIndicator, 1000);
  } else if (waitingTicker) {
    clearInterval(waitingTicker);
    waitingTicker = null;
  }
}

function connectToMCPServer() {
  // Nothing dials until the configuration is known good. A baked test build whose bake is
  // unusable throws out of loadConfig, and every other path to this function (the one-minute
  // watchdog alarm, the popup's Reconnect, a retry timer) would otherwise dial the CONFIG default:
  // the developer's live server.
  if (!configLoaded) {
    console.warn('Not connecting: the configuration did not load (a baked build without a usable port stays offline)');
    return;
  }
  try {
    // We ARE the reconnect: any retry still armed (by scheduleReconnect) is now
    // redundant, and letting it fire would race a second attempt against this one.
    // The watchdog and the popup's Reconnect both land here with a timer pending.
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    // IMPORTANT: Only one WebSocket connection is allowed at a time
    // Disconnect any existing connection first to prevent multiple connections
    if (websocket && websocket.readyState !== WebSocket.CLOSED) {
      console.log('🔌 Disconnecting existing connection before creating new one');
      disconnect();
    }

    // Compute WebSocket URL dynamically using current config
    const WS_URL = `ws://${CONFIG.hostname}:${CONFIG.port}`;
    console.log(`🔗 Connecting to ${WS_URL} (attempt ${retryAttempts + 1})`);

    nextRetryAt = null;
    // Re-verify health from scratch on every (re)connect attempt.
    serverHealthy = null;
    serverVersion = null;
    serverVersionAsked = false;
    healthProbeFailures = 0;
    healthOkThisConnection = false;
    lastServerMcpPort = null;
    handshakeToken = null;
    setConnectionPhase('connecting');
    websocket = new WebSocket(WS_URL);

    // A socket we replaced still fires its events LATE (close in particular arrives
    // after the successor is already open). Every handler below therefore bails out
    // unless it is still THE current socket; otherwise a dead socket's onclose
    // would clear isConnected, kill the new connection's health probe and schedule
    // a redundant reconnect on top of a perfectly healthy link.
    const ws = websocket;
    // Everything that crosses this socket goes through its wire (ws-crypto.js): the
    // encrypted handshake when we hold a token, plaintext only for the token bootstrap.
    // Without the file nothing is sent at all; a plaintext fallback would put the token
    // back on the network.
    ws.binaryType = 'arraybuffer';
    const w = globalThis.BrowserplugWsCrypto
      ? globalThis.BrowserplugWsCrypto.createWire(ws, {
          onMessage: (text) => {
            if (websocket !== ws) return;
            let message;
            try {
              message = JSON.parse(text);
            } catch (e) {
              console.error('Unreadable frame from the server:', e);
              return;
            }
            Promise.resolve(handleMessage(message)).catch((e) => {
              console.error('Failed to handle a server message:', e);
            });
          },
          onFailure: (e) => {
            if (websocket !== ws) return;
            journalNote('error', { reason: `wire: ${(e && e.message) || e}` });
          }
        })
      : null;
    if (!w) console.error('ws-crypto.js did not load; this connection cannot send anything');
    wire = w;

    ws.onopen = () => {
      if (websocket !== ws) return;
      console.log('Connected to MCP server');
      journalNote('open');
      isConnected = true;
      retryAttempts = 0; // Reset retry counter on successful connection
      connectionRetryAttempts = 0; // Reset connection retry counter
      stoppedByUser = false;
      nextRetryAt = null;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      setConnectionPhase('connected');

      // Announce the extension version + diagnostic state (surfaced on /health).
      // The server gives the hello a deadline and drops a socket that misses it, so
      // this sends from the cache when there is one and awaits nothing.
      sendExtensionHelloNow();
      // …and what this browser currently holds (window/tab counts for the map).
      sendBrowserState();

      // Start verifying server health over the WS. The icon stays amber and the
      // tooltip says "verifying" until the first probe answers; then green, or
      // amber still if the server is up at the socket level but not responding.
      startHealthProbe();

      // Send an immediate debug message to test after a small delay
      setTimeout(() => {
        console.log('🔌 WebSocket connection established and ready');
      }, 200);

      // Flush any buffered debug logs
      if (typeof window.flushDebugLogBuffer === 'function') {
        setTimeout(() => {
          window.flushDebugLogBuffer();
        }, 100);
      }
    };

    ws.onmessage = (event) => {
      if (websocket !== ws || !w) return;
      w.receive(event.data);
    };

    ws.onclose = (event) => {
      if (w) w.socketClosed(event && event.code, event && event.reason);
      if (websocket !== ws) return; // superseded socket; its successor owns the state
      console.log('Disconnected from MCP server');
      isConnected = false;
      stopHealthProbe();
      serverHealthy = null;
      serverVersion = null;
      // 4401: the server wants a token we didn't present. Its close reason tells a
      // same-machine browser where to fetch the one it minted; handleUnauthorized owns
      // the reconnect from here (it may reconnect at once, or back off like anything else).
      if (event && event.code === WS_CLOSE_UNAUTHORIZED) {
        // Journalled as `rejected` by handleUnauthorized, which is the one that knows
        // a 4401 from an ordinary close.
        handleUnauthorized(event.reason);
        return;
      }
      journalNote('close', { code: event && event.code, reason: event && event.reason });
      // Not a 4401: whatever refused the token is not what answers (or fails to) now, so
      // the popup stops saying "token rejected" and shows the real state.
      if (tokenTrust) tokenTrust.clearRejection();
      if (stoppedByUser) {
        nextRetryAt = null;
        setConnectionPhase('stopped');
      } else {
        scheduleReconnect();
      }
    };

    ws.onerror = (error) => {
      if (websocket !== ws) return;
      // Not console.error: an unreachable server is a normal state (browser up, server not
      // started yet), and error-level output lands in the extension's error list. The journal
      // below is the record.
      console.debug('WebSocket error:', error);
      journalNote('error', { reason: (error && error.message) || 'socket error' });
    };
  } catch (error) {
    console.error('Failed to connect to MCP server:', error);
    journalNote('error', { reason: (error && error.message) || String(error) });
    scheduleReconnect();
  }
}

// The current socket's wire (ws-crypto.js createWire), replaced with the socket.
let wire = null;

// The one way a JSON frame reaches the server. Frames sent before the hello is out wait
// behind it inside the wire, so nothing overtakes the handshake. Returns false when there
// is no open socket to send on.
function wireSend(message) {
  if (!websocket || websocket.readyState !== WebSocket.OPEN || !wire) return false;
  return wire.send(JSON.stringify(message));
}

// --- Connection journal ------------------------------------------------------
// The ring buffer, its storage write-through and the since-last-hello window live in
// the shared connection-journal.js, which registers the singleton these four helpers
// reach for. They are guarded rather than referencing it directly because the JS twin
// suites evaluate this block on its own, and a connection that stops working because
// a diagnostic file failed to load would be the wedge this exists to explain.
function journalNote(event, fields) {
  const j = globalThis.browserplugJournal;
  if (!j) return null;
  try { return j.note(event, fields); } catch (e) { return null; }
}

function journalSinceLastHello() {
  const j = globalThis.browserplugJournal;
  if (!j) return [];
  try { return j.sinceLastHello(); } catch (e) { return []; }
}

function journalHelloSent() {
  const j = globalThis.browserplugJournal;
  if (!j) return;
  try { j.noteHelloSent(); } catch (e) { /* the frame is already on the wire */ }
}

function journalRecent(n) {
  const j = globalThis.browserplugJournal;
  if (!j) return [];
  try { return j.recent(n); } catch (e) { return []; }
}

// Report the extension's local-file (file://) reading capability for /health.
// Safari: extension.isAllowedFileSchemeAccess() answers false (measured on 27.0.1) and
// file:// is unsupported, so the state is reported as it is, not as a setting to flip.
// browser_major is Safari's own major, read from "Version/x.y.z" in the user agent: Safari
// has no getBrowserInfo and no userAgentData.
function safariVersionFromUA() {
  try {
    const m = /Version\/(\d+(?:\.\d+){0,2})/.exec((navigator && navigator.userAgent) || '');
    return m ? m[1] : null;
  } catch (e) { return null; }
}

async function getFileAccessState() {
  const v = safariVersionFromUA();
  const browserMajor = v ? parseInt(v, 10) : null;
  let canReadFiles = null;
  try {
    if (browser.extension && browser.extension.isAllowedFileSchemeAccess) {
      canReadFiles = await browser.extension.isAllowedFileSchemeAccess();
    }
  } catch (e) {
    console.error('isAllowedFileSchemeAccess failed:', e);
  }
  return { can_read_files: canReadFiles, browser_major: browserMajor };
}

// --- Browser identity -------------------------------------------------------
// The server keys its browser registry (multiple Firefoxes on one server) on this
// id, so it must be STABLE across a Firefox restart AND an extension reload;
// hence minted once and persisted.
// storage.LOCAL, never storage.sync: Firefox Sync propagates sync'd values to the
// user's OTHER profiles/machines, which would give two live browsers the same
// identity and collapse them into a single registry entry.
const INSTANCE_ID_KEY = 'instanceId';
let instanceIdPromise = null;

async function getInstanceId() {
  if (!instanceIdPromise) {
    instanceIdPromise = (async () => {
      const stored = await browser.storage.local.get({ [INSTANCE_ID_KEY]: null });
      if (stored && stored[INSTANCE_ID_KEY]) return stored[INSTANCE_ID_KEY];
      const id = crypto.randomUUID();
      await browser.storage.local.set({ [INSTANCE_ID_KEY]: id });
      return id;
    })().catch((e) => {
      instanceIdPromise = null; // never cache a failed mint; the next hello retries it
      throw e;
    });
  }
  return instanceIdPromise;
}

// --- Which browser is this, really? -----------------------------------------
// Safari has no runtime.getBrowserInfo() and no navigator.userAgentData. What it does say:
// the user agent carries "Version/x.y.z" (the real Safari version; the OS version inside
// it is frozen), navigator.vendor is "Apple Computer, Inc.", and runtime.getURL('') starts
// with "safari-web-extension:". The extension's socket peer is the shared WebKit
// networking service, not Safari, so the server cannot name the browser from the
// connection; everything it needs is in this object, and `engine` is "webkit".
function buildBrowserInfo() {
  const info = { engine: 'webkit', name: 'Safari' };
  const v = safariVersionFromUA();
  if (v) info.version = v;
  try { info.vendor = (navigator && typeof navigator.vendor === 'string' && navigator.vendor)
    ? navigator.vendor : 'Apple Computer, Inc.'; } catch (e) { info.vendor = 'Apple Computer, Inc.'; }
  try { info.userAgent = navigator ? navigator.userAgent : undefined; } catch (e) { /* none */ }
  return info;
}

// Identity + display info for the server's browser roster. Never throws: a missing piece
// degrades to null rather than costing us the whole hello.
async function getBrowserIdentity() {
  const identity = { instance_id: null, platform: null, browserInfo: null };
  try {
    identity.instance_id = await getInstanceId();
  } catch (e) {
    console.error('instance_id unavailable:', e);
  }
  try {
    if (browser.runtime.getPlatformInfo) {
      const p = await browser.runtime.getPlatformInfo();
      identity.platform = { os: p.os, arch: p.arch };
    }
  } catch (e) {
    console.error('getPlatformInfo failed:', e);
  }
  try {
    identity.browserInfo = buildBrowserInfo();
  } catch (e) {
    console.error('buildBrowserInfo failed:', e);
  }
  return identity;
}

// --- The WebSocket token ----------------------------------------------------
// The server always has one (it mints and persists one on first run). Two ways we can
// hold it, in precedence order:
//
//   1. `connectionToken` in storage.SYNC; typed by the user into the options page. It is
//      the ONLY way a browser on ANOTHER machine can be configured: that browser cannot
//      reach the server's localhost-only token endpoint. Explicit user intent wins.
//   2. `autoToken` in storage.LOCAL; pulled from the server itself after it closed us
//      with 4401 (handleUnauthorized). Zero user action for a same-machine browser.
//
// The auto-pulled one lives in storage.LOCAL and never in storage.sync: Firefox Sync
// propagates sync'd values to the user's OTHER machines/profiles, and this is a secret
// belonging to ONE server on ONE machine; syncing it would leak it off this box.
//
// Both are deliberately kept OUT of CONFIG (which is console-logged and handed to the
// popup wholesale) and are never logged.
const AUTO_TOKEN_KEY = 'autoToken';
const WS_CLOSE_UNAUTHORIZED = 4401;          // the server's "you need a token" close code
const TOKEN_ENDPOINT_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_TOKEN_BOOTSTRAP_ATTEMPTS = 3;      // then back off; never a fetch loop
let tokenBootstrapAttempts = 0;              // reset once a health probe answers (= we're in)
let lastAuthError = null;                    // surfaced in the connection-status payload

async function getManualToken() {
  try {
    const { connectionToken } = await browser.storage.sync.get({ connectionToken: '' });
    return typeof connectionToken === 'string' ? connectionToken.trim() : '';
  } catch (e) {
    console.error('Failed to read the connection token:', e);
    return '';
  }
}

async function getAutoToken() {
  try {
    const stored = await browser.storage.local.get({ [AUTO_TOKEN_KEY]: '' });
    const token = stored && stored[AUTO_TOKEN_KEY];
    return typeof token === 'string' ? token.trim() : '';
  } catch (e) {
    console.error('Failed to read the auto-pulled token:', e);
    return '';
  }
}

async function getConnectionToken() {
  const manual = await getManualToken();
  if (manual) return manual;
  return getAutoToken();
}

// The 4401 close reason names the server's token endpoint, including its REAL MCP port,
// which we cannot guess (tests and multi-server setups use dynamic ports). Only a LOOPBACK
// http URL is ever honoured: a token fetched from anywhere else would be a stranger's
// token, and the very next thing we would do with it is present it to a server.
function parseTokenEndpoint(reason) {
  const match = /\bhttps?:\/\/\S+/.exec(String(reason || ''));
  if (!match) return null;
  let url;
  try {
    url = new URL(match[0]);
  } catch (e) {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');   // [::1] -> ::1
  if (url.protocol !== 'http:' || !TOKEN_ENDPOINT_LOOPBACK_HOSTS.has(host)) {
    console.warn('Ignoring a non-loopback token endpoint offered by the server');
    return null;
  }
  return url.href;
}

// --- Re-keying guard (review S5) ---------------------------------------------
// token-trust.js holds the rules: when the auto-pulled token may be replaced without a
// click, which token endpoints are honoured, and the "token rejected" state. These
// wrappers are the names the rest of this file (and the JS twins) call.
const tokenTrust = globalThis.BrowserplugTokenTrust
  ? globalThis.BrowserplugTokenTrust.create({ storage: () => browser.storage.local })
  : null;
let handshakeToken = null;   // the token this socket's handshake used; null until it starts

// Without the module no token endpoint is trusted, so every 4401 waits for the user.
async function isTokenProven() {
  return tokenTrust ? tokenTrust.isProven() : true;
}

// Every health answer proves this socket is authenticated.
async function markTokenProven(mcpPort) {
  if (!tokenTrust) return;
  await tokenTrust.noteAuthenticated({
    encrypted: !!(wire && wire.encrypted),
    handshakeToken,
    readAutoToken: getAutoToken,
    mcpPort
  });
}

function endpointMatchesConfig(href) {
  return !!tokenTrust && tokenTrust.endpointMatches(href, CONFIG);
}

function tokenTrustStatus() {
  return tokenTrust ? tokenTrust.status()
    : { tokenRejected: false, tokenAdoptable: false, adoptError: null };
}

// The user's Re-authorize click: token-trust.js checks, fetches and stores; this reconnects.
async function adoptServerToken() {
  if (!tokenTrust) return { ok: false, error: 'token-trust.js did not load' };
  if (!configLoaded) return { ok: false, error: 'the configuration did not load' };
  const res = await tokenTrust.adopt(CONFIG, {
    fetch: (url, init) => fetch(url, init),
    storeToken: (token) => browser.storage.local.set({ [AUTO_TOKEN_KEY]: token }),
    journal: journalNote
  });
  if (!res.ok) return res;
  lastAuthError = null;
  tokenBootstrapAttempts = 0;
  invalidateHelloCache();
  journalNote('reconnect', { reason: 'new token' });
  connectToMCPServer();
  return res;
}

// The server's close reason for "your socket opened but no hello arrived in time".
// It leads with this phrase precisely so the extension can tell the two 4401s apart;
// a token rejection still reads "token required: …".
const HELLO_TIMEOUT_REASON = 'hello timeout';

function isHelloTimeoutReason(reason) {
  return String(reason || '').trim().toLowerCase().startsWith(HELLO_TIMEOUT_REASON);
}

// The server closed us with 4401: it wants a token we don't have. If the server is on THIS
// machine it will have told us where to get it; fetch it once and come straight back.
// Bounded on every axis: a server that keeps rejecting us must never become a fetch loop.
async function handleUnauthorized(reason) {
  lastAuthError = String(reason || 'the server rejected this connection (no valid token)');
  // Not an error yet. A browser on its first run has no token, the server says so, and
  // the fetch below answers it in milliseconds; Chrome lists every console.error on
  // chrome://extensions under Errors, so logging this line there reported a working
  // bootstrap as a failure. Each path below that really fails logs `rejected` itself.
  const rejected = `Server rejected the connection: ${lastAuthError}`;
  journalNote('rejected', { code: WS_CLOSE_UNAUTHORIZED, reason: lastAuthError });

  if (stoppedByUser) {
    nextRetryAt = null;
    console.log(rejected);
    setConnectionPhase('stopped');
    return;
  }

  // Not a verdict on our credential: the server never saw a hello inside its window.
  // On a browser thrashing at the edge of its memory that is a timing failure, and
  // spending an HTTP round trip to re-fetch a token we already hold makes the next
  // attempt slower, which is the wrong direction. Reconnect instead — onopen sends
  // the cached hello with nothing to await.
  if (isHelloTimeoutReason(reason)) {
    console.warn('The server closed us for a late hello, not a bad token; reconnecting ' +
                 'without a token fetch.');
    scheduleReconnect();
    return;
  }

  const manual = await getManualToken();
  if (manual) {
    // The user typed a token and the server said no. Silently replacing it would hide a
    // real misconfiguration (and break "manual wins"), so surface it and back off.
    console.error(`${rejected}. ` +
                  'The token set in Options was rejected by the server. Check it against ' +
                  'the value the server printed, or clear it, and a browser on the same ' +
                  'machine as the server will configure itself.');
    // Manual wins, so adopting an auto token could not fix this; drop any offer to.
    if (tokenTrust) tokenTrust.clearRejection();
    scheduleReconnect();
    return;
  }

  const endpoint = parseTokenEndpoint(reason);
  if (await isTokenProven()) {
    // A token that already worked is never replaced on the server's say-so alone.
    if (tokenTrust) tokenTrust.noteRejected(endpoint, CONFIG);
    journalNote('token_fetch', { reason: 'needs user' });
    console.warn(`${rejected}. The stored token worked before; not replacing it ` +
                 'automatically. Re-authorize from the popup to adopt the server\'s token.');
    scheduleReconnect();
    return;
  }

  if (endpoint && !endpointMatchesConfig(endpoint)) {
    console.error(`${rejected}. The token endpoint is not on the origin this browser is ` +
                  'configured for; ignoring it.');
    journalNote('token_fetch', { reason: 'endpoint refused' });
    scheduleReconnect();
    return;
  }

  if (tokenBootstrapAttempts >= MAX_TOKEN_BOOTSTRAP_ATTEMPTS) {
    console.error(`${rejected}. Gave up fetching a token from the server; ` +
                  'falling back to the normal ' +
                  'reconnect backoff.');
    scheduleReconnect();
    return;
  }

  if (!endpoint) {
    console.error(rejected);
    scheduleReconnect();   // remote server, or an old one with no endpoint to offer
    return;
  }

  console.log(`The server asked for a token; fetching it from ${endpoint}`);
  tokenBootstrapAttempts++;
  let token = '';
  try {
    const response = await fetch(endpoint, { cache: 'no-store' });
    if (!response.ok) {
      journalNote('token_fetch', { reason: `http ${response.status}` });
      throw new Error(`HTTP ${response.status}`);
    }
    const body = await response.json();
    token = (body && typeof body.token === 'string') ? body.token.trim() : '';
  } catch (e) {
    console.error(`${rejected}. Could not fetch a token from the server: ${e && e.message}`);
    scheduleReconnect();
    return;
  }
  if (!token) {
    console.error(`${rejected}. The server's token endpoint returned no token.`);
    journalNote('token_fetch', { reason: 'empty' });
    scheduleReconnect();
    return;
  }

  try {
    await browser.storage.local.set({ [AUTO_TOKEN_KEY]: token });
  } catch (e) {
    console.error(`${rejected}. Could not store the token from the server:`, e);
    journalNote('token_fetch', { reason: 'store failed' });
    scheduleReconnect();
    return;
  }

  journalNote('token_fetch', { reason: 'stored' });
  // A hello built before this moment would present the token the server just rejected.
  invalidateHelloCache();
  console.log('Configured this browser with the local server\'s token; reconnecting');
  journalNote('reconnect', { reason: 'new token' });
  connectToMCPServer();   // immediately: we now have exactly what the server asked for
}

// Which optional platform APIs this browser actually has, probed rather than inferred
// from a version string. A fork reports the Firefox it is BUILT ON, and forks trail that
// build by their own release cadence, so "Firefox 153 has getDocumentId, therefore this
// browser does" is a guess. Feature detection is the only honest answer, and it is what
// the code paths themselves branch on.
//
// Whether a CONTENT script has been observed reporting a documentId. Assigned by
// noteContentDocIdSupport (down by runAutomation) the first time the toolkit answers, and
// declared HERE so it sits inside the same region as its reader - the hello slice and the
// runAutomation slice are taken separately by the JS twins, and a reference that escapes
// its slice breaks the harness rather than the product. null = not yet observed.
let CONTENT_DOC_ID_SUPPORT = null;

// documentId (Firefox 153+, Chromium since MV3): a stable per-document identity.
// frameId is NOT one - ids are reused, and a navigation replaces the document underneath
// the same frameId, which is why a stale snapshot ref cannot currently be told apart
// from one whose element simply went away.
function getApiSupport() {
  // Read through a local alias on purpose. addons-linter checks every literal
  // `browser.runtime.<name>` chain against strict_min_version and reports this one as
  // unsupported on Firefox 140 (INCOMPATIBLE_API) although the call is feature-detected
  // and never made where the API is missing; the alias says the same thing to a reader
  // and nothing to the linter.
  const rt = browser.runtime;
  return {
    // Probed in the BACKGROUND context.
    documentId: !!rt && typeof rt.getDocumentId === 'function',
    // Probed where it is actually USED. The background answer is a necessary condition,
    // not a sufficient one: the features that depend on documentId run in content scripts
    // (automation.js stamping snapshot results, and the wrapper around page_eval), and a
    // context can lack an API the background has. Reporting only the background reading
    // would claim a working capability on a browser where the content side comes back
    // empty - the same shape of confidently-wrong answer this probe exists to avoid.
    // null until a content script has actually reported once; that is UNKNOWN, not false.
    documentIdInContent: CONTENT_DOC_ID_SUPPORT
  };
}

// --- The hello, and why it is cached -----------------------------------------
// Four of the hello's five inputs are IPC or disk round trips: getFileAccessState()
// (runtime.getBrowserInfo + extension.isAllowedFileSchemeAccess), getProxyPermissionState(),
// getBrowserIdentity() (storage.local + getPlatformInfo + getBrowserInfo) and
// getConnectionToken() (storage.sync + storage.local). Awaiting all four before the frame
// goes out costs nothing on a healthy browser and is the whole hello budget on one that is
// thrashing: on 2026-09-21 two reconnects opened their sockets and were dropped for a hello
// the server never received.
//
// So the answers are kept. Once a hello has been built, a reconnect sends from that cache
// synchronously out of onopen and refreshes it afterwards for the next time. The first-ever
// connect has nothing cached and takes the live path, which is also what the watchdog runs
// while connected — that periodic hello exists to re-report a file-access opt-in, so it must
// read the toggle rather than the memory of it.
//
// Anything that can change an input invalidates the cache: a permission granted or revoked,
// either token key changing under us, and the token this extension stores itself after a
// 4401. A stale hello is worse than a slow one.
let helloCache = null;
let helloCacheGen = 0;        // bumped by every invalidation
let helloRefreshGen = -1;     // the generation a refresh is currently running for

async function buildHelloInputs() {
  const fileAccess = await getFileAccessState();
  const proxyAccess = await getProxyPermissionState();
  const identity = await getBrowserIdentity();
  const token = await getConnectionToken();
  return { fileAccess, proxyAccess, identity, token };
}

function helloDataFrom(inputs, encrypted) {
  const identity = inputs.identity || {};
  const data = {
    version: browser.runtime.getManifest().version,
    // Top-level engine discriminator for the server's browser-naming path (also carried
    // inside browserInfo). Safari is "webkit"; the server never infers it from the socket.
    engine: 'webkit',
    // 'all' | 'partial' | 'none' | null (unknown): whether the user has allowed this
    // extension on every website (safari-port.md, section 4). Read live, like apiSupport:
    // the grant changes while the hello cache sits still.
    siteAccess: SITE.state() === 'unknown' ? null : SITE.state(),
    fileAccess: inputs.fileAccess,
    proxyAccess: inputs.proxyAccess,
    // Read live on every hello: it is synchronous, and a content script may have
    // reported documentId support since the cache was built.
    apiSupport: getApiSupport(),
    instance_id: identity.instance_id,
    platform: identity.platform,
    // What the browser CLAIMS to be. A fork says "Firefox" here (Zen does), so the
    // server only trusts this for a REMOTE browser, where it has no process to probe.
    browserInfo: identity.browserInfo,
    // "Reject me with a /ws-token URL and I will fetch it and come back." The server
    // needs this to tell us apart from an extension too old to bootstrap a token, which
    // it must let in rather than brick (see _authenticate_extension).
    tokenBootstrap: true
  };
  // Omitted entirely when unset; a server that requires one must not see an
  // empty string and take it for an answer.
  // Only in a plaintext hello, which today means an older server. An encrypted hello
  // needs none: the handshake has already proved the token without sending it.
  if (inputs.token && !encrypted) data.token = inputs.token;
  // What happened to this connection since the last hello went out. Absent when
  // nothing did, which is the ordinary case for a browser that stays connected.
  const journal = journalSinceLastHello();
  if (journal.length) data.journal = journal;
  return data;
}

// The first hello on a socket starts its wire: with a token that is the encrypted
// handshake, whose first frame leaves synchronously, and the hello follows as the first
// sealed record. Later hellos (the watchdog's) are ordinary frames.
function sendHelloFrame(inputs) {
  if (!websocket || websocket.readyState !== WebSocket.OPEN || !wire) return false;
  const w = wire;
  const helloText = (encrypted) => {
    const text = JSON.stringify({ type: 'extension_hello', data: helloDataFrom(inputs, encrypted) });
    journalHelloSent();
    return text;
  };
  if (w.started) return w.send(helloText(w.encrypted));
  handshakeToken = inputs.token || '';
  w.start(inputs.token, helloText).then((r) => {
    if (r && r.encrypted) console.log(`Encrypted connection established (ML-KEM: ${r.kem})`);
  }, (e) => {
    // A 4401 from the server lands in onclose as well, which owns the recovery; this
    // only records what the handshake itself saw.
    console.warn(`Encrypted handshake did not complete: ${e && e.message}`);
  });
  return true;
}

function refreshHelloCache() {
  if (helloRefreshGen === helloCacheGen) return;   // already refreshing this generation
  const gen = helloCacheGen;
  helloRefreshGen = gen;
  buildHelloInputs()
    .then((inputs) => { if (gen === helloCacheGen) helloCache = inputs; })
    .catch((e) => { console.error('Could not refresh the cached hello:', e); })
    .then(() => { if (helloRefreshGen === gen) helloRefreshGen = -1; });
}

function invalidateHelloCache() {
  helloCache = null;
  helloCacheGen++;
  refreshHelloCache();
}

// Announce identity + version + diagnostic state to the server (surfaced on /health).
// Reads everything live, so this is what the watchdog runs while connected and what a
// first connect falls back to.
async function sendExtensionHello() {
  if (!websocket || websocket.readyState !== WebSocket.OPEN) return;
  try {
    const gen = helloCacheGen;
    const inputs = await buildHelloInputs();
    if (gen === helloCacheGen) helloCache = inputs;
    sendHelloFrame(inputs);
  } catch (e) {
    console.error('Failed to send extension_hello:', e);
  }
}

// The (re)connect path: on the wire before the event loop turns, whenever we have
// been connected once already.
function sendExtensionHelloNow() {
  if (helloCache) {
    try {
      sendHelloFrame(helloCache);
    } catch (e) {
      console.error('Failed to send extension_hello:', e);
    }
    refreshHelloCache();   // for the next reconnect, off the critical path
    return;
  }
  sendExtensionHello();
}

// A grant, a revocation or a token edited elsewhere must not ride a cached hello.
// Guarded per site: these are registered at top level, and the JS twins evaluate this
// block against a browser object that carries only the two storage areas.
if (browser.permissions && browser.permissions.onAdded) {
  browser.permissions.onAdded.addListener(() => { invalidateHelloCache(); });
}
if (browser.permissions && browser.permissions.onRemoved) {
  browser.permissions.onRemoved.addListener(() => { invalidateHelloCache(); });
}
// site-access.js re-reads the grant on those two events; a change of its answer is what the
// server and the popup care about, and a hello that carries it goes out at once.
SITE.onChange(() => {
  invalidateHelloCache();
  if (isConnected) sendExtensionHello();
});
if (browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (!changes) return;
    if (area === 'sync' && changes.connectionToken) invalidateHelloCache();
    else if (area === 'local' && changes[AUTO_TOKEN_KEY]) invalidateHelloCache();
    // Options > General writes mcpPort straight to storage; endpointMatchesConfig reads it
    // from CONFIG, which loadConfig filled only once.
    if (area === 'sync' && changes.mcpPort) CONFIG.mcpPort = validPort(changes.mcpPort.newValue);
  });
}

function scheduleReconnect() {
  // Never let two retry timers run at once; they would double the attempt rate
  // and each fire its own connectToMCPServer().
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

  if (stoppedByUser) {
    nextRetryAt = null;
    setConnectionPhase('stopped');
    return;
  }
  retryAttempts++;

  // Check configured max retries
  if (CONFIG.maxRetries > 0 && retryAttempts > CONFIG.maxRetries) {
    nextRetryAt = null;
    setConnectionPhase('gaveup');
    console.error(`Configured max retry attempts (${CONFIG.maxRetries}) exceeded. Stopping reconnection attempts.`);
    return;
  }

  // Absolute safety cap only applies when a FINITE retry limit is configured.
  // With the default infinite setting (maxRetries = -1) we retry forever, so the
  // extension always recovers on its own once the server is back up.
  if (CONFIG.maxRetries >= 0 && retryAttempts > MAX_ABSOLUTE_RETRIES) {
    nextRetryAt = null;
    setConnectionPhase('gaveup');
    console.error(`Absolute max retry attempts (${MAX_ABSOLUTE_RETRIES}) exceeded. Stopping reconnection attempts.`);
    return;
  }

  nextRetryAt = Date.now() + CONFIG.retryInterval;
  setConnectionPhase('waiting');
  console.log(`Scheduling reconnection attempt ${retryAttempts} in ${CONFIG.retryInterval}ms`);
  journalNote('retry', { attempt: retryAttempts, reason: `${CONFIG.retryInterval}ms` });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToMCPServer();
  }, CONFIG.retryInterval);
}

// Function to update configuration (can be called from popup or other scripts).
// `persist` writes the new values back to storage; the "Reset to Defaults" path
// passes false so storage stays empty (options.js has already cleared it) while
// the running session still adopts the defaults.
function updateConfig(newConfig, persist = true) {
  // A baked build's server is the bake's: neither the options page nor "Reset to Defaults" may move it.
  if (BAKED) {
    newConfig = Object.assign({}, newConfig);
    delete newConfig.hostname;
    delete newConfig.port;
    persist = false;
  }
  Object.assign(CONFIG, newConfig);
  console.log('Configuration updated:', CONFIG);
  console.log('New WebSocket URL will be:', `ws://${CONFIG.hostname}:${CONFIG.port}`);

  // Keep the toolbar tooltip's URL fresh after a settings change.
  updateActionIndicator();

  // Save to storage for persistence
  if (persist) {
    browser.storage.sync.set({
      hostname: CONFIG.hostname,
      port: CONFIG.port,
      retryInterval: CONFIG.retryInterval,
      maxRetries: CONFIG.maxRetries,
      pingTimeout: CONFIG.pingTimeout
    });
  }

  // Reconnect with new settings if currently connected
  if (isConnected || websocket) {
    console.log('Reconnecting with new configuration...');
    disconnect();
    connectToMCPServer();
  }
}

// Load configuration from storage on startup
// The MCP HTTP port setting as a usable number, or null (unset, junk, out of range).
function validPort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

async function loadConfig() {
  // BUILD_CONFIG (config.js) wins over storage UNCONDITIONALLY when non-null: the test
  // harness bakes the port of its own server there, so a test browser dials only that port.
  // Production ships BUILD_CONFIG = null and falls through to storage. (A missing config.js
  // never gets here: the first lines of this file refuse to start without it.)
  if (BUILD_CONFIG && typeof BUILD_CONFIG === 'object') {
    // A baked config that lacks a usable port must not dial the live one: with no valid wsPort
    // this throws, initializeExtension stops (the bake cannot change at runtime), and nothing
    // ever connects (fail closed). A test bake that names 8772, the live server's port, is as
    // wrong as none.
    const bakedPort = Number.isInteger(BUILD_CONFIG.wsPort) ? validPort(BUILD_CONFIG.wsPort) : null;
    if (bakedPort === null || (BUILD_CONFIG.testMode === true && bakedPort === 8772)) {
      configRefused = 'BUILD_CONFIG has no usable wsPort (' + JSON.stringify(BUILD_CONFIG.wsPort) +
        '): refusing to fall back to the live server port 8772';
      const e = new Error(configRefused);
      e.code = 'CONFIG_REFUSED';
      throw e;
    }
    CONFIG.hostname = BUILD_CONFIG.wsHost || 'localhost';
    CONFIG.port = bakedPort;
    CONFIG.mcpPort = validPort(BUILD_CONFIG.storageSeed && BUILD_CONFIG.storageSeed.mcpPort);
    console.log(`📋 Config from BUILD_CONFIG (test bake): ws://${CONFIG.hostname}:${CONFIG.port}`);
    // The popup, options page and test.* helpers read storage.sync, which BUILD_CONFIG never
    // touches; under testMode the baked seed is mirrored there once, so the UI reports the
    // test configuration. Awaited, so the seed is in place before the first connect.
    if (BUILD_CONFIG.testMode && BUILD_CONFIG.storageSeed &&
        typeof BUILD_CONFIG.storageSeed === 'object') {
      try {
        await browser.storage.sync.set(BUILD_CONFIG.storageSeed);
      } catch (e) {
        console.warn('BUILD_CONFIG storage seed failed:', (e && e.message) || e);
      }
    }
    configLoaded = true;
    return;
  }

  // Load from storage - browser.storage.sync.get() always succeeds
  const result = await browser.storage.sync.get({
    hostname: 'localhost',
    port: 8772,
    retryInterval: 5000,
    maxRetries: -1,
    pingTimeout: 5000,
    // Test configuration overrides (set by test framework)
    testPort: null,
    testHostname: null,
    mcpPort: null       // Options > General: the server's MCP HTTP port (serves /ws-token)
  });

  // Check if we're in a test environment waiting for configuration
  const isTestEnvironment = result.testPort !== null || result.testHostname !== null;
  const hasValidTestConfig = result.testPort && result.testPort !== 8772;

  // In test environment, wait longer for configuration to be ready
  if (isTestEnvironment && !hasValidTestConfig) {
    throw new Error('Test environment detected but configuration not ready');
  }

  // Apply configuration with test overrides taking priority
  CONFIG.hostname = result.testHostname || result.hostname;
  CONFIG.port = result.testPort || result.port;
  CONFIG.retryInterval = result.retryInterval;
  CONFIG.maxRetries = result.maxRetries;
  CONFIG.pingTimeout = result.pingTimeout;
  CONFIG.mcpPort = validPort(result.mcpPort);

  const overridden = (result.testPort || result.testHostname) ? ' (test overrides active)' : '';
  console.log(`📋 Config loaded: ws://${CONFIG.hostname}:${CONFIG.port}${overridden}`);
  configLoaded = true;
}

// Disconnect function
function disconnect() {
  stopHealthProbe();
  if (websocket) {
    websocket.close();
    websocket = null;
  }
  wire = null;
  isConnected = false;
}

// --- Server-health probe over the WS ---------------------------------------
// A socket in readyState OPEN does NOT prove the server is alive; a crashed or
// wedged server can leave a half-open socket that still reads OPEN. We send a
// tiny `server.health` request and require a timely response before classifying
// the connection green; otherwise the icon stays amber, and after a couple
// of failures we drop the socket so the reconnect loop can re-establish (or
// honestly show "reconnecting") instead of sitting falsely green.
async function probeServerHealth() {
  // A probe AWAITS a response, so the socket it was launched on can be replaced
  // (reconnect, config change) while it is in flight. Its late answer must not
  // touch the successor's health state; a stale failure would otherwise count
  // toward the NEW connection's "2 failures" and drop a perfectly healthy socket.
  const ws = websocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const timeout = Math.max(2000, CONFIG.pingTimeout || 5000);
  try {
    const data = await requestFromServer('server.health', {}, timeout);
    if (websocket !== ws) return; // superseded mid-probe; the successor owns the state
    serverHealthy = true;
    healthProbeFailures = 0;
    healthOkThisConnection = true;
    lastHealthOkAt = Date.now();
    // The server is answering us: this socket is authenticated. Clear the token-bootstrap
    // budget so a LATER 4401 (the user rotated the token) gets a fresh chance to
    // self-configure instead of inheriting an exhausted counter.
    tokenBootstrapAttempts = 0;
    lastAuthError = null;
    // Remember the server's actual MCP HTTP port so the Health pane can reconcile
    // a drifted/guessed port against it.
    if (data && typeof data.mcp_port === 'number') lastServerMcpPort = data.mcp_port;
    markTokenProven(data && data.mcp_port);
    if (data && typeof data.server_version === 'string') {
      serverVersion = data.server_version;
    } else if (!serverVersionAsked) {
      serverVersionAsked = true;
      lookUpServerVersion(ws);
    }
    // Refresh the browser's window/tab counts on the same tick; the event
    // listeners cover the common changes, this covers everything else (and any
    // push lost while the socket was down) without a timer of its own.
    sendBrowserState();
    updateActionIndicator();
  } catch (e) {
    if (websocket !== ws) return; // superseded mid-probe; this failure was the old socket's
    healthProbeFailures++;
    serverHealthy = false;
    updateActionIndicator();
    console.warn(`Server health probe failed (${healthProbeFailures}): ${e && e.message}`);
    // Only force a reconnect once we KNOW this server answers health probes and it
    // has since gone silent; that's the half-open/wedged case reconnecting fixes.
    // If no probe ever succeeded on this socket (e.g. a server too old to know the
    // action), stay put and just show amber rather than thrashing the connection.
    if (healthOkThisConnection &&
        healthProbeFailures >= HEALTH_PROBE_FAILURES_BEFORE_RECONNECT &&
        ws.readyState === WebSocket.OPEN && !stoppedByUser) {
      console.warn('Health probe failed repeatedly; dropping the socket to force a reconnect');
      try { ws.close(); } catch (_) { /* onclose handles the rest */ }
    }
  }
}

// A server from before the health reply carried `server_version` still reports its
// build in the connections list, which names it on the row with kind 'server'. Asked
// once per connection, never retried: if that fails too the version stays unknown and
// the button stays quiet.
async function lookUpServerVersion(ws) {
  try {
    // The same kilo_details the popup sends, read from the same setting: leaving it
    // out would make the server do the per-process Kilo scan this setting turns off.
    const { kiloLoadDetails } = await browser.storage.sync.get({ kiloLoadDetails: true });
    const data = await requestFromServer('server.get_connections',
      { kilo_details: !!kiloLoadDetails, server_host: CONFIG.hostname });
    if (websocket !== ws) return; // the socket was replaced; its successor asks for itself
    const rows = data && Array.isArray(data.connections) ? data.connections : [];
    const row = rows.find((c) => c && c.kind === 'server');
    if (row && typeof row.version === 'string') {
      serverVersion = row.version;
      updateActionIndicator();
    }
  } catch (e) {
    console.warn(`Could not read the server version: ${e && e.message}`);
  }
}

function startHealthProbe() {
  stopHealthProbe();
  probeServerHealth(); // verify immediately, don't wait a full interval
  healthProbeTimer = setInterval(probeServerHealth, HEALTH_PROBE_INTERVAL_MS);
}

function stopHealthProbe() {
  if (healthProbeTimer) { clearInterval(healthProbeTimer); healthProbeTimer = null; }
}

// --- Browser state (what this BROWSER holds, vs. what this EXTENSION is) -----
// Window/tab counts, pushed to the server for the options page's connection map:
// the map draws the extension and the browser as two boxes, and this is the
// browser box's content. PUSHED rather than asked for, because the server builds
// that payload synchronously (get_connections_info) and cannot await a round-trip
// to us. Sent on connect, on every health-probe tick (~15s) and (debounced)
// whenever a tab or window comes or goes, so no timer of its own is needed.
const BROWSER_STATE_DEBOUNCE_MS = 800;
let browserStateTimer = null;

// The foreground tab of each window is listed individually (the count alone said
// nothing: with one window it is forever "1 active"). Bounded like every other
// buffer here - a browser with dozens of windows must not push an unbounded list.
const ACTIVE_TAB_LIST_MAX = 12;
const ACTIVE_TAB_TITLE_MAX = 120;   // the tooltip truncates for display; keep some room

// The most recent thing we can honestly say happened in a tab: the last main-frame
// navigation we recorded, or the last time the user focused it, whichever is newer.
// null when neither is known (a tab restored into a fresh session has no history
// here). `lastAccessed` comes from tabLastAccessedMs, so a browser that does not
// keep one of its own gets the same answer here as `tabs list` gives.
function tabLastEventMs(t) {
  const nav = TAB_NAV.get(t.id) || {};
  const committed = typeof nav.lastCommitted === 'number' ? nav.lastCommitted : 0;
  const accessed = tabLastAccessedMs(t) || 0;
  const ms = Math.max(committed, accessed);
  return ms > 0 ? ms : null;
}

// HH:MM:SS on the BROWSER's own clock: these are the browser's events, so the
// browser is the honest source for when they happened (a remote browser's clock
// is its own, and saying so beats re-stamping them with ours).
function browserStateHms(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0')).join(':');
}

// Firefox for ANDROID implements no windows API whatever: every member of it reads
// android:false in browser-compat-data, and `browser.windows` is simply undefined there,
// so touching it throws. That matters far beyond windows, because one unguarded touch at
// TOP LEVEL (reseedLastFocusedWindow, below) aborted the whole background script on a
// phone. Every `const` after it was then permanently in the temporal dead zone and every
// listener after it went unregistered; function declarations hoist, so the extension kept
// answering and the damage surfaced hundreds of lines away as unrelated feature bugs (a
// screenshot failing on VISIBLE_CAPTURE_TIMEOUT_MS, the whole uiSurface block never
// running, no reconnect watchdog). Every use is guarded, each site for itself.
async function collectBrowserState() {
  // Without all-sites access a tabs.query would raise Safari's permission prompt (and hold
  // every page load while it is open), and this runs on every health tick. So the tab half
  // of the state is skipped until the user has granted access: windows.getAll without
  // populate still answers at once, and the server drops keys that are not integers.
  if (SITE.state() !== 'all') {
    const wins = browser.windows ? await browser.windows.getAll({ populate: false }) : null;
    return { windows: wins ? wins.length : null };
  }
  const [wins, tabs] = await Promise.all([
    // null, not [], when there is no windows API: the popup reads null as "this extension
    // never said" and 0 as "none".
    browser.windows ? browser.windows.getAll({ populate: false }) : Promise.resolve(null),
    queryTabs({})
  ]);
  let active = 0;
  let loaded = 0;
  const activeList = [];
  for (const t of tabs) {
    if (t.active) {
      active++;
      if (activeList.length < ACTIVE_TAB_LIST_MAX) {
        const at = tabLastEventMs(t);
        activeList.push({
          id: t.id,
          title: String(t.title || t.url || '').slice(0, ACTIVE_TAB_TITLE_MAX),
          last_hms: at === null ? null : browserStateHms(at),
        });
      }
    }
    // `discarded` is the unloaded-but-still-listed state; a tab that never loaded
    // reports it too, so "loaded" is the honest complement of "in memory".
    if (!t.discarded) loaded++;
  }
  return {
    windows: wins ? wins.length : null,
    tabs: tabs.length,
    active_tabs: active,
    loaded_tabs: loaded,
    active_tab_list: activeList
  };
}

async function sendBrowserState() {
  const ws = websocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    const data = await collectBrowserState();
    // The counting awaited: the socket may have been replaced meanwhile, and a
    // stale socket's send would throw.
    if (websocket !== ws || ws.readyState !== WebSocket.OPEN) return;
    wireSend({ type: 'browser_state', data });
  } catch (e) {
    console.error('Failed to send browser_state:', e);
  }
}

// Coalesce bursts (closing a window fires one onRemoved per tab plus the window's own).
function scheduleBrowserState() {
  if (browserStateTimer) clearTimeout(browserStateTimer);
  browserStateTimer = setTimeout(() => {
    browserStateTimer = null;
    sendBrowserState();
  }, BROWSER_STATE_DEBOUNCE_MS);
}

// Registered unconditionally at top level (the MV3 twin needs that; here it is
// merely harmless): every handler is a no-op while the socket is down.
// Each event on its own: tabs.onDetached/onAttached and the windows events were not all
// measured on Safari, and one missing event must not stop the registrations after it.
listen(browser.tabs.onCreated, scheduleBrowserState);
listen(browser.tabs.onRemoved, scheduleBrowserState);
listen(browser.tabs.onDetached, scheduleBrowserState);
listen(browser.tabs.onAttached, scheduleBrowserState);
if (browser.windows) {
  listen(browser.windows.onCreated, scheduleBrowserState);
  listen(browser.windows.onRemoved, scheduleBrowserState);
}

// --- Requests this extension sends TO the server, awaiting a response --------
let pendingServerRequests = {};
let serverRequestSeq = 0;

function requestFromServer(action, data = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!websocket || websocket.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to server'));
      return;
    }
    const id = `ext_${Date.now()}_${serverRequestSeq++}`;
    const timer = setTimeout(() => {
      delete pendingServerRequests[id];
      reject(new Error('Request to server timed out'));
    }, timeoutMs);
    pendingServerRequests[id] = { resolve, reject, timer };
    try {
      if (!wireSend({ id, type: 'request', action, data })) throw new Error('Not connected to server');
    } catch (e) {
      clearTimeout(timer);
      delete pendingServerRequests[id];
      reject(e);
    }
  });
}

async function handleMessage(message) {
  const { id, type, action, data } = message;

  // Responses to requests this extension sent to the server (e.g. server.get_connections)
  if ((type === 'response' || type === 'error') && id && pendingServerRequests[id]) {
    const pending = pendingServerRequests[id];
    clearTimeout(pending.timer);
    delete pendingServerRequests[id];
    if (type === 'error') {
      pending.reject(new Error((data && data.message) || 'Server returned an error'));
    } else {
      pending.resolve(data);
    }
    return;
  }

  if (type !== 'request') return;

  // Route actions to appropriate handlers (all are now async)
  switch (action.split('.')[0]) {
    case 'tabs':
      await handleTabsAction(id, action, data);
      break;
    case 'content':
      await handleContentAction(id, action, data);
      break;
    case 'navigation':
      await handleNavigationAction(id, action, data);
      break;
    case 'windows':
      await handleWindowsAction(id, action, data);
      break;
    case 'requests':
      await handleRequestsAction(id, action, data);
      break;
    case 'console':
      await handleConsoleAction(id, action, data);
      break;
    case 'viewports':
      await handleViewportsAction(id, action, data);
      break;
    case 'test':
      await handleTestAction(id, action, data);
      break;
    default:
      sendError(id, 'UNKNOWN_ACTION', `Unknown action: ${action}`);
  }
}

function sendResponse(id, action, data) {
  if (!isConnected) return;

  const message = {
    id,
    type: 'response',
    action,
    data,
    timestamp: new Date().toISOString()
  };

  wireSend(message);
}

function sendError(id, code, message, details = {}) {
  if (!isConnected) return;

  const errorMessage = {
    id,
    type: 'error',
    action: '',
    data: {
      code,
      message,
      details
    },
    timestamp: new Date().toISOString()
  };

  wireSend(errorMessage);
}

// --- Claude usage (account-wide session/weekly limits from claude.ai) --------
// The whole store (fetch, cache, rolling per-window history, persistence, and
// the refresh rate) lives in vendor/anthropic-data.js (AnthropicData.createUsageStore),
// mirroring how server/usage_panels/kilocode_data.py owns Kilo's data. Here we just instantiate it
// with this extension's storage, keep the refresh setting in sync (Options ▸
// Usage), and expose it to the popup via the getClaudeUsage message. (Numbers
// are ACCOUNT-WIDE; fetching rides the <all_urls> claude.ai cookies, no new perm.)
// Each provider's origins, for site-access.js's fetchGate: on Safari a fetch to an origin the
// user has not allowed raises a per-site prompt nobody answers, so none is made.
const USAGE_ORIGINS = {
  anthropic: ['https://claude.ai'], openai: ['https://chatgpt.com'], copilot: ['https://github.com'],
  mistral: ['https://admin.mistral.ai', 'https://auth.mistral.ai'], gemini: ['https://gemini.google.com'],
  kiloNames: ['https://models.dev']
};
const claudeUsageStore = AnthropicData.createUsageStore({ local: browser.storage.local });
// The same, for OpenAI (vendor/openai-data.js). Its `local` holds only the weekly samples
// behind the Usage tab's weekly chart; there is no 5-hour chart, so no session history. Two calls per
// refresh, not one - the usage endpoint wants a bearer that only the session endpoint
// can mint - and both of them happen in here, so the popup still asks once.
const openaiUsageStore = OpenAIData.createUsageStore({ local: browser.storage.local });
// The same, for GitHub Copilot (vendor/copilot-data.js): the github.com login and the
// entitlement, two calls on this browser's cookies. The login is what lets the popup
// notice when this browser and VS Code are signed in to different GitHub accounts.
const copilotUsageStore = CopilotData.createUsageStore({ local: browser.storage.local });
// The same, for Mistral AI (vendor/mistral-data.js): the two included allowances and the
// plan name from admin.mistral.ai, and the account id from auth.mistral.ai, three calls on
// this browser's cookies.
const mistralUsageStore = MistralData.createUsageStore({ local: browser.storage.local });
// The same, for Google Gemini (vendor/gemini-data.js): one page, gemini.google.com/u/N/usage,
// on this browser's cookies. Which of the signed-in Google accounts is read is found by the
// store, not set in Options. Options also picks the source (`geminiSource`, read by the store
// itself): the Gemini app, Antigravity, or both. Antigravity is read by the BrowserPlug server
// on the computer it runs on, never by the extension, so the store asks it through this socket.
// The site gate wraps ONLY the app fetch (gateApp): with Antigravity selected nothing is sent to
// gemini.google.com, so a site the user has not allowed must not block that leg.
const geminiUsageStore = GeminiData.createUsageStore({
  local: browser.storage.local,
  readAntigravity: (body) => requestFromServer('server.get_antigravity_usage', body, 6000),
  gateApp: (run) => SITE.fetchGate(USAGE_ORIGINS.gemini, run, 'Gemini usage'),
});
// Kilo provider/model NAME resolver (models.dev), with a persistent storage.local
// cache; see vendor/kilocode-modelnames-data.js. The popup asks via resolveKiloNames.
const kiloNameResolver = KiloModelNames.createResolver({ local: browser.storage.local });
// ---- provider usage settings + the always-on sampler ----------------------
// One settings read feeds two things. The stores get their cache TTL, which is what a
// popup-driven read honours. The sampler (vendor/usage-sampler.js) gets a clock for each
// provider whose "Query every N min" box is ticked, so the Usage tab's reading and the
// history behind it keep moving with no popup open. Built at top level: an MV3 worker
// keeps only the listeners added on its first synchronous evaluation.
// The display-mode defaults MUST match PROVIDER_MODE_DEFAULTS in popup/popup.js, or a
// clock could run for a provider the popup shows nowhere, or the reverse.
const usageSampler = UsageSampler.createSampler({
  alarms: browser.alarms,
  providers: [
    { key: 'anthropic', sample: () => SITE.fetchGate(USAGE_ORIGINS.anthropic, () => claudeUsageStore.get(true), 'Claude usage') },
    { key: 'openai', sample: () => SITE.fetchGate(USAGE_ORIGINS.openai, () => openaiUsageStore.get(true), 'OpenAI usage') },
    { key: 'copilot', sample: () => SITE.fetchGate(USAGE_ORIGINS.copilot, () => copilotUsageStore.get(true), 'Copilot usage') },
    { key: 'mistral', sample: () => SITE.fetchGate(USAGE_ORIGINS.mistral, () => mistralUsageStore.get(true), 'Mistral usage') },
    { key: 'gemini', sample: () => geminiUsageStore.get(true, { background: true }) },
  ],
  storage: browser.storage.local,   // the sampler's back-off for a signed-out provider
  onError: (e) => console.warn('Usage sample failed:', (e && e.message) || e),
});
const USAGE_SETTINGS_DEFAULTS = {
  anthropicUsageRefreshMinutes: 5, openaiUsageRefreshMinutes: 5, copilotUsageRefreshMinutes: 5,
  mistralUsageRefreshMinutes: 5, geminiUsageRefreshMinutes: 30,
  anthropicDisplayMode: 'client', openaiDisplayMode: 'disabled', copilotDisplayMode: 'client',
  mistralDisplayMode: 'disabled', geminiDisplayMode: 'disabled',
  anthropicBackgroundRefresh: false, openaiBackgroundRefresh: false, copilotBackgroundRefresh: false,
  mistralBackgroundRefresh: false, geminiBackgroundRefresh: false,
};
async function applyUsageSettings() {
  let s = USAGE_SETTINGS_DEFAULTS;
  try { s = await browser.storage.sync.get(USAGE_SETTINGS_DEFAULTS); } catch (e) { /* keep defaults */ }
  // A stored mode this build does not know means the card's default here, as in the popup.
  s = UsageSampler.withKnownModes(s, USAGE_SETTINGS_DEFAULTS);
  claudeUsageStore.setRefreshMinutes(s.anthropicUsageRefreshMinutes);
  openaiUsageStore.setRefreshMinutes(s.openaiUsageRefreshMinutes);
  copilotUsageStore.setRefreshMinutes(s.copilotUsageRefreshMinutes);
  mistralUsageStore.setRefreshMinutes(s.mistralUsageRefreshMinutes);
  geminiUsageStore.setRefreshMinutes(s.geminiUsageRefreshMinutes);
  await usageSampler.apply({
    anthropic: { mode: s.anthropicDisplayMode, backgroundRefresh: s.anthropicBackgroundRefresh,
                 refreshMinutes: s.anthropicUsageRefreshMinutes },
    openai: { mode: s.openaiDisplayMode, backgroundRefresh: s.openaiBackgroundRefresh,
              refreshMinutes: s.openaiUsageRefreshMinutes },
    copilot: { mode: s.copilotDisplayMode, backgroundRefresh: s.copilotBackgroundRefresh,
               refreshMinutes: s.copilotUsageRefreshMinutes },
    mistral: { mode: s.mistralDisplayMode, backgroundRefresh: s.mistralBackgroundRefresh,
               refreshMinutes: s.mistralUsageRefreshMinutes },
    gemini: { mode: s.geminiDisplayMode, backgroundRefresh: s.geminiBackgroundRefresh,
              refreshMinutes: s.geminiUsageRefreshMinutes },
  });
}
applyUsageSettings();
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.anthropicUsageRefreshMinutes || changes.openaiUsageRefreshMinutes
      || changes.copilotUsageRefreshMinutes || changes.mistralUsageRefreshMinutes
      || changes.anthropicDisplayMode || changes.openaiDisplayMode || changes.copilotDisplayMode
      || changes.mistralDisplayMode
      || changes.geminiUsageRefreshMinutes || changes.geminiDisplayMode
      || changes.anthropicBackgroundRefresh || changes.openaiBackgroundRefresh
      || changes.copilotBackgroundRefresh || changes.mistralBackgroundRefresh
      || changes.geminiBackgroundRefresh) applyUsageSettings();
});
// ---- end provider usage settings -------------------------------------------

// Handle popup requests for connection status
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {

  if (request.action === 'adoptServerToken') {
    adoptServerToken().then(sendResponse);
    return true;
  }

  if (request.action === 'getConnectionStatus') {
    sendResponse({
      connected: isConnected,
      serverHealthy: serverHealthy,
      serverVersion: serverVersion,
      serverOutdated: connectionPhase === 'connected' && serverHealthy === true && serverIsOutdated(),
      lastHealthOkAt: lastHealthOkAt,
      serverMcpPort: lastServerMcpPort,
      phase: connectionPhase,
      retryAttempts: retryAttempts,
      maxRetries: CONFIG.maxRetries,
      retryInterval: CONFIG.retryInterval,
      nextRetryAt: nextRetryAt,
      stopped: stoppedByUser,
      // Whether the user has allowed this extension on every website; the popup shows a
      // card with the instruction while it is not 'all' (null = not read yet).
      siteAccess: SITE.state() === 'unknown' ? null : SITE.state(),
      // Why the server turned us away, when it did (4401). Never the token itself:
      // CONFIG and this payload both go to the popup and the console.
      authError: lastAuthError,
      ...tokenTrustStatus(),
      // Whether this socket carries only sealed records; null while unknown (no socket,
      // or the handshake still running) so the popup never flashes a warning. The popup
      // says so when a live connection is not encrypted (an AUTH_OFF server).
      encrypted: !wire ? null : (wire.encrypted ? true : (wire.open ? false : null)),
      // The last few connection events, same shape as the hello's journal. Nothing
      // renders it yet; it is here so the popup can, without a new message type.
      journal: journalRecent(10),
      config: CONFIG
    });
    return true;
  }

  // Handle options page configuration updates
  if (request.type === 'configUpdated') {
    updateConfig(request.config);
    sendResponse({ success: true });
    return true;
  }

  // Handle advanced configuration updates
  if (request.type === 'advancedConfigUpdated') {
    updateConfig(request.config);
    sendResponse({ success: true });
    return true;
  }

  // Handle "Reset to Defaults" from the options page. options.js has already
  // cleared storage.sync, so mirror the fresh-install connection defaults into
  // the running config WITHOUT re-persisting (keep storage empty) and reconnect.
  // uiSurface reverts on its own via the storage.onChanged listener firing for
  // the cleared key.
  if (request.type === 'resetToDefaults') {
    updateConfig({
      hostname: 'localhost',
      port: 8772,
      retryInterval: 5000,
      maxRetries: -1,
      pingTimeout: 5000
    }, false);
    // Fresh slate: drop the persisted local caches too (Claude usage history +
    // the Kilo model-name cache), both in memory and in storage.local.
    try { claudeUsageStore.clearHistory(); } catch (e) {}
    try { openaiUsageStore.clearHistory(); } catch (e) {}
    try { copilotUsageStore.clearHistory(); } catch (e) {}
    try { mistralUsageStore.clearHistory(); } catch (e) {}
    try { geminiUsageStore.clearHistory(); } catch (e) {}
    try { kiloNameResolver.clear(); } catch (e) {}
    sendResponse({ success: true });
    return true;
  }


  // Handle connection status request from options page
  if (request.type === 'getConnectionStatus') {
    sendResponse({
      connected: isConnected,
      serverHealthy: serverHealthy,
      serverMcpPort: lastServerMcpPort,
      phase: connectionPhase,
      authError: lastAuthError,
      ...tokenTrustStatus()
    });
    return true;
  }


  if (request.action === 'updateConfig') {
    updateConfig(request.config);
    sendResponse({ success: true, config: CONFIG });
    return true;
  }

  if (request.action === 'forceReconnect') {
    stoppedByUser = false;
    journalNote('reconnect', { reason: 'user' });
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (websocket) {
      websocket.close();
    }
    retryAttempts = 0;
    connectToMCPServer();
    // A refused bake dials nothing; the popup is told so instead of a success that did nothing.
    sendResponse(configLoaded ? { success: true }
      : { success: false, error: configRefused || 'the configuration did not load' });
    return true;
  }

  if (request.action === 'stopReconnect') {
    stoppedByUser = true;
    journalNote('stopped');
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (websocket && websocket.readyState !== WebSocket.CLOSED) {
      try { websocket.close(); } catch (e) { /* ignore */ }
    }
    isConnected = false;
    nextRetryAt = null;
    setConnectionPhase('stopped');
    sendResponse({ success: true });
    return true;
  }

  if (request.action === 'getServerConnections') {
    // Pass the "Load Kilo session details" setting so the server can SKIP the
    // per-Kilo-process log reading when it's off (saves work on the 2s polling).
    browser.storage.sync.get({ kiloLoadDetails: true })
      // server_host: the address WE dialled. The server cannot know it (it sees our
      // peer address, not its own destination), and without it the server row tells a
      // phone the server lives on localhost, which is the one place it cannot reach.
      .then(({ kiloLoadDetails }) => requestFromServer('server.get_connections',
        { kilo_details: !!kiloLoadDetails, server_host: CONFIG.hostname }))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true; // async response
  }

  // Default-browser setting (Options ▸ General). It lives in the SERVER's config file,
  // so both halves are relayed over the WebSocket; that channel is already
  // authenticated and works from a browser on another machine, which the settings
  // endpoints on the MCP HTTP port do not.
  if (request.action === 'getDefaultBrowser') {
    requestFromServer('server.get_default_browser', {}, 8000)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: (err && err.message) || String(err) }));
    return true; // async response
  }

  if (request.action === 'setDefaultBrowser') {
    requestFromServer('server.set_default_browser', request.settings || {}, 8000)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: (err && err.message) || String(err) }));
    return true; // async response
  }

  if (request.action === 'restartServer') {
    // Restart over the WebSocket (works even when the MCP HTTP control port is
    // unreachable; the exact failure the health check surfaces. The server acks,
    // then cycles itself; the socket drops and the reconnect loop picks up the
    // replacement. Rejects (→ HTTP fallback in options.js) if we're not connected.
    requestFromServer('server.restart', {}, 8000)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: (err && err.message) || String(err) }));
    return true; // async response
  }

  if (request.action === 'getClaudeUsage') {
    SITE.fetchGate(USAGE_ORIGINS.anthropic, () => claudeUsageStore.get(request.force))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    usageSampler.wake('anthropic');   // somebody is looking: a signed-out back-off ends
    return true; // async response
  }

  if (request.action === 'getOpenAIUsage') {
    SITE.fetchGate(USAGE_ORIGINS.openai, () => openaiUsageStore.get(request.force))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    usageSampler.wake('openai');   // somebody is looking: a signed-out back-off ends
    return true; // async response
  }

  if (request.action === 'getCopilotUsage') {
    SITE.fetchGate(USAGE_ORIGINS.copilot, () => copilotUsageStore.get(request.force))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    usageSampler.wake('copilot');   // somebody is looking: a signed-out back-off ends
    return true; // async response
  }

  if (request.action === 'getMistralUsage') {
    SITE.fetchGate(USAGE_ORIGINS.mistral, () => mistralUsageStore.get(request.force))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    usageSampler.wake('mistral');   // somebody is looking: a signed-out back-off ends
    return true; // async response
  }

  if (request.action === 'getGeminiUsage') {
    geminiUsageStore.get(request.force)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    usageSampler.wake('gemini');   // somebody is looking: a signed-out back-off ends
    return true; // async response
  }

  if (request.action === 'resolveKiloNames') {
    SITE.fetchGate(USAGE_ORIGINS.kiloNames, () => kiloNameResolver.resolve(request.pairs || []))
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true; // async response
  }

  // Console entries relayed by the content script's capture layer
  if (request.type === 'console_entries' && sender && sender.tab && sender.tab.id != null) {
    takeConsoleEntries(sender.tab.id, request.entries);
    return false;
  }
  // END console-entries sink (observability.test.mjs slices to this anchor)

  // content.js pulls the armed body-capture state at document_start so a page loaded
  // mid-session arms its MAIN-world wrapper. Answer with the current state.
  if (request.type === 'get_monitor_state') {
    const armed = bodyCaptureArmed();
    if (armed && sender && sender.tab && sender.tab.id != null) bodyArmedTabs.add(sender.tab.id);
    sendResponse({ armed, urlPatterns: bodyCaptureUrlPatterns() });
    return true;
  }

  // A captured fetch/XHR response body relayed up from the MAIN-world wrapper by content.js.
  if (request.type === 'net_body' && sender && sender.tab && sender.tab.id != null) {
    try { storeNetBody(sender.tab.id, request.entry); } catch (e) { /* best-effort */ }
    return false;
  }
});


// --- Per-tab observability: rolling request log, console buffer, nav state ---
// Always-on, bounded. Powers: requests.recent (retroactive inspection without
// pre-arming a monitor), the network/console outcome digests attached to
// content.act and navigation.navigate results, and waitForSettle's
// network-quiet detection.
const TAB_REQUESTS = new Map(); // tabId -> [{id,url,method,type,start,end,status,error,fromCache}]
const TAB_NET = new Map();      // tabId -> {inflight, lastActivity}
const TAB_NAV = new Map();      // tabId -> {lastCommitted,lastAccessObserved}
const TAB_CONSOLE = new Map();  // tabId -> [{level,text,ts,url}]
const TAB_PROXY = new Map();    // tabId -> {type,host,port,proxyDNS,endpoint} (opt-in SOCKS routing)
const REQ_LOG_MAX = 300;
const CONSOLE_MAX = 600;
const STATIC_TYPES = new Set(['stylesheet', 'script', 'image', 'imageset', 'font', 'media', 'object', 'speculative']);
// Request types that cannot put content into the page: a sendBeacon, a hyperlink ping, a
// CSP violation report, a speculative connection. They stay in the request log but not on
// the network-quiet clock, so an analytics beacon cannot hold a navigation open. (Firefox's
// webRequest.ResourceType names; Chromium has no beacon or speculative type.)
const QUIET_IGNORED_TYPES = new Set(['beacon', 'ping', 'csp_report', 'speculative']);

// Map network error codes to a short plain-English cause, so a failed navigation reads as
// a cause, not just an opaque code. The humanised OUTPUT FORMAT ("phrase [CODE]") is the
// same as the other trees'. The vocabulary here is net::ERR_*, but Safari reports almost
// none of it: every failure webRequest sees (DNS failure, a connection the server reset)
// arrives as net::ERR_ABORTED, a refused connection fires no webRequest event at all, and
// webNavigation.onErrorOccurred carries no error text. onErrorOccurred below therefore
// records net::ERR_ABORTED for it, the one code Safari uses, and the text says what that
// code covers on this browser. Anything unmapped falls through unchanged.
const NET_ERROR_HUMAN = {
  'net::ERR_ABORTED': 'request aborted or failed - Safari reports every network failure (DNS lookup, refused or reset connection) as an abort, so a newer navigation that replaced it, a stopped or closed tab, and a host that could not be reached look the same',
  'net::ERR_FAILED': 'the request failed',
  'net::ERR_CONNECTION_REFUSED': 'connection refused - nothing is listening on that address/port',
  'net::ERR_NAME_NOT_RESOLVED': 'unknown host - DNS could not resolve the domain',
  'net::ERR_CONNECTION_RESET': 'connection reset by the server',
  'net::ERR_TIMED_OUT': 'network timeout - the connection was accepted but no response arrived (or the host is unreachable)',
  'net::ERR_TOO_MANY_REDIRECTS': 'redirect loop',
  'net::ERR_INTERNET_DISCONNECTED': 'browser is offline',
};
function humanizeNetError(code) {
  if (!code) return null;
  const name = String(code);
  const h = Object.hasOwn(NET_ERROR_HUMAN, name) ? NET_ERROR_HUMAN[name] : null; // not "toString"
  return h ? (h + ' [' + name + ']') : name;
}

// Safari types a SUBFRAME's request "main_frame" (measured; its parentFrameId is not usable
// either). Everything downstream reads `type === 'main_frame'` as "the document of the tab":
// the landing status, the redirect chain, the failure of the open. A 404 or an aborted ad
// iframe would then make a navigation that worked report an error, and its redirects and
// dialed address would be taken for the page's. A request of a frame other than the top one
// is therefore recorded as "sub_frame", the type the other engines give it.
function requestType(d) {
  return (d.type === 'main_frame' && typeof d.frameId === 'number' && d.frameId > 0) ? 'sub_frame' : d.type;
}

browser.webRequest.onBeforeRequest.addListener(d => {
  if (d.tabId < 0) return;
  // Safari fires onBeforeRequest again for every redirect hop under the SAME requestId
  // (measured). onBeforeRedirect below already moved the open entry to the hop's URL, so a
  // second entry would stay pending forever and hold network quiet for its 2.5 s youth.
  const open = (TAB_REQUESTS.get(d.tabId) || []).find(r => r.id === d.requestId && !r.end && !r.error);
  if (open) return;
  if (!QUIET_IGNORED_TYPES.has(requestType(d))) {
    const net = TAB_NET.get(d.tabId) || { inflight: 0, lastActivity: 0 };
    net.inflight++;
    net.lastActivity = Date.now();
    TAB_NET.set(d.tabId, net);
  }
  let log = TAB_REQUESTS.get(d.tabId);
  if (!log) { log = []; TAB_REQUESTS.set(d.tabId, log); }
  log.push({ id: d.requestId, url: d.url, method: d.method, type: requestType(d), frameId: d.frameId, start: d.timeStamp });
  if (log.length > REQ_LOG_MAX) log.splice(0, log.length - REQ_LOG_MAX);
}, { urls: ['<all_urls>'] });

function finishTrackedRequest(d, status, error) {
  if (d.tabId < 0) return;
  const net = QUIET_IGNORED_TYPES.has(requestType(d)) ? null : TAB_NET.get(d.tabId);
  if (net) { net.inflight = Math.max(0, net.inflight - 1); net.lastActivity = Date.now(); }
  const log = TAB_REQUESTS.get(d.tabId);
  if (log) {
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].id === d.requestId) {
        log[i].status = status;
        log[i].end = d.timeStamp;
        if (error) log[i].error = error;
        if (d.ip) log[i].ip = d.ip; // resolved/dialed server address (when the connection got that far)
        if (d.fromCache) log[i].fromCache = true;
        break;
      }
    }
  }
  // A request that ends moves the network-quiet deadline a settle may be sleeping on.
  wakeSettle(d.tabId);
}
browser.webRequest.onCompleted.addListener(d => finishTrackedRequest(d, d.statusCode), { urls: ['<all_urls>'] });
browser.webRequest.onErrorOccurred.addListener(d => finishTrackedRequest(d, null, d.error), { urls: ['<all_urls>'] });

// Mark that a main-frame response arrived (failedMainFrameError reads it). Safari reports
// no `ip`, so the dialed-address stamp the other trees make here is only kept for a build
// that adds one; the server marks an ip-less entry explicitly.
browser.webRequest.onResponseStarted.addListener(d => {
  if (d.tabId < 0) return;
  // Only the document's response decides an open; any other response matters for its ip.
  const mainFrame = requestType(d) === 'main_frame';
  if (!mainFrame && !d.ip) return;
  const log = TAB_REQUESTS.get(d.tabId);
  if (!log) return;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].id === d.requestId) {
      // A response arrived, so a document commit that follows is that response, not an
      // error page (failedMainFrameError).
      if (mainFrame) log[i].responded = true;
      if (d.ip) log[i].ip = d.ip;
      break;
    }
  }
}, { urls: ['<all_urls>'] });

// Record redirect hops on the originating request. Safari keeps ONE requestId across a
// redirect chain (measured: 302, 302, 200 all carry the same id), so onCompleted still
// fires on it. The hop is recorded and the url followed, but the entry is NOT marked
// finished (that would end it before its response): the chromium tree's model.
browser.webRequest.onBeforeRedirect.addListener(d => {
  if (d.tabId < 0) return;
  const log = TAB_REQUESTS.get(d.tabId);
  if (!log) return;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].id === d.requestId) {
      (log[i].redirects = log[i].redirects || []).push({ from: log[i].url, to: d.redirectUrl, status: d.statusCode });
      if (d.ip) log[i].ip = d.ip;   // Safari reports no ip; kept for a build that does
      log[i].url = d.redirectUrl; // follow, so a later failure is attributed to the final hop
      break;
    }
  }
}, { urls: ['<all_urls>'] });

// A navigation that has started and not yet committed or failed. Safari fires onBeforeNavigate
// for a load (measured: +43 ms before onErrorOccurred on a refused connection) and none for a
// same-document move, so "a navigation is outstanding" is what tells a load that is still
// resolving from a pushState. waitForSettle's same-document rule reads it.
listen(browser.webNavigation.onBeforeNavigate, (d) => {
  if (d.frameId !== 0) return;
  const nav = TAB_NAV.get(d.tabId) || {};
  nav.navPendingAt = Date.now();
  TAB_NAV.set(d.tabId, nav);
});

function markNavCommitted(d) {
  if (d.frameId !== 0) return;
  const nav = TAB_NAV.get(d.tabId) || {};
  nav.navPendingAt = null;
  nav.lastCommitted = d.timeStamp || Date.now();
  nav.lastCommittedUrl = d.url;
  nav.lastNavError = null;     // a successful commit clears the prior failure
  nav.lastNavErrorAt = null;
  TAB_NAV.set(d.tabId, nav);
  noteNavEvent(d, 'commit');
  wakeSettle(d.tabId);
}
// onCommitted alone is a cross-document commit: a new document replaced the old one.
// pushState and hash changes (the two listeners below) keep the document, so they stay out
// of lastDocCommitted. The act step deadline reads it to tell "the page was replaced under
// the step" from "the page changed its URL".
browser.webNavigation.onCommitted.addListener(function (d) {
  markNavCommitted(d);
  const nav = TAB_NAV.get(d.tabId);
  if (d.frameId === 0 && nav) nav.lastDocCommitted = d.timeStamp || Date.now();
});
// Safari has neither of these events (and pushState/hash changes fire no navigation event
// at all, measured): an unguarded addListener on the missing one would abort this page. A
// same-document URL change is picked up where it matters, by re-reading tabs.get (the
// landing logic in handleNavigationAction does).
listen(browser.webNavigation.onHistoryStateUpdated, markNavCommitted);
listen(browser.webNavigation.onReferenceFragmentUpdated, markNavCommitted);

// A navigation that fails to COMMIT (DNS/connection/abort) fires this, not
// onCommitted; record WHY so perception tools on the blank tab, and the navigate result,
// can report the cause instead of going blind. Safari's event has no `error` field (only
// tabId, frameId, parentFrameId, documentId), so the one code Safari's webRequest uses for
// every failure stands in for it; without it a failed load would record no error at all.
const SAFARI_NAV_ERROR = 'net::ERR_ABORTED';
browser.webNavigation.onErrorOccurred.addListener(d => {
  if (d.frameId !== 0) return;
  if (!d.error) d = Object.assign({}, d, { error: SAFARI_NAV_ERROR });
  const nav = TAB_NAV.get(d.tabId) || {};
  nav.lastNavError = d.error;
  nav.lastNavErrorUrl = d.url;
  nav.lastNavErrorAt = d.timeStamp || Date.now();
  nav.navPendingAt = null;
  TAB_NAV.set(d.tabId, nav);
  noteNavEvent(d, 'error');
  wakeSettle(d.tabId);
});

// A main-frame document that finished loading. abortOfCompletedLoad reads these (the echo
// it sets aside is a gecko one; the record costs Safari nothing).
browser.webNavigation.onCompleted.addListener(d => {
  if (d.frameId !== 0) return;
  noteNavEvent(d, 'done');
  wakeSettle(d.tabId);
});

// The tab's recent main-frame webNavigation events, oldest first, in arrival order:
// {ev: commit|error|done, url, at, error}. Arrival order is the fact the abort rules
// depend on, since gecko delivers a process switch's events on two channels.
const NAV_EVENTS_MAX = 12;
function noteNavEvent(d, ev) {
  const nav = TAB_NAV.get(d.tabId) || {};
  const log = nav.events || (nav.events = []);
  const e = { ev, url: d.url, at: d.timeStamp || Date.now() };
  if (d.error) e.error = d.error;
  log.push(e);
  if (log.length > NAV_EVENTS_MAX) log.splice(0, log.length - NAV_EVENTS_MAX);
  TAB_NAV.set(d.tabId, nav);
}

// --- lastAccessed, observed, for a browser that does not keep it ------------------
// `tabs.Tab.lastAccessed` is undefined for EVERY tab on Firefox for Android, and
// always has been. ext-android.js implements it as `nativeTab.lastTouchedAt`, a
// Fennec property that did not survive the Fenix rewrite, so the getter reads a
// field nothing defines any more (Bugzilla 2032927, filed 2026-04-17, still NEW).
// MDN says otherwise: its compat data carries `firefox_android: "mirror"` for this
// property, which means "assume whatever desktop does", not "somebody measured it".
//
// Nothing can recover when a tab was last touched before we were watching, so we
// record it from here on. The moments below are the ones desktop Firefox stamps
// lastAccessed on itself (tab creation, and a selection change; session restore is
// the third and no extension API can see it), plus the main-frame navigation
// TAB_NAV already tracks. A tab that has done none of them since this background
// page started stays unknown, which is the honest answer: nothing anywhere wrote
// down when it was last used.
function noteTabAccess(tabId, ms) {
  if (typeof tabId !== 'number') return;
  const nav = TAB_NAV.get(tabId) || {};
  nav.lastAccessObserved = ms || Date.now();
  TAB_NAV.set(tabId, nav);
}
browser.tabs.onActivated.addListener(info => noteTabAccess(info && info.tabId));
browser.tabs.onCreated.addListener(tab => noteTabAccess(tab && tab.id));

// The browser's own number when it keeps one, ours when it does not. Deliberately
// NOT the max of the two: where `lastAccessed` is real it means "last SELECTED",
// so folding a background tab's navigation into it would reorder `tabs list` on a
// browser whose value was already right.
function tabLastAccessedMs(t) {
  if (typeof t.lastAccessed === 'number' && t.lastAccessed > 0) return t.lastAccessed;
  const nav = TAB_NAV.get(t.id) || {};
  const observed = Math.max(nav.lastAccessObserved || 0, nav.lastCommitted || 0);
  return observed > 0 ? observed : undefined;
}

browser.tabs.onRemoved.addListener(tabId => {
  TAB_REQUESTS.delete(tabId);
  TAB_NET.delete(tabId);
  TAB_NAV.delete(tabId);
  TAB_CONSOLE.delete(tabId);
  forgetSnapshotDocs(tabId);   // else the map grows for the life of the background page
  deleteTabProxy(tabId);   // persist the drop, so a closed tab's routing can't be restored
  wakeSettle(tabId);       // a settle sleeping on this tab finds it closed at once
});

// A status or URL change is what a sleeping waitForSettle is waiting for.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo && (changeInfo.status || changeInfo.url)) wakeSettle(tabId);
});

// --- Most-recently-focused Firefox window tracking -----------------------------
// The tabs "list" tool flags the focused window; but when Firefox isn't the
// frontmost OS app (e.g. you're in a terminal) NO window reports focused:true, so
// we track the last Firefox window that HAD focus. Seed from getLastFocused(),
// then follow windows.onFocusChanged, IGNORING WINDOW_ID_NONE (-1): on Windows
// and some Linux WMs a window->window switch emits an intermediate -1, so clearing
// on it would be wrong. Re-seed if the tracked window is closed. (Win/mac/Linux.)
let LAST_FOCUSED_WINDOW_ID = null;

function reseedLastFocusedWindow() {
  if (!browser.windows) return;      // a phone has no windows to track
  browser.windows.getLastFocused().then(w => {
    if (w && typeof w.id === 'number') LAST_FOCUSED_WINDOW_ID = w.id;
  }).catch(() => {});
}
reseedLastFocusedWindow();

// windows.onFocusChanged and onRemoved were not measured on Safari: each is registered on
// its own, so one that is missing costs only its own tracking.
if (browser.windows) {
  listen(browser.windows.onFocusChanged, windowId => {
    if (windowId !== browser.windows.WINDOW_ID_NONE) LAST_FOCUSED_WINDOW_ID = windowId;
  });

  listen(browser.windows.onRemoved, windowId => {
    if (windowId === LAST_FOCUSED_WINDOW_ID) {
      LAST_FOCUSED_WINDOW_ID = null;
      reseedLastFocusedWindow();
    }
  });
}

// --- Proxy: Safari has none -------------------------------------------------------
// Safari has no proxy API of any kind: not per tab (Firefox's proxy.onRequest) and not
// browser-wide (Chrome's proxy.settings); `browser.proxy` is undefined. A request that asks
// for a proxy is refused with PROXY_UNSUPPORTED before anything is opened or navigated, so a
// tab never loads on a direct path that was supposed to be routed (fail closed), and the
// hello says `proxy_supported: false` so the server hides the argument and answers for us.
// The helpers below keep the call sites of the shared handlers (tabs.create, navigate,
// tabs.routing, viewport tabs) unchanged: nothing is ever routed, so the map stays empty.
const PROXY_UNSUPPORTED_CODE = 'PROXY_UNSUPPORTED';
const PROXY_PERM_ERROR =
  PROXY_UNSUPPORTED_CODE + ': Safari has no proxy API, so BrowserPlug cannot route a tab ' +
  'through a proxy. Repeat the call without `proxy`.';

// Validates the endpoint syntax so a typo is named as one; the answer for a valid one is
// still the refusal above.
function parseProxyEndpoint(raw) {
  if (raw == null || raw === '' || raw === 'direct') return { ok: true, direct: true };
  const m = /^(socks5h?|socks4a?|socks):\/\/([^\s/:]+):(\d{1,5})\/?$/i.exec(String(raw).trim());
  if (!m) return { ok: false, error: `Invalid proxy endpoint "${raw}". Expected e.g. "socks5://127.0.0.1:9050" (schemes: socks5, socks5h, socks4, socks).` };
  const scheme = m[1].toLowerCase();
  const host = m[2];
  const port = parseInt(m[3], 10);
  if (!(port >= 1 && port <= 65535)) return { ok: false, error: `Invalid proxy port in "${raw}".` };
  // Firefox proxy API: type 'socks' = SOCKS5, 'socks4' = SOCKS4. proxyDNS keeps DNS
  // resolution AT the proxy (required so .onion resolves remotely with no local leak).
  const type = (scheme === 'socks4' || scheme === 'socks4a') ? 'socks4' : 'socks';
  return { ok: true, direct: false,
    info: { type, host, port, proxyDNS: true, endpoint: `${scheme}://${host}:${port}` } };
}

function setTabProxy() { /* nothing is routed on Safari */ }
function deleteTabProxy() { /* nothing is routed on Safari */ }
function ensureProxyListener() { /* no proxy API to listen on */ }
async function hasProxyPermission() { return false; }

// A non-direct proxy is refused outright; a direct one clears nothing because nothing is set.
function applyTabProxy(tabId, raw) {
  if (raw === undefined) return null;
  const p = parseProxyEndpoint(raw);
  if (!p.ok) return p.error;
  if (p.direct) return null;
  return PROXY_PERM_ERROR;
}

// Reported in the hello (extension_hello -> /health). `proxy_supported: false` is what lets
// the server drop the `proxy` argument for this browser and word the refusal itself.
async function getProxyPermissionState() {
  return { has_proxy_permission: false, proxy_supported: false };
}

// Safari-private and Safari-internal pages, where no content script runs.
function isPrivilegedUrl(url) {
  return !url || /^(about|safari-web-extension|safari-extension|safari-resource|safari|favorites|topsites|view-source|webkit-masked-url|data|javascript):/.test(url);
}

// Resolve the target tab for a request: default to the active tab when no
// tabId was given; turn a stale tabId into a STALE_TAB error; optionally refuse
// privileged pages with a named status.
async function resolveTabId(data, opts = {}) {
  let tabId = data.tabId;
  if (tabId == null) {
    const [active] = await queryTabs({ active: true, lastFocusedWindow: true });
    if (!active) throw new Error('No tab_id given and no active tab found');
    tabId = active.id;
    data.tabId = tabId; // downstream handlers read data.tabId
  } else {
    try {
      await getTab(tabId);
    } catch (e) {
      // A refusal of site access is not a stale tab: say what it is.
      if (e && e.code) throw e;
      // The bare fact and its code. The server words the next step (open the agent's own
      // tab: response_hints.stale_tab_text) and knows when the id belongs to another
      // connected browser. The user's active tab is not named: pointing an agent at it
      // sends the agent to work on the tab the user is looking at.
      const err = new Error(`Tab ${tabId} no longer exists.`);
      err.code = 'STALE_TAB';
      throw err;
    }
  }
  if (opts.requireContent) {
    const tab = await getTab(tabId);
    if (isPrivilegedUrl(tab.url)) {
      const shortUrl = (tab.url || 'unknown').split(/[?#]/)[0];
      const nav = TAB_NAV.get(tabId) || {};
      const isBlank = !tab.url || tab.url === 'about:blank';
      // Safari reports "" while a navigation has not committed (measured: tabs.executeScript
      // then rejects at once with "does not have access to this tab", the denial's text). The
      // tab is loading a page, not showing a privileged one.
      if (!tab.url && tab.status === 'loading') {
        const err = new Error(`Tab ${tabId} has not shown a page yet: its navigation` +
          (nav.lastAttemptedUrl ? ` to ${nav.lastAttemptedUrl}` : '') + ' is still loading and ' +
          'nothing has committed, so Safari runs no script in it. Wait for it (navigate with ' +
          'wait="load") and repeat the call.');
        err.code = 'CONTENT_UNREACHABLE';
        throw err;
      }
      // A committed page Safari shows with no address is a website this extension may not
      // touch (measured: never granted and its prompt dismissed, or set to Deny under
      // Websites); executeScript then refuses at once. Privileged pages keep their address
      // (favorites://, about:blank), so this is a site-access refusal, with the instruction.
      if (!tab.url && typeof SITE.deniedError === 'function') {
        throw SITE.deniedError(`Tab ${tabId} shows no address to this extension`);
      }
      let msg = `Tab ${tabId} is a privileged page (${shortUrl}); content scripts cannot run there, so page_read/page_snapshot/page_act/page_eval are unavailable for it.`;
      // about:blank is often a navigation that did not commit; surface what we know.
      if (isBlank && nav.lastAttemptedUrl) msg += ` The last attempted navigation was ${nav.lastAttemptedUrl}.`;
      if (isBlank && nav.lastNavError) msg += ` Last navigation error: ${humanizeNetError(nav.lastNavError)}.`;
      msg += isBlank
        ? ' Navigate it to an http(s) page first.'
        : ' Navigate it to a normal http(s) page first.';
      // Name the privileged-safe alternatives (these do NOT need a content script).
      msg += ' To see this tab anyway: page_screenshot returns the painted pixels and requests returns its network log.';
      const err = new Error(msg);
      err.code = 'CONTENT_UNREACHABLE';
      throw err;
    }
  }
  if (typeof viewportTouched === 'function') viewportTouched(tabId);   // a harness in use is not the one to close
  return tabId;
}

// Whether anything has been heard of a tab's navigation since `since`: a commit, a failure, or
// a request (webRequest events for a refused website do not arrive at all). The signature of a
// refused website in site-access.js (deniedWatch) needs this to be false.
//
// What this does NOT hear (open, listed for measurement): onBeforeNavigate. A refused website
// raised none on the 27.0.1 run, but a navigation that was only slow to start would, and it is
// not counted here until Safari has been measured to fire it for a refusal or not.
function navigationHeard(tabId, since) {
  const nav = TAB_NAV.get(tabId);
  if (nav && ((nav.lastCommitted || 0) >= since - 100 || (nav.lastNavErrorAt || 0) >= since - 100)) return true;
  return (TAB_REQUESTS.get(tabId) || []).some((r) => r.start >= since - 100);
}

// Wait until a tab "settles": document complete + network quiet (no requests
// in flight and none started for quietMs) + optional selector present, bounded
// by timeoutMs. expectNav additionally requires a navigation commit (real or
// SPA history update) after sinceTs; the guard against matching a stale,
// pre-navigation document.
// It does not poll: between checks it sleeps until the next moment the answer can change
// (the quiet deadline, a young request ageing out, the timeout) and wakeSettle cuts the
// sleep short on a commit, a tab status or URL change, a finished load or a request
// ending. result.timing holds when each condition first held, in ms after the start.
async function waitForSettle(tabId, opts = {}) {
  const timeoutMs = Math.min(opts.timeoutMs || 20000, 120000);
  const quietMs = opts.quietMs != null ? opts.quietMs : NAV_QUIET_MS;
  const sinceTs = opts.sinceTs || Date.now();
  const expectNav = !!opts.expectNav;
  // Only a navigation that Safari can refuse by website: an http(s) address, or a reload, back
  // or forward onto a page of one. A blank tab given mailto:, tel:, a custom scheme, javascript:
  // or an address another application takes stays blank and complete with nothing heard, which is
  // exactly the refused signature, and is not a refusal.
  const watchDenied = expectNav && opts.deniable !== false;
  const selector = opts.selector || null;
  const start = Date.now();
  const deadline = start + timeoutMs;
  const result = { settled: false, timedOut: false };
  const timing = {};
  const stamp = (key) => { if (timing[key] === undefined) timing[key] = Date.now() - start; };
  let navCommitted = false;
  const refused = SITE.deniedWatch();
  let sameDocSince = null;   // when the same-document evidence was first seen (see below)
  let handedOffSince = null; // when a goto to a non-web address was first seen to have changed nothing (see below)
  let sameDocUrl = null;
  while (true) {
    if (Date.now() > deadline) { result.timedOut = true; break; }
    let tab;
    try {
      tab = await getTab(tabId);
    } catch (e) {
      if (e && e.code) throw e;   // SITE_ACCESS_*: the tab is not closed, Safari will not talk
      result.tabClosed = true; break;
    }
    const nav = TAB_NAV.get(tabId);
    // The same refused-website signature as waitForCommit: only for a wait that expects a
    // navigation, and only while none has been heard of.
    if (watchDenied && refused.observe(tab, navigationHeard(tabId, sinceTs), Date.now())) {
      throw SITE.deniedPageError(opts.targetUrl);
    }
    // A fresh tab's own about:blank load can commit inside that allowance. When a real URL
    // was asked for (opts.ignoreBlankCommit), a tab still showing about:blank has not
    // committed it, whatever order the commit events arrived in.
    // opts.priorCommitAt is the tab's latest commit when the navigation was issued. It is
    // never that navigation's own, however recent: the allowance above would take it, and
    // with the old document still reporting "complete" a navigation issued just after a
    // load would settle on the page it was leaving.
    navCommitted = !!(nav && nav.lastCommitted > sinceTs - 100)
      && !(opts.ignoreBlankCommit && (!tab.url || tab.url === 'about:blank'))
      && !(opts.priorCommitAt != null && nav.lastCommitted <= opts.priorCommitAt);
    // A main-frame load that failed (refused connection, DNS) leaves Safari's own error page
    // in the tab: tabs.get reads "complete" at the URL asked for, webNavigation reported
    // onErrorOccurred for it and no onCommitted (measured). That ends the navigation; it is
    // not a same-document move, and recording it as a commit below would clear the failure,
    // so navigate would report the error page as a successful load.
    if (expectNav && !navCommitted && nav && nav.lastNavError && nav.lastNavErrorAt >= sinceTs - 50 &&
        tab.status === 'complete' && tab.url && navUrlKey(nav.lastNavErrorUrl) === navUrlKey(tab.url)) {
      result.settled = true;
      stamp('settled');
      break;
    }
    // Safari raises no event for a same-document navigation (pushState, a hash change: no
    // onHistoryStateUpdated, no onReferenceFragmentUpdated, no onCommitted; measured), so a
    // navigate that only moved the URL inside the page would wait out its whole timeout for a
    // commit that never comes. The tab itself is the evidence: it reads "complete" at a
    // different URL than the one the navigation started from. That is recorded as the commit
    // markNavCommitted would have recorded.
    //
    // It is a guess, and a failed load can look the same for a moment: the error page reads
    // "complete" at the new URL before onErrorOccurred has been processed here, and recording
    // that as a commit would wipe the failure the event then sets again. So the guess is made
    // only when (a) no navigation is outstanding (onBeforeNavigate seen, neither onCommitted nor
    // onErrorOccurred since), (b) no failure is on record for this navigation, and (c) the same
    // evidence has held for SAME_DOC_STABLE_MS, long enough for a late error event to arrive.
    const outstanding = !!(nav && nav.navPendingAt && Date.now() - nav.navPendingAt < SAME_DOC_PENDING_MAX_MS);
    const failedSince = !!(nav && nav.lastNavError && nav.lastNavErrorAt >= sinceTs - 50);
    // The same evidence for a goto to the address the tab is ALREADY on: Firefox and Chrome
    // navigate again (a real commit). Safari 27.0.1 measured: tabs.update to the current address
    // (with or without a fragment) reloads too, heard within ~40 ms (onBeforeNavigate, the request,
    // onCommitted), so this is a fallback for a goto Safari ignores; without it the wait would run
    // to its timeout for something that cannot happen. Believed only
    // when nothing at all was heard of a navigation or a request since the call (a reload that
    // does start is heard at once) and the tab has read complete at that address for the longer
    // SAME_URL_STABLE_MS. The page stays as it was, which is also the outcome of a reload.
    const sameUrlNoop = !!opts.sameUrlGoto && !!tab.url && tab.url === opts.urlBefore &&
      !navigationHeard(tabId, sinceTs);
    if (expectNav && !navCommitted && opts.urlBefore && tab.url && (tab.url !== opts.urlBefore || sameUrlNoop) &&
        tab.status === 'complete' && !outstanding && !failedSince) {
      const stableMs = sameUrlNoop ? SAME_URL_STABLE_MS : SAME_DOC_STABLE_MS;
      if (sameDocSince === null || sameDocUrl !== tab.url) { sameDocSince = Date.now(); sameDocUrl = tab.url; }
      else if (Date.now() - sameDocSince >= stableMs) {
        markNavCommitted({ tabId, frameId: 0, url: tab.url, timeStamp: Date.now() });
        navCommitted = true;
      }
    } else {
      sameDocSince = null;
    }
    // A goto to an address Safari does not load in the tab (mailto:, tel:, a custom scheme,
    // javascript:, an address another application takes): measured on 27.0.1, no webNavigation or
    // webRequest event arrives and the tab stays complete on what it showed, so the wait ran its
    // whole 20 s and then also said "timed out". Once that has held for SAME_URL_STABLE_MS the wait
    // ends, neither settled nor timed out, and navigate reports that the navigation did not take
    // effect (the tab is still on urlBefore). Only for a non-web goto (opts.deniable === false).
    if (expectNav && opts.deniable === false && !navCommitted && opts.urlBefore && tab.url === opts.urlBefore &&
        tab.status === 'complete' && !outstanding && !failedSince && !navigationHeard(tabId, sinceTs)) {
      if (handedOffSince === null) handedOffSince = Date.now();
      else if (Date.now() - handedOffSince >= SAME_URL_STABLE_MS) { result.noEffect = true; break; }
    } else {
      handedOffSince = null;
    }
    const net = TAB_NET.get(tabId) || { inflight: 0, lastActivity: 0 };
    // "Network quiet" must not be blocked by long-lived connections (SSE,
    // long-poll, websocket handshakes that never complete): only requests
    // younger than 2.5s count as genuinely in-flight. A request that cannot put
    // content in the page (a beacon, a ping) does not count at all.
    const now = Date.now();
    const young = (TAB_REQUESTS.get(tabId) || [])
      .filter(r => !r.end && !r.error && (now - r.start) < 2500 && !QUIET_IGNORED_TYPES.has(r.type));
    const quietAt = Math.max(net.lastActivity, sinceTs) + quietMs;
    // opts.skipNetwork (wait="load" and wait="dom") ends on the load event and the commit alone.
    const quiet = !!opts.skipNetwork || (young.length === 0 && now >= quietAt);
    const loaded = tab.status === 'complete';
    const onNewDoc = !expectNav || navCommitted;
    if (expectNav && navCommitted) stamp('commit');
    if (onNewDoc && loaded) stamp('load');
    if (onNewDoc && loaded && quiet) stamp('quiet');
    let selectorOk = !selector;
    if (selector && loaded) {
      try {
        const [found] = await execInTab(tabId, {
          code: '!!document.querySelector(' + JSON.stringify(selector) + ')'
        });
        selectorOk = !!found;
      } catch (e) {
        if (isSiteAccessError(e)) throw e;   // Safari will not run it: polling cannot help
        selectorOk = false;                  // mid-navigation; keep polling
      }
    }
    if (loaded && quiet && selectorOk && onNewDoc) {
      result.settled = true;
      stamp('settled');
      break;
    }
    // The next moment this answer can change without an event: when the quiet window
    // closes, or when the oldest young request ages out of the count. A selector can
    // appear at any time, so it alone is polled.
    let wakeAt = deadline + 1;
    if (!quiet) {
      wakeAt = Math.min(wakeAt, young.length ? Math.min(...young.map(r => r.start + 2500)) : quietAt);
    }
    if (selector && loaded && quiet && onNewDoc) wakeAt = Math.min(wakeAt, now + SETTLE_SELECTOR_POLL_MS);
    // The same-document evidence needs a second look once it has held for the stability window.
    if (sameDocSince !== null && !navCommitted) wakeAt = Math.min(wakeAt, now + (sameUrlNoop ? SAME_URL_STABLE_MS : SAME_DOC_STABLE_MS));
    if (handedOffSince !== null) wakeAt = Math.min(wakeAt, handedOffSince + SAME_URL_STABLE_MS);
    // A missed wake-up costs at most this long, never the whole timeout.
    wakeAt = Math.min(wakeAt, now + SETTLE_RECHECK_MS);
    await sleepUntilWoken(tabId, wakeAt - now);
  }
  try {
    const tab = await getTab(tabId);
    result.url = tab.url;
    result.title = tab.title;
    result.status = tab.status;
  } catch (e) { /* tab gone */ }
  result.waitedMs = Date.now() - start;
  result.navCommitted = navCommitted;
  result.timing = timing;
  if (selector) result.waitedForSelector = selector;
  return result;
}

// navigate's default quiet window: how long the network must stay idle after the load
// before the page counts as settled. wait="load" and wait="dom" use none.
const NAV_QUIET_MS = 250;
const SETTLE_SELECTOR_POLL_MS = 150;
const SETTLE_RECHECK_MS = 1000;
const SAME_URL_STABLE_MS = 1500;       // a goto to the current address: how long silence must hold before it counts as "nothing to load"
const SAME_DOC_STABLE_MS = 250;        // how long "complete at a new URL" must hold before it counts as a commit
const SAME_DOC_PENDING_MAX_MS = 30000; // an onBeforeNavigate older than this is a lost event, not an outstanding load

// ---- settle wake-ups ----------------------------------------------------------------
// A sleeping waitForSettle registers here; wakeSettle(tabId) ends every sleep on that tab.
// The timer is not cleared on a wake: it fires later into an already-settled promise.
const SETTLE_SLEEPERS = new Map();   // tabId -> Set<wake function>
function wakeSettle(tabId) {
  const sleepers = SETTLE_SLEEPERS.get(tabId);
  if (!sleepers) return;
  SETTLE_SLEEPERS.delete(tabId);
  for (const wake of sleepers) wake();
}

// Resolves after `ms`, or at the next wakeSettle(tabId), whichever comes first.
function sleepUntilWoken(tabId, ms) {
  return new Promise(resolve => {
    let done = false;
    const wake = () => {
      if (done) return;
      done = true;
      const sleepers = SETTLE_SLEEPERS.get(tabId);
      if (sleepers) {
        sleepers.delete(wake);
        if (!sleepers.size) SETTLE_SLEEPERS.delete(tabId);
      }
      resolve();
    };
    let sleepers = SETTLE_SLEEPERS.get(tabId);
    if (!sleepers) { sleepers = new Set(); SETTLE_SLEEPERS.set(tabId, sleepers); }
    sleepers.add(wake);
    setTimeout(wake, Math.max(0, ms));
  });
}

// Waits until `ready()` holds, re-checking at each wake-up, for at most `ms`. Returns
// whether it held.
async function waitForTabCondition(tabId, ms, ready) {
  const until = Date.now() + ms;
  while (!ready()) {
    const left = until - Date.now();
    if (left <= 0) return false;
    await sleepUntilWoken(tabId, left);
  }
  return true;
}

// Firefox answers a failed connection (refused, reset, proxy unreachable) by COMMITTING its
// own error page at the requested URL, and onCommitted then wipes lastNavError, so a commit
// alone does not mean the page loaded. The request log decides: the open failed when the
// LATEST main-frame request since t0 ended in an error. An abort is not one (a newer
// navigation replaced the request), and a 4xx/5xx has no error at all. Whether Safari commits
// an error page the way Firefox does is not measured; this only runs after a commit, and a
// failed open is caught first by webNavigation.onErrorOccurred (waitForCommit reads it).
// A redirect hop shares its request's id on Safari, so the request ends with its response.
// Returns the error, null when the request did not fail (or there is none: about:, data:,
// file:), or undefined while it has neither an error nor a response. webRequest and
// webNavigation are separate event streams, so the commit can arrive before
// onErrorOccurred does.
//
// The same holds for the request itself. A network page (`tabUrl`, the URL the tab shows)
// always has a main-frame request, so a commit with none on file means webRequest has not
// reported it yet, not that it never existed: a loaded machine delays one stream against
// the other (a 1.0.11 sweep opened an unresolvable .onion name on a loaded machine and was
// told "Opened tab" with an empty request log). Then the answer is undecided, and a failure
// webNavigation reported before the commit wiped lastNavError is still in the tab's event
// list (navErrorEventSince).
function failedMainFrameError(tabId, t0, tabUrl) {
  const rq = latestMainFrameRequest(tabId, t0);
  if (!rq) {
    const navError = navErrorEventSince(tabId, t0);
    if (navError) return navError;
    return isNetworkUrl(tabUrl) ? undefined : null;
  }
  if (rq.error) {
    if (isNavAbort(rq.error)) return null;
    return rq.error;
  }
  return (rq.responded || rq.end) ? null : undefined;
}

// The latest failure webNavigation reported for the tab's main frame since t0, from the event
// list noteNavEvent keeps (arrival order, not wiped by the commit that follows an error).
// An abort is not one. Null when there is none.
function navErrorEventSince(tabId, t0) {
  const nav = TAB_NAV.get(tabId);
  const events = (nav && nav.events) || [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.at < t0 - 100) break;
    if (e.ev === 'error' && e.error && !isNavAbort(e.error)) return e.error;
  }
  return null;
}

// A page fetched over the network, as opposed to about:, data: and file:, which have no
// main-frame request in the log by design.
function isNetworkUrl(u) {
  return /^(https?|ftp):/i.test(String(u || ''));
}

// Firefox reports a body cut short by a clean close through webNavigation (a partial
// transfer) after it committed and rendered what arrived. Safari has no such code: every
// failure is net::ERR_ABORTED, so nothing here can tell a partial page from a failed one.
function partialPageShown(tabId, t0, navError, tab) {
  return false;
}

// The URLs an open's own abort can name (abortOfReplacedLoad): the one requested, where its
// request was redirected to, and a document committed since the open began. A proxied open
// starts from about:blank and then replaces that load, so about:blank never counts.
function openOwnUrls(tabId, sinceTs, url, nav) {
  const rq = latestMainFrameRequest(tabId, sinceTs);
  const committed = nav.lastCommitted >= sinceTs ? nav.lastCommittedUrl : null;
  return [url, rq && rq.url, committed === 'about:blank' ? null : committed];
}

// How long a seen commit waits for its main-frame request to resolve one way or the other.
const COMMIT_RESOLVE_GRACE_MS = 1000;

// The same process switch reported BEFORE the new process commits: a proxied open, or any
// open in a blank tab, can see the leaving process's abort of the requested URL while the
// request for that URL is still running (measured on Firefox Developer Edition 158 with a
// local SOCKS proxy: abort +95 to +119 ms, the commit +165 to +210 ms, the page loaded, and
// the open reported "request aborted" with the tab on about:blank in about half the runs).
// A load that was really stopped or replaced ends its request with an error (an abort
// included, failedMainFrameError), so an abort that names the latest main-frame request
// while that request has no error is not the end of the load: still in flight (a slow
// proxy such as Tor can take seconds; the open's budget bounds the wait), or finished less
// than COMMIT_RESOLVE_GRACE_MS ago with its commit not yet delivered through webNavigation.
// Only before the commit: the same abort after it is abortAwaitingCompletion's.
function abortOfLiveRequest(tabId, nav, t0) {
  if (!nav.lastNavError || !nav.lastNavErrorUrl || !(nav.lastNavErrorAt >= t0 - 50)
      || !isNavAbort(nav.lastNavError)) return false;
  // A document the tab already committed at that URL is abortAwaitingCompletion's case.
  if (nav.lastCommitted >= t0 && navUrlKey(nav.lastCommittedUrl) === navUrlKey(nav.lastNavErrorUrl)) return false;
  const rq = latestMainFrameRequest(tabId, t0);
  if (!rq || rq.error || navUrlKey(rq.url) !== navUrlKey(nav.lastNavErrorUrl)) return false;
  return !rq.end || Date.now() - rq.end < COMMIT_RESOLVE_GRACE_MS;
}

// Lighter than waitForSettle: wait only until a navigation COMMITS (a real
// document started loading at a non-about:blank URL) or errors, bounded by
// timeoutMs. Used by tabs.create and windows.create so "open a tab on this URL" doesn't
// hand back a tab still parked on about:blank with the URL not yet applied, or call
// Firefox's error page a loaded one (failedMainFrameError). `url` is the one requested.
// The same address once parsed (so "https://a.test" and "https://a.test/" agree), fragment included.
function sameAddress(a, b) {
  try { return new URL(a).href === new URL(b).href; } catch (e) { return false; }
}
function isWebAddress(u) { return typeof u === 'string' && /^\s*https?:/i.test(u); }

async function waitForCommit(tabId, sinceTs, timeoutMs, url) {
  const start = Date.now();
  const budget = Math.min(timeoutMs || 8000, 30000);
  let commitSeenAt = null;
  let echoSeenAt = null;
  // Safari, like Chrome, reports an UNCOMMITTED tab's url as "" (Firefox: about:blank).
  // The not-committed answers below name the tab's real, blank location, as the other
  // trees' do; a committed tab always has a real url.
  const blankUrl = (u) => (u && u.length) ? u : 'about:blank';
  let tab = null;
  // A website Safari refuses the extension on never commits as far as we can tell: the tab reads
  // complete with no address and no title, and nothing is heard of it. Without this the open
  // waits out its budget and says "did not commit", which names nothing the user can fix.
  const refused = SITE.deniedWatch();
  // Only an http(s) address can be refused by website; mailto:, tel:, a custom scheme, javascript:
  // or an address handed to another application leave a blank tab that looks the same.
  const watchDenied = isWebAddress(url);
  while (Date.now() - start < budget) {
    try { tab = await getTab(tabId); } catch (e) {
      if (e && e.code) throw e;   // SITE_ACCESS_*: the tab is not closed, Safari will not talk
      return { committed: false, tabClosed: true };
    }
    const nav = TAB_NAV.get(tabId);
    if (watchDenied && refused.observe(tab, navigationHeard(tabId, sinceTs), Date.now())) throw SITE.deniedPageError(url);
    if (nav && nav.lastNavError && nav.lastNavErrorAt >= sinceTs - 100
        && !partialPageShown(tabId, sinceTs, nav.lastNavError, tab)
        && !abortOfReplacedLoad(nav.lastNavError, nav.lastNavErrorUrl,
          openOwnUrls(tabId, sinceTs, url, nav))
        && !abortOfCompletedLoad(nav.lastNavError, nav.lastNavErrorUrl, nav, sinceTs)
        && !abortOfLiveRequest(tabId, nav, sinceTs)) {
      // An abort of the very document the tab committed can be the echo of a process
      // switch (abortOfCompletedLoad): the answer waits the grace for that load to complete.
      if (abortAwaitingCompletion(nav, sinceTs)) {
        if (echoSeenAt === null) echoSeenAt = Date.now();
        if (commitSeenAt === null) commitSeenAt = echoSeenAt;
        if (Date.now() - echoSeenAt < COMMIT_RESOLVE_GRACE_MS) {
          await new Promise(r => setTimeout(r, 100));
          continue;
        }
      }
      return { committed: false, navError: nav.lastNavError, url: blankUrl(tab.url), title: tab.title };
    }
    if (nav && nav.lastCommitted >= sinceTs - 100 && tab.url && tab.url !== 'about:blank') {
      const failed = failedMainFrameError(tabId, sinceTs, tab.url);
      if (failed) return { committed: false, navError: failed, url: blankUrl(tab.url), title: tab.title };
      if (commitSeenAt === null) commitSeenAt = Date.now();
      if (failed === null || Date.now() - commitSeenAt >= COMMIT_RESOLVE_GRACE_MS) {
        return { committed: true, url: tab.url, title: tab.title, status: tab.status };
      }
    }
    await new Promise(r => setTimeout(r, 100));
  }
  try { tab = await getTab(tabId); } catch (e) { tab = null; }
  // The budget ran out inside the grace: it did commit. An error may have landed after
  // the last poll, so look once more before calling it loaded.
  if (commitSeenAt !== null && tab) {
    const failed = failedMainFrameError(tabId, sinceTs, tab.url);
    if (failed) return { committed: false, navError: failed, url: blankUrl(tab.url), title: tab.title };
    // An abort of the committed document that its load never answered still stands.
    const navEnd = TAB_NAV.get(tabId) || {};
    if (abortAwaitingCompletion(navEnd, sinceTs)) {
      return { committed: false, navError: navEnd.lastNavError, url: blankUrl(tab.url), title: tab.title };
    }
    return { committed: true, url: tab.url, title: tab.title, status: tab.status };
  }
  // No commit inside the budget. A main-frame request that ended in a net error is still the
  // answer: under load a slow lookup can fail after most of the budget has gone, and the
  // error page's commit comes later than the open waits ("did not commit within 8s" told an
  // agent nothing about a name that does not resolve).
  if (tab) {
    const failed = failedMainFrameError(tabId, sinceTs);
    if (failed) return { committed: false, navError: failed, url: blankUrl(tab.url), title: tab.title };
  }
  return { committed: false, timedOut: true, url: tab ? blankUrl(tab.url) : undefined, title: tab ? tab.title : undefined };
}

// Digest of network activity in a tab since t0; lets an action result carry
// the outcome of the async work it triggered (e.g. a login POST -> 401).
function netDigestSince(tabId, t0) {
  return netDigestFor(tabId, t0, null);
}

// The digest of a navigation whose document committed at `committedAt`. A sub-resource
// that started before that commit and was aborted belonged to the document the navigation
// left, and the navigation cancelled it, so it is left out. Only an abort is: a refused,
// reset or 4xx request still lists, and so does the main-frame request.
function netDigestFor(tabId, t0, committedAt) {
  const log = TAB_REQUESTS.get(tabId) || [];
  const entries = log.filter(r => r.start >= t0 - 50
    && !(committedAt && r.type !== 'main_frame' && r.start < committedAt && isNavAbort(r.error)));
  // favicon 404s are ubiquitous noise; never surface them as "failed"
  const failed = entries.filter(r =>
    ((r.status && r.status >= 400) || r.error) && !/\/favicon\.ico(\?|$)/.test(r.url));
  const digest = {
    requests: entries.length,
    pending: entries.filter(r => !r.end).length
  };
  if (failed.length > 0) {
    digest.failed = failed.slice(0, 10).map(r => ({
      method: r.method,
      url: r.url.slice(0, 200),
      status: r.status || undefined,
      error: r.error || undefined
    }));
  }
  return digest;
}

function consoleErrorsSince(tabId, t0) {
  return consoleErrorDigest(tabId, t0, null);
}

// The console errors of the call that began at t0. rx is when an entry reached
// TAB_CONSOLE, on this side's clock: one that arrived before t0 was there for an earlier
// call to report. ts is the page's clock, which can drift a few ms from this one, so it
// gets CONSOLE_CLOCK_SLACK_MS; it decides only for an entry logged just before t0 that
// arrived after it. `doc` keeps navigate's digest to the document that answered its flush,
// since the document it replaced can still deliver entries after t0 (its batch timer, an
// error while it unloads). The count and the list come from the same filtered set.
const CONSOLE_CLOCK_SLACK_MS = 50;
function consoleErrorDigest(tabId, t0, doc) {
  const buf = TAB_CONSOLE.get(tabId) || [];
  const errs = buf.filter(e => e.level === 'error'
    && (e.rx === undefined || e.rx >= t0)
    && e.ts >= t0 - CONSOLE_CLOCK_SLACK_MS
    && (!doc || e.doc === doc));
  return { errors: errs.length, first: errs.slice(0, 3).map(e => e.text.slice(0, 300)) };
}

// The one way into TAB_CONSOLE: a batch from the relay, or the entries a flush answer
// carries. A batch still in flight when the relay answered arrives both ways, so an entry
// whose doc and n are already held is dropped.
function takeConsoleEntries(tabId, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  let buf = TAB_CONSOLE.get(tabId);
  if (!buf) { buf = []; TAB_CONSOLE.set(tabId, buf); }
  const held = new Set();
  for (const e of buf) if (e.doc) held.add(e.doc + ':' + e.n);
  const rx = Date.now();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.doc) {
      const key = e.doc + ':' + e.n;
      if (held.has(key)) continue;
      held.add(key);
    }
    buf.push(Object.assign({}, e, { rx: rx }));
  }
  if (buf.length > CONSOLE_MAX) buf.splice(0, buf.length - CONSOLE_MAX);
}

// ---- console flush --------------------------------------------------------------------
// content.js sends console entries on a 300 ms batch timer, which a background tab's timer
// clamp stretches to about a second, so a navigation can settle while the page's load-time
// errors are still in the tab. Whatever reads TAB_CONSOLE for a result first asks the top
// frame's relay for them ('flushConsole'). The relay answers in the task that receives the
// request, and the answer carries every entry the page emitted before it that TAB_CONSOLE
// may not hold yet, so what is read next does not depend on that timer, and a busy page
// delays the answer only by the task it is running. Resolves 'flushed'; 'unreachable' when
// the tab has no relay to ask (a privileged page, an error page, a document content scripts
// never ran in), which holds nothing back; or 'timeout' when the page did not answer within
// budgetMs (a main thread stuck in one task), and then the read may lack entries and the
// result has to say so. An answer that arrives after the timeout still lands in
// TAB_CONSOLE. `answer`, when given, receives the answering document's id as answer.doc.
const CONSOLE_FLUSH_TIMEOUT_MS = 500;
async function flushConsoleCapture(tabId, budgetMs = CONSOLE_FLUSH_TIMEOUT_MS, answer = null) {
  const budget = Math.min(CONSOLE_FLUSH_TIMEOUT_MS, budgetMs);
  if (!(budget > 0)) return 'timeout';
  let timer = null;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), budget); });
  let answered;
  try {
    answered = browser.tabs.sendMessage(tabId, { action: 'flushConsole' }, { frameId: 0 })
      .then((reply) => {
        if (reply && typeof reply === 'object') {
          takeConsoleEntries(tabId, reply.entries);
          if (answer && typeof reply.doc === 'string') answer.doc = reply.doc;
        }
        return 'flushed';
      }, () => 'unreachable');
  } catch (e) {
    answered = Promise.resolve('unreachable');
  }
  const outcome = await Promise.race([answered, expired]);
  clearTimeout(timer);
  return outcome;
}

// Background-driven wait used by content.act 'wait' steps: re-injects a
// ONE-SHOT condition check every 250ms. Unlike an in-page polling loop, this
// honors the requested timeout exactly and survives navigations mid-wait (a
// failed injection during a navigation is retried, and the next check runs in
// the NEW document). A POSITIVE match can only come from the real document (an
// empty placeholder has nothing to match); a GONE match can be manufactured by
// the mid-navigation placeholder, so a gone success is only trusted once
// tab.status leaves "loading" (see the gone-success gate below).
async function actWait(tabId, step, frameId) {
  const timeoutMs = Math.min(step.timeout_ms || step.timeoutMs || 10000, 120000);
  const start = Date.now();
  const checkArgs = {
    // for a wait step the universal `target` IS the CSS selector to wait for
    selector: step.selector || step.target,
    textContains: step.text_contains || step.textContains,
    urlContains: step.url_contains || step.urlContains,
    predicate: step.predicate,
    gone: !!step.gone,
    requireVisible: !!(step.require_visible || step.requireVisible),
    // `within` is declared on every act step; forward it, or a scoped wait would
    // silently evaluate document-wide (panel 1's spinner satisfying a wait on
    // panel 2's) while every other step kind honors the scope.
    within: step.within
  };
  if (!checkArgs.selector && !checkArgs.textContains && !checkArgs.urlContains && !checkArgs.predicate) {
    return { ok: false, error: 'wait step needs at least one of: target (CSS selector), text_contains, url_contains, predicate' };
  }
  let last = null;              // the most recent poll result, whatever it was
  let lastSeenCheck = null;     // the most recent poll that actually OBSERVED the document
  let maxMatchCount = 0;        // selector matches seen across ALL polls (not just the last)
  let nodesFirst = null;        // the element count at the first and last poll that
  let nodesLast = null;         // observed the document; free, every wait_check carries it
  let scopeEverSeen = false;    // did `within` ever resolve during this wait?
  let scopeMissingStreak = 0;   // consecutive polls the scope was missing (debounce flicker)
  while (Date.now() - start < timeoutMs) {
    try {
      last = await runAutomation(tabId, 'wait_check', checkArgs, frameId);
      // An empty injection result is the mid-navigation transient (the target frame was
      // briefly absent); the SAME condition as a thrown injection and just as recoverable.
      // Treat it as a non-observation (keep polling), not a fatal error, and don't let it
      // pollute the wait's history (scopeEverSeen / lastSeenCheck / streak).
      if (last && last.error && /no result from injected automation/i.test(last.error)) {
        last = { injectError: last.error };
      }
      if (last && !last.injectError) {
        lastSeenCheck = last;
        if (typeof last.selectorMatchCount === 'number' && last.selectorMatchCount > maxMatchCount) {
          maxMatchCount = last.selectorMatchCount;
        }
        if (typeof last.nodesAtEnd === 'number') {
          if (nodesFirst === null) nodesFirst = last.nodesAtEnd;
          nodesLast = last.nodesAtEnd;
        }
        if (checkArgs.within && !last.scopeMissing) scopeEverSeen = true;
        // Debounce a flickering scope: a single missing poll can be a framework
        // unmount/remount (key swap, Suspense fallback), not a permanent teardown. Require
        // the miss to persist across polls before it can end a gone-wait.
        if (last.scopeMissing) scopeMissingStreak++; else scopeMissingStreak = 0;
      }
      if (last && last.error) {
        return { ok: false, error: last.error, elapsedMs: Date.now() - start };
      }
      // A POSITIVE match is self-validating: an empty document cannot produce one,
      // so it is safe to accept the moment it is seen.
      if (last && last.matched && !checkArgs.gone) {
        return { ok: true, matched: last.matched, elapsedMs: Date.now() - start, url: last.url };
      }
      // A `gone` wait is satisfied by ABSENCE; an empty document trivially
      // provides. Two shapes: the scoped container DISAPPEARED (what it held went with
      // it; waitCheck can't decide this from one poll, so the HISTORY does: the scope
      // must have been SEEN earlier this wait), or the condition's own nodes are gone.
      // BUT mid-navigation an executeScript binds to Firefox's transient placeholder
      // document (right URL, readyState "complete", yet EMPTY; no body): there every
      // selector/text/scope reads as absent, so a gone-wait matches VACUOUSLY and would
      // end the wait against a page that has not parsed yet; the round-2 vacuous-truth
      // harm one level up (document-wide, not container-scoped). tab.status is the only
      // signal that exposes the placeholder (content.execute guards the identical way),
      // so a gone success from a poll taken while the tab is still loading is discarded.
      // scope-gone is only meaningful when the wait actually has a SCOPED condition
      // (selector/text); a within carrying only a page-global url/predicate must not be
      // satisfied just because its container vanished (those are evaluated globally in
      // waitCheck's scope-missing branch). And require the miss to persist >= 2 polls so a
      // one-poll unmount/remount flicker does not end the wait mid-load.
      const hasScopedCond = !!(checkArgs.selector || checkArgs.textContains);
      const goneSatisfied = last && checkArgs.gone &&
        (last.matched ||
         (last.scopeMissing && scopeEverSeen && hasScopedCond && scopeMissingStreak >= 2));
      if (goneSatisfied) {
        let tabLoading = false;
        try { tabLoading = (await getTab(tabId)).status === 'loading'; } catch (e) {}
        if (!tabLoading) {
          // An absence is only as good as the walk that found it: when that walk hit a shadow
          // DOM limit, what it did not read may still hold the element, so the limits ride
          // the success and the server says so.
          return last.scopeMissing
            ? { ok: true, matched: 'scope-gone', scopeMissing: last.scopeMissing,
                elapsedMs: Date.now() - start, url: last.url, shadowLimits: last.shadowLimits || undefined }
            : { ok: true, matched: last.matched, elapsedMs: Date.now() - start, url: last.url,
                shadowLimits: last.shadowLimits || undefined };
        }
        // seen on a still-loading tab (likely the empty placeholder); keep polling
        // until the destination document settles before trusting an absence.
      }
      // scopeMissing + never seen: the container may still render; keep polling.
    } catch (e) {
      // SITE_ACCESS_*: no poll will ever get through, and every attempt leaves another pending
      // Safari call behind. Fail the step now with the instruction.
      if (isSiteAccessError(e)) throw e;
      // injection fails transiently while a navigation is in flight; keep polling
      last = { injectError: e.message };
    }
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(250, remaining)));
  }
  // A failed injection on the FINAL poll (routine mid-navigation) must not erase the
  // report: classify from the last poll that actually observed the document.
  const obs = lastSeenCheck || {};
  const out = {
    ok: false,
    timedOut: true,
    elapsedMs: Date.now() - start,
    requestedTimeoutMs: timeoutMs,
    predicateError: obs.predicateError || undefined,
    injectError: (last && last.injectError) || undefined,
    // the shadow DOM limits the polls hit: a selector that never matched may sit past one
    shadowLimits: obs.shadowLimits || undefined,
    waitedFor: {
      selector: checkArgs.selector, text_contains: checkArgs.textContains,
      url_contains: checkArgs.urlContains, predicate: checkArgs.predicate, gone: checkArgs.gone,
      within: checkArgs.within
    }
  };
  // Say WHY the wait timed out: "the scope never appeared", "never matched",
  // "present but hidden", or (for gone-waits) "still visible" / "still present but
  // hidden", so the agent's next move is a decision, not a guess.
  if (checkArgs.within && !scopeEverSeen && obs.scopeMissing) {
    // The scope never showed up in ANY poll, so the condition was never actually
    // evaluated; reporting "never-matched" would send the agent hunting the wrong
    // element. (Judged from the whole wait, not just the last poll.)
    out.lastSeen = 'scope-never-appeared';
    out.scopeMissing = obs.scopeMissing;
  } else if (checkArgs.selector && typeof obs.selectorMatchCount === 'number') {
    out.matchCount = obs.selectorMatchCount;
    if (obs.scopeMissing) out.scopeMissing = obs.scopeMissing; // scope came and went
    if (checkArgs.gone) {
      // selectorVisible tells "still on screen" apart from "still in the DOM but
      // hidden"; the second usually means the agent should have waited on removal
      // of a different node, or used require_visible. (undefined = not reported:
      // claim neither.)
      // All three keep the `still-present` stem: the FACT is that the node the agent
      // waited to disappear is still in the DOM; visibility only qualifies it.
      out.lastSeen = obs.selectorVisible === false ? 'still-present-but-hidden'
        : obs.selectorVisible === true ? 'still-present-and-visible'
        : 'still-present';
    } else if (maxMatchCount === 0) {
      out.lastSeen = 'never-matched';
    } else if (obs.selectorMatchCount === 0) {
      // it matched earlier (maxMatchCount > 0) but is gone from the last observation;
      // for a positive wait that is "appeared then vanished before settling". Report the
      // PEAK count, not the contradictory "present-but-hidden with matchCount 0".
      out.lastSeen = 'appeared-then-vanished';
      out.matchCount = maxMatchCount;
    } else if (checkArgs.requireVisible) {
      out.lastSeen = 'present-but-hidden';
    }
  }
  // A scope that came and went should be reported even for a text-only wait (which
  // never enters the selector branch above).
  if (obs.scopeMissing && out.scopeMissing === undefined && out.lastSeen !== 'scope-never-appeared') {
    out.scopeMissing = obs.scopeMissing;
  }
  // A wait that timed out on a page that was BUSY the whole time is a different
  // story from one that timed out on a page that never moved; and the polls already
  // measured it.
  if (nodesFirst !== null && nodesLast !== null) {
    out.nodesBefore = nodesFirst;
    out.nodesAfter = nodesLast;
    out.nodeDelta = nodesLast - nodesFirst;
  }
  return out;
}

// Console buffer reader (console.read action)
async function handleConsoleAction(id, action, data) {
  try {
    switch (action) {
      case 'console.read': {
        const tabId = await resolveTabId(data);
        const flushed = await flushConsoleCapture(tabId);
        const buf = TAB_CONSOLE.get(tabId) || [];
        const nav = TAB_NAV.get(tabId);
        let entries = buf;
        if ((data.since === 'nav' || data.since == null) && nav) {
          // small grace window: document_start capture begins around commit
          entries = buf.filter(e => e.ts >= nav.lastCommitted - 1000);
        } else if (typeof data.sinceTs === 'number') {
          entries = buf.filter(e => e.ts >= data.sinceTs);
        }
        const levelRank = { debug: 0, log: 1, info: 1, warn: 2, error: 3 };
        const minLevel = data.level === 'all' ? 0 : (levelRank[data.level] != null ? levelRank[data.level] : 2);
        entries = entries.filter(e => (levelRank[e.level] != null ? levelRank[e.level] : 1) >= minLevel);
        const total = entries.length;
        entries = entries.slice(-(data.limit || 50));
        if (data.clear) TAB_CONSOLE.set(tabId, []);
        const reply = { tabId: tabId, total: total, entries: entries, bufferedTotal: buf.length };
        if (flushed === 'timeout') reply.consoleFlushTimedOut = true;
        sendResponse(id, action, reply);
        break;
      }
      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown console action: ${action}`);
    }
  } catch (error) {
    sendError(id, error.code || 'API_ERROR', `Console error: ${error.message}`);
  }
}

// --- Screenshot capture ------------------------------------------------------
// Safari has one capture primitive: tabs.captureVisibleTab(windowId), the ACTIVE tab of a
// window, viewport only. It is not rate limited (8 calls in 57 ms), shows no stale frame
// right after the tab is activated, and works for a window another app covers (all measured
// on 27.0.1), so there is no pacing and no settle delay after activating. A capture of a
// tab that is not active brings it to the front, captures, and puts the previous tab back
// (grabViewport). Element and full-page shots scroll the page and stitch the pieces. Decoding
// uses Image and <canvas>: this is a page, not a worker.
// The picture captureVisibleTab takes is of whatever tab is active when it is taken, not of the
// tab it was asked for: the call has no tab argument. If the user switches tabs between the
// activation and the capture, the image is another tab's and would be labelled as the target's.
// So the target is confirmed still active (a guarded tabs.get) after every capture; if it is not,
// it is brought back and the picture retaken once, and a second miss fails as a structured
// capture error, never as a picture.
function tabSwitchedError(run) {
  const err = new Error('the screenshot was abandoned: the tab stopped being the active tab of its ' +
    'window while it was captured, twice (it was switched away from, probably by the user), so ' +
    'the picture would have been of another tab. Repeat the call when nobody is changing tabs.');
  err.code = 'CAPTURE_STALLED';
  err.step = run && run.stage;
  return err;
}

async function captureVerified(run, tabId, windowId, options) {
  for (let attempt = 0; attempt < 2; attempt++) {
    run.stage = 'captureVisibleTab';
    const shot = siteGuard(() => browser.tabs.captureVisibleTab(windowId, options), 'captureVisibleTab');
    const dataUrl = await raceCapture(tabId == null ? shot : forgetOnAccessError(tabId, shot), 'captureVisibleTab');
    if (tabId == null) return dataUrl;
    const now = await getTab(tabId);
    if (now && now.active && (windowId == null || now.windowId === windowId)) return dataUrl;
    if (attempt === 0) {
      run.activated = true;
      await boundedStep(run, 're-activate the tab', browser.tabs.update(tabId, { active: true }), CAPTURE_STEP_MS);
    }
  }
  throw tabSwitchedError(run);
}

async function grabViewport(run, tabId, windowIdHint, format, quality) {
  let windowId = windowIdHint || null;
  if (tabId != null) {
    const tab = await getTab(tabId);
    windowId = tab.windowId;
    if (!tab.active) {
      const [prev] = await queryTabs({ active: true, windowId: windowId });
      if (prev) run.restoreTabId = prev.id;
      run.activated = true;
      await boundedStep(run, 'activate the tab', browser.tabs.update(tabId, { active: true }), CAPTURE_STEP_MS);
    }
  }
  if (run.aborted) throw captureStalled(run, 'the capture', CAPTURE_DEADLINE_MS);
  const options = { format: format };
  if (format === 'jpeg') options.quality = quality;
  const dataUrl = await captureVerified(run, tabId, windowId, options);
  return { dataUrl, windowId };
}

async function captureScreenshot(data, run = newCaptureRun()) {
  const format = data.format || 'png';
  const quality = data.quality || 90;

  // Element-only capture (by selector/ref/text): resolve, scroll into view, settle,
  // crop to its box. A selector is caller intent, so this path is opt-in.
  if (data.selector && data.tabId != null) {
    return await captureElement(data.tabId, data.selector, format, quality, data.settleMs, run);
  }

  // Full-page: per-band-settled scroll-and-stitch (no black bands below the fold).
  if (data.fullPage && data.tabId != null) {
    return await captureRegion(data.tabId, null, format, quality, data.settleMs, run);
  }

  // Settle paint (web fonts, in-viewport image decode, a quiet frame) BEFORE a
  // viewport capture, so we return the final frame, not a transient/blank one.
  // Best-effort; a privileged page just yields {settled:false,error} and
  // we proceed without a (false) warning.
  let settleWarning;
  if (data.tabId != null) {
    run.stage = 'settle';
    const s = await settleForCapture(data.tabId, data.settleMs);
    if (s && s.settled === false && !s.skipped && !s.error) {
      settleWarning = 'capture may not have fully settled (lazy media/animation still in progress)';
    }
  }

  try {
    const { dataUrl, windowId } = await grabViewport(run, data.tabId, data.windowId, format, quality);
    return { dataUrl, format, quality, tabId: data.tabId != null ? data.tabId : null, windowId,
             method: 'captureVisibleTab', settleWarning };
  } finally {
    await restoreCaptureRun(run);
  }
}

// One run of a capture: a deadline, bounded steps, and a record of what it did to the tab.
// Every await on the page or the browser can stall: a background tab's page timers are
// throttled or suspended, executeScript waits for a document that is not idle yet, a
// captureVisibleTab promise can stay unresolved. Before this, only the 4 s captureVisibleTab race
// was bounded, so one stalled await held the request open until the tab was closed. In the
// 2026-10-08 evals the server's 60 s timeout and the client's own fired first, the agent saw
// "Request timed out", and a fallback that had already brought the tab to the front never
// put it back. The run knows the step it is in and whether it moved the user's tab, so a
// stall can name its step and undo the move.
const CAPTURE_DEADLINE_MS = 40000;  // under the server's 60 s request timeout
const CAPTURE_STEP_MS = 10000;      // one in-page step: measure, scroll a band, activate
const CAPTURE_RESTORE_MS = 4000;    // putting the user's previous tab back in front
const CAPTURE_SCROLL_RESTORE_MS = 2500; // putting the page's scroll position back
const CAPTURE_SETTLE_MARGIN_MS = 3000; // slack over the page-side settle cap

function newCaptureRun() {
  return { stage: 'start', activated: false, restoreTabId: null, restored: false, restoreStalled: false,
           aborted: false };
}

// The error for a stall. It says whether the tab was moved, because that is what an agent
// that retries needs to know.
function captureStalled(run, what, ms) {
  const moved = !run.activated
    ? 'The tab was not brought to the front.'
    : run.restoreStalled
      ? 'The capture had brought the tab to the front and putting the previous tab back did not ' +
        'answer, so the tab may still be in front.'
      : run.restored
        ? 'The capture had brought the tab to the front; the previous tab was put back.'
        : 'The capture had brought the tab to the front and no previous tab was found to put back.';
  const err = new Error('the screenshot stalled: ' + what + ' did not answer within ' +
    Math.round(ms / 1000) + ' s (step "' + run.stage + '"). ' + moved +
    ' The page is probably throttled because its window is in the background. A retry may ' +
    'work; page_snapshot and page_read answer without painting.');
  err.code = 'CAPTURE_STALLED';
  return err;
}

// Race a browser or page call against a timer owned by the background page, whose timers
// keep firing when the page's own are throttled.
function boundedStep(run, stage, promise, ms) {
  run.stage = stage;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(captureStalled(run, stage, ms)), ms);
    promise.then(v => { clearTimeout(timer); resolve(v); },
                 e => { clearTimeout(timer); reject(e); });
  });
}

// A step whose loss costs only polish (lazy-image nudge, prescroll): a stall or an error
// is ignored.
async function bestEffortStep(run, stage, promise, ms) {
  try { return await boundedStep(run, stage, promise, ms); } catch (e) { return undefined; }
}

// Put the page's scroll position back after a capture scrolled it, whatever ended the capture (an
// error from captureVisibleTab, a tab that was switched away, a page that was not painted, an
// abort, a stall). Best effort and bounded: it never throws, so it cannot mask the error the
// capture is already throwing, and a page that does not answer costs CAPTURE_SCROLL_RESTORE_MS at
// most. Like restoreCaptureRun it leaves run.stage alone.
async function restoreCaptureScroll(tabId, metrics) {
  if (!metrics) return;
  let timer;
  try {
    await Promise.race([
      execInTab(tabId, { code: 'window.scrollTo(' + metrics.sx + ',' + metrics.sy + ');' }),
      new Promise((resolve) => { timer = setTimeout(resolve, CAPTURE_SCROLL_RESTORE_MS); })
    ]);
  } catch (e) { /* the tab is gone, or the page does not answer: the original error stands */ }
  finally { clearTimeout(timer); }
}

// Put the tab the capture replaced back in front. Safe to call twice. It runs in the
// capture's `finally`, so it is raced like every other await: a tabs.update that never
// answers (a window that is not painted) must not hold back the error the capture is
// already throwing, which then surfaces only as a stall at the deadline with the wrong
// step. It leaves run.stage alone, so a deadline error still names the step that stalled.
async function restoreCaptureRun(run) {
  const id = run.restoreTabId;
  if (id == null) return;
  run.restoreTabId = null;
  let timer;
  try {
    await Promise.race([
      browser.tabs.update(id, { active: true }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => { run.restoreStalled = true; reject(new Error('restore timed out')); },
                           CAPTURE_RESTORE_MS);
      }),
    ]);
    run.restored = true;
  } catch (e) {
    if (!run.restoreStalled) run.restored = true;  // the tab is gone: nothing left to restore
  } finally {
    clearTimeout(timer);
  }
}

// The handler's entry point: captureScreenshot under the deadline. On expiry the run is
// aborted (its loops stop), the tab is put back, and the error names the step.
async function captureWithDeadline(data) {
  const run = newCaptureRun();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      run.aborted = true;
      restoreCaptureRun(run).then(() => reject(captureStalled(run, 'the capture', CAPTURE_DEADLINE_MS)));
    }, CAPTURE_DEADLINE_MS);
  });
  try {
    return await Promise.race([captureScreenshot(data, run), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error('image load timed out')), 5000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); reject(new Error('image load failed')); };
    img.src = src;
  });
}

// Wait (bounded) for the visible viewport to be paint-stable before a capture:
// web fonts ready, in-viewport images decoded, and a couple of quiet animation
// frames. Returns {settled, waitedMs}. Injected into the page; best-effort; a
// privileged page or a race just yields {settled:false, error} and the caller
// proceeds. settle_ms <= 0 disables it (escape hatch / cap).
// `region` ({x,y,w,h} in page CSS px) scopes the image wait to that region
// instead of the viewport (kept for a caller that wants a region settled without scrolling).
async function settleForCapture(tabId, capMs, region) {
  const cap = (capMs == null) ? 1200 : Math.max(0, capMs);
  if (cap === 0) return { settled: true, skipped: true };
  const fn = function (cap, region) {
    return (async function () {
      var t0 = Date.now();
      var deadline = t0 + cap;
      var remain = function () { return Math.max(0, deadline - Date.now()); };
      var timeout = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
      try {
        if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, timeout(remain())]);
      } catch (e) {}
      try {
        var iw = window.innerWidth || 0, ih = window.innerHeight || 0;
        var imgs = Array.prototype.slice.call(document.images || []).filter(function (im) {
          var r = im.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) return false;
          if (region) {
            var top = r.top + window.scrollY, left = r.left + window.scrollX;
            return top + r.height > region.y && top < region.y + region.h &&
                   left + r.width > region.x && left < region.x + region.w;
          }
          return r.bottom > 0 && r.top < ih && r.right > 0 && r.left < iw;
        });
        var waits = imgs.map(function (im) {
          if (im.complete && im.naturalWidth > 0) return im.decode ? im.decode().catch(function () {}) : Promise.resolve();
          return new Promise(function (res) {
            var done = function () { res(); };
            im.addEventListener('load', done, { once: true });
            im.addEventListener('error', done, { once: true });
          });
        });
        await Promise.race([Promise.all(waits), timeout(remain())]);
      } catch (e) {}
      // Quiet-frame wait, BOUNDED: a throttled or occluded window can suspend rAF, so an
      // unraced double-rAF can hang forever on a background window. Losing the race only
      // costs the "quiet frame" confirmation.
      await Promise.race([
        new Promise(function (r) {
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { requestAnimationFrame(r); });
          else setTimeout(r, 16);
        }),
        timeout(Math.min(remain(), 350))
      ]);
      return { settled: Date.now() <= deadline, waitedMs: Date.now() - t0 };
    })();
  };
  // The page's own timers bound the script, and they are the ones a background tab
  // throttles or suspends; this timer is the background page's. A page that does not
  // answer is reported unsettled (no `error`, so the caller's warning still shows).
  let stallTimer;
  const stalled = new Promise(resolve => {
    stallTimer = setTimeout(() => resolve([{ settled: false, stalled: true }]),
                            cap + CAPTURE_SETTLE_MARGIN_MS);
  });
  try {
    const [res] = await Promise.race([
      execInTab(tabId, {
        code: '(' + fn.toString() + ')(' + cap + ',' + JSON.stringify(region || null) + ')'
      }),
      stalled
    ]);
    return res || { settled: false };
  } catch (e) {
    return { settled: false, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(stallTimer);
  }
}

// Decode a captured image and report whether it is ONE uniform color; the
// signature of a blank frame (unpainted window, transient white flash). The
// paint-state probe can miss this (the window may be laid out yet composite
// blank), so this is the net that catches every blank
// capture regardless of cause. Samples via a small smoothed canvas: cheap,
// and the tolerance absorbs jpeg/scaling noise. Returns the color ("rgb(…)")
// when uniform, else null.
async function imageIsUniform(dataUrl) {
  const img = await loadImageEl(dataUrl);
  const w = Math.max(1, Math.min(64, img.naturalWidth || 1));
  const h = Math.max(1, Math.min(64, img.naturalHeight || 1));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const r0 = px[0], g0 = px[1], b0 = px[2];
  const TOL = 3;
  for (let i = 0; i < px.length; i += 4) {
    if (Math.abs(px[i] - r0) > TOL || Math.abs(px[i + 1] - g0) > TOL ||
        Math.abs(px[i + 2] - b0) > TOL) return null;
  }
  return 'rgb(' + r0 + ',' + g0 + ',' + b0 + ')';
}

// A captureVisibleTab promise can fail to settle for a window the compositor is not
// painting (minimized or hidden; a window merely covered by another app captures fine,
// measured); race it against a short timeout so the caller gets an actionable error in
// seconds, not a 60s request-timeout stall.
const VISIBLE_CAPTURE_TIMEOUT_MS = 4000;
function raceCapture(promise, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const err = new Error(what + ' timed out after ' + VISIBLE_CAPTURE_TIMEOUT_MS + 'ms. ' +
        'the window is not being painted (it is probably minimized or hidden). ' +
        'Use a plain viewport screenshot (no selector/full_page), or bring the Safari window ' +
        'to the front (tabs action="activate"), then retry.');
      err.code = 'WINDOW_NOT_PAINTED';
      reject(err);
    }, VISIBLE_CAPTURE_TIMEOUT_MS);
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

// Region capture (an element's box, or clip=null for full page width ×
// scrollHeight). Safari has no one-shot beyond-the-viewport render (no captureTab), so the
// region is built by scroll-and-stitch with captureVisibleTab: the tab is activated if it is
// not, each band is scrolled into place, settled and captured, and the bands are drawn onto a
// canvas. Lazy below-the-fold content is prescrolled into loading first. Each shot fails fast
// via raceCapture when the window is not painted.
async function captureRegion(tabId, clip, format, quality, settleMs, run = newCaptureRun()) {
  const tab = await getTab(tabId);
  const windowId = tab.windowId;

  let metrics = null;
  try {
    [metrics] = await boundedStep(run, 'measure the page', execInTab(tabId, {
      code: '({sh: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),' +
            ' cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight,' +
            ' iw: window.innerWidth, ih: window.innerHeight,' +
            ' dpr: window.devicePixelRatio || 1, sx: window.scrollX, sy: window.scrollY})'
    }), CAPTURE_STEP_MS);
    // A page Safari will not script answers [null] (a throw gives no error at all).
    if (!metrics) throw new Error('the page did not answer the measurement (content scripts are blocked here)');
  } catch (e) {
    // Site access is not a blocked page: the agent has to hear it as it is.
    if (e && e.code && e.code !== 'CAPTURE_STALLED') throw e;
    // The page did not answer the measurement at all (not the same as a blocked content
    // script): a full-page request degrades to the viewport, an element request has no box.
    const unanswered = !!(e && e.code === 'CAPTURE_STALLED');
    // Content scripts are blocked here (an extension page, about:, the Safari start page),
    // so the page can't be measured for a full-page capture. Degrade to a plain viewport
    // capture with a note instead of erroring "does not have access to this frame", which
    // misleads the agent into chasing permissions. (Safari captures such pages fine.)
    if (!clip && !unanswered) {
      try {
        const { dataUrl } = await grabViewport(run, tabId, windowId, format, quality);
        return { dataUrl, format, quality, tabId, windowId, method: 'captureVisibleTab', pages: 1,
                 pageWarning: 'full_page is unavailable on this page (content scripts are blocked ' +
                   'on privileged pages like Safari\'s start page or an extension page, and ' +
                   'full-page capture needs in-page scroll metrics), captured the visible viewport instead.' };
      } finally {
        await restoreCaptureRun(run);
      }
    }
    if (unanswered) throw e;
    const err = new Error('cannot measure this page for an element capture: content scripts are ' +
      'blocked on privileged pages (' + e.message + '). ' +
      'A plain viewport screenshot (no full_page/selector) works here.');
    err.code = 'PRIVILEGED_PAGE';
    throw err;
  }
  if (!metrics) throw new Error('could not measure page for capture');
  const dpr = metrics.dpr;
  const vw = metrics.cw, vh = metrics.ch;
  const MAX_HEIGHT = 20000; // safety cap (canvas and image-size limits)

  const regionOf = () => {
    let rx = clip ? Math.max(0, clip.x) : 0;
    let ry = clip ? Math.max(0, clip.y) : 0;
    let rw = clip ? clip.w : metrics.cw;
    let rh = clip ? clip.h : metrics.sh;
    let truncated = false;
    if (rh > MAX_HEIGHT) { rh = MAX_HEIGHT; truncated = true; }
    return { rx: Math.round(rx), ry: Math.round(ry),
             rw: Math.max(1, Math.round(rw)), rh: Math.max(1, Math.round(rh)), truncated };
  };

  // --- Activate + scroll-and-stitch via captureVisibleTab. Needs a painted window; each
  // shot fails fast instead of hanging.
  let couldNotSettle = false;
  let scrolled = false;   // a band was asked to scroll, so the position is ours to put back
  try {
    if (!tab.active) {
      const [prev] = await queryTabs({ active: true, windowId: windowId });
      if (prev) run.restoreTabId = prev.id;
      run.activated = true;
      await boundedStep(run, 'activate the tab', browser.tabs.update(tabId, { active: true }), CAPTURE_STEP_MS);
    }
    const region = regionOf();
    const rx = region.rx, ry = region.ry, truncated = region.truncated;
    let rw = region.rw;
    const rh = region.rh;
    let clippedWidth = false;
    if (rw > vw) { rw = vw; clippedWidth = true; } // one viewport wide (we scroll x to rx)

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(rw * dpr));
    canvas.height = Math.max(1, Math.round(rh * dpr));
    const ctx = canvas.getContext('2d');

    const step = Math.max(vh, 100);
    const vpW = metrics.iw || metrics.cw;   // the width of the picture captureVisibleTab takes, in CSS px
    let pages = 0;
    for (let y = ry; y < ry + rh; y += step) {
      if (run.aborted) throw captureStalled(run, 'the capture', CAPTURE_DEADLINE_MS);
      scrolled = true;
      // scroll, then read back the ACTUAL offset; the browser clamps the last
      // step, so stitching at the requested y would misalign the bottom band.
      const [pos] = await boundedStep(run, 'scroll a band', execInTab(tabId, {
        code: '(function(){window.scrollTo(' + rx + ',' + y + ');return {x:window.scrollX,y:window.scrollY};})()'
      }), CAPTURE_STEP_MS);
      const asx = pos && typeof pos.x === 'number' ? pos.x : rx;
      const asy = pos && typeof pos.y === 'number' ? pos.y : y;
      const s = await settleForCapture(tabId, settleMs);
      if (s && s.settled === false && !s.skipped && !s.error) couldNotSettle = true;
      const opts = { format: format };
      if (format === 'jpeg') opts.quality = quality;
      const dataUrl = await captureVerified(run, tabId, windowId, opts);
      const img = await loadImageEl(dataUrl);
      pages++;
      const rowTop = Math.max(ry, asy);
      const rowBot = Math.min(ry + rh, asy + vh);
      if (rowBot <= rowTop) continue;
      // The bitmap's scale is read off the bitmap: its width over the viewport's width in CSS
      // pixels, as viewportCapture does. It is not assumed to be devicePixelRatio (measured
      // only on a 1x display): a Retina window may hand back a 1x or a 2x picture. The band is
      // cut from the bitmap at its own scale and drawn onto the canvas at the output scale,
      // with both edges rounded the same way so neighbouring bands meet without a seam.
      const k = img.naturalWidth / Math.max(1, vpW);
      const sxSrc = (rx - asx) * k;
      const sySrc = (rowTop - asy) * k;
      const swSrc = rw * k;
      const shSrc = (rowBot - rowTop) * k;
      const dy0 = Math.round((rowTop - ry) * dpr);
      const dy1 = Math.round((rowBot - ry) * dpr);
      if (swSrc > 0 && shSrc > 0 && dy1 > dy0) {
        try { ctx.drawImage(img, sxSrc, sySrc, swSrc, shSrc, 0, dy0, canvas.width, dy1 - dy0); } catch (e) { /* skip a bad band */ }
      }
    }
    // The scroll position goes back in the finally below, on the way out of every path.
    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const stitched = canvas.toDataURL(mime, format === 'jpeg' ? quality / 100 : undefined);
    const out = { dataUrl: stitched, format, quality, tabId, windowId,
      method: clip ? 'element' : 'fullPage', pages: pages, truncated: truncated,
      viewport: { w: metrics.iw || metrics.cw, h: metrics.ih || metrics.ch, dpr: dpr } };
    if (couldNotSettle) out.settleWarning = 'capture may not have fully settled (lazy media/animation still in progress)';
    if (clippedWidth) out.clippedWidth = true;
    return out;
  } catch (e) {
    throw e;
  } finally {
    if (scrolled) await restoreCaptureScroll(tabId, metrics);
    await restoreCaptureRun(run);
  }
}

// Element-only screenshot: resolve + scroll + measure via the automation toolkit
// (reusing its ref/CSS/text resolution + nth disambiguation), then capture the
// element's page-coords box via captureRegion (scroll-and-stitch). Throws a clear error on
// zero/many matches; never a silent viewport fallback.
async function captureElement(tabId, selector, format, quality, settleMs, run = newCaptureRun()) {
  const r = await runAutomation(tabId, 'rect', { target: selector });
  if (!r || !r.ok) {
    const err = new Error('element screenshot: ' + ((r && r.error) || ('could not resolve "' + selector + '"')));
    err.code = (r && r.matchCount > 1) ? 'AMBIGUOUS_SELECTOR' : 'NO_ELEMENT';
    throw err;
  }
  const box = r.page || {};
  if (!(box.w >= 1) || !(box.h >= 1)) {
    const err = new Error('element screenshot: "' + selector + '" has a zero-size box (display:none or not laid out)');
    err.code = 'NO_ELEMENT';
    throw err;
  }
  const out = await captureRegion(tabId, box, format, quality, settleMs, run);
  out.method = 'element';
  out.selector = selector;
  out.elementBox = { w: Math.round(box.w), h: Math.round(box.h) };
  return out;
}

// Tabs handlers
// ---- file:// open/navigate refusal -----------------------------------------
// A file:// open used to come back as a bare "Illegal URL", the browser's own words,
// which answer NONE of the three questions the agent then has: did a tab get created
// anyway, is this a setting I can change, and what does work instead? An earlier
// session had an agent spend five calls working around a local file that had ALREADY
// opened. Re-measured on Firefox 153 the tab is NOT created. Both observations are
// real, so neither outcome may be hard-coded: CHECK the tab list, then say what
// actually happened.
//
// The second half of the old message's damage was implying the whole capability is
// missing. It is not: READING an already-open file:// tab is a separate, user-grantable
// permission, and this defers to the existing getFileAccessState / FILE_ACCESS_DISABLED
// vocabulary for that half rather than inventing a second one.
//
// Best-effort by construction; an unanswerable tabs.query must never replace a real
// platform error with a worse one, so a failed probe simply omits the tab clause.
// Safari has no such switch: isAllowedFileSchemeAccess() is false and file:// pages cannot be
// scripted (see fileUrlRefusal below).

// The keystroke that opens a local file. macOS spells it Cmd+O; every other desktop OS
// keeps Ctrl+O. Best-effort like the rest of this block: a failed probe falls back to
// Ctrl+O rather than costing the caller the refusal text.
async function openFileShortcut() {
  try {
    const info = await browser.runtime.getPlatformInfo();
    if (info && info.os === 'mac') return 'Cmd+O';
  } catch (e) { /* unknown OS reads as the Windows/Linux shortcut */ }
  return 'Ctrl+O';
}

async function fileUrlRefusal(url, verb, rawMessage) {
  const wanted = String(url || '').split(/[?#]/)[0];
  if (!/^file:/i.test(wanted)) return null;
  let landed = null;
  try {
    const all = await queryTabs({});
    landed = (all || []).find(t => t.url && t.url.split(/[?#]/)[0] === wanted) || null;
  } catch (e) { /* best-effort */ }

  const shortcut = await openFileShortcut();
  let msg = 'the browser refused to ' + verb + ' ' + wanted + ': it rejected the URL itself ("' +
    String(rawMessage || 'Illegal URL') + '"). ';
  if (landed) {
    msg += 'A TAB IS NEVERTHELESS OPEN ON THAT FILE: tab ' + landed.id +
      (landed.title ? ' ("' + String(landed.title).slice(0, 60) + '")' : '') +
      ', the refusal was PARTIAL. Do not retry and do not work around it: read that tab ' +
      'directly (page_read / page_snapshot / page_act with tab_id=' + landed.id + '). ';
  } else {
    msg += 'NO tab was created and nothing was navigated; the tab you targeted is exactly ' +
      'where it was. Opening a local file is a browser platform rule, NOT a BrowserPlug setting ' +
      'and not the file-access permission: the user has to open it by hand (' + shortcut + ', or drag ' +
      'the file into the window). ';
  }

  // Reading an already-open file:// tab is not a switch the user can flip on Safari either:
  // extension.isAllowedFileSchemeAccess() is false (measured on 27.0.1), so page_read /
  // page_snapshot / page_act / page_eval do not work on it. Screenshots and the request log do.
  msg += 'Safari also gives web extensions no access to file:// pages, so even a tab the user ' +
    'opens that way cannot be read with page_read / page_snapshot / page_act / page_eval; ' +
    'page_screenshot and requests still work on it. To read a local file, serve it over ' +
    'http://localhost.';
  return msg;
}

async function handleTabsAction(id, action, data) {
  try {
    switch (action) {
      case 'tabs.list': {
        // All windows by default; pass currentWindow:true to scope.
        const tabs = await queryTabs(data.currentWindow ? { currentWindow: true } : {});
        let windows = [];
        try {
          windows = (await browser.windows.getAll({})).map(w => ({
            id: w.id, focused: w.focused, state: w.state, type: w.type,
            incognito: w.incognito, width: w.width, height: w.height
          }));
        } catch (e) { /* window info is best-effort */ }
        sendResponse(id, action, {
          tabs: tabs.map(tab => ({
            url: tab.url, id: tab.id, title: tab.title, active: tab.active,
            windowId: tab.windowId, pinned: tab.pinned, index: tab.index,
            status: tab.status, discarded: tab.discarded, hidden: tab.hidden,
            audible: tab.audible, muted: !!(tab.mutedInfo && tab.mutedInfo.muted),
            isInReaderMode: tab.isInReaderMode, lastAccessed: tabLastAccessedMs(tab),
            proxy: (TAB_PROXY.get(tab.id) || {}).endpoint
          })),
          windows: windows,
          lastFocusedWindowId: LAST_FOCUSED_WINDOW_ID,
          debug: {
            totalFound: tabs.length
          }
        });
        break;
      }

      case 'tabs.active':
        // lastFocusedWindow (not currentWindow); the exact query resolveTabId
        // uses, so this reports the tab page_* tools target when tab_id is omitted.
        const [activeTab] = await queryTabs({ active: true, lastFocusedWindow: true });
        sendResponse(id, action, { tab: activeTab });
        break;

      // Read back a tab's effective routing (proxied via which endpoint, or direct).
      case 'tabs.routing': {
        const rTabId = await resolveTabId(data);
        const cfg = TAB_PROXY.get(rTabId);
        sendResponse(id, action, cfg
          ? { tabId: rTabId, routed: true, isProxy: true, type: cfg.type, endpoint: cfg.endpoint, proxyDNS: cfg.proxyDNS }
          : { tabId: rTabId, routed: false, isProxy: false, type: 'direct' });
        break;
      }

      case 'tabs.create': {
        // Validate the proxy up front: a bad value must NOT create a tab that
        // then loads over the direct path (fail-closed).
        const proxyParsed = parseProxyEndpoint(data.proxy);
        if (!proxyParsed.ok) { sendError(id, 'INVALID_PROXY', proxyParsed.error); break; }
        const proxyInfo = proxyParsed.direct ? null : proxyParsed.info;
        // Safari has no proxy API (hasProxyPermission() is always false): a non-direct
        // proxy is refused with PROXY_UNSUPPORTED rather than opened on a direct path.
        if (proxyInfo && !(await hasProxyPermission())) {
          sendError(id, PROXY_UNSUPPORTED_CODE, PROXY_PERM_ERROR); break;
        }
        if (proxyInfo) ensureProxyListener();

        const createTabOptions = { active: data.active || false };
        if (data.windowId) createTabOptions.windowId = data.windowId;
        if (data.pinned !== undefined) createTabOptions.pinned = data.pinned;
        // With a proxy we open about:blank FIRST (no network), install routing for
        // the new tab, then navigate; otherwise the very first request could race
        // the proxy install and leak to the direct path.
        createTabOptions.url = proxyInfo ? 'about:blank' : data.url;

        const t0commit = Date.now();
        const newTab = await siteGuard(() => browser.tabs.create(createTabOptions), 'tabs.create');
        if (proxyInfo) {
          setTabProxy(newTab.id, proxyInfo);
          forgetOwnNavigation(newTab.id);
          if (data.url) await siteGuard(() => browser.tabs.update(newTab.id, { url: data.url }), 'tabs.update');
          newTab.proxy = proxyInfo.endpoint;
        }
        // Atomic open-and-load: await the commit so we never hand back a tab still
        // parked on about:blank with the URL "not applied yet". Bounded; a
        // hang/error is reported, not dressed up as success.
        if (data.url && data.url !== 'about:blank') {
          const c = await waitForCommit(newTab.id, t0commit, 8000, data.url).catch((e) => {
            if (e && e.code === 'SITE_ACCESS_DENIED') e.message += ' (The tab was opened as tab ' + newTab.id + ' and is still open.)';
            throw e;
          });
          if (c.url) newTab.url = c.url;
          if (c.title) newTab.title = c.title;
          if (!c.committed) noteOpenFailure(newTab, c, data.url, newTab.id, t0commit);
        }
        sendResponse(id, action, { tab: newTab });
        break;
      }

      case 'tabs.close':
        await browser.tabs.remove(data.tabId);
        sendResponse(id, action, { success: true });
        break;

      case 'tabs.switch': {
        const switchTabId = await resolveTabId(data);
        await browser.tabs.update(switchTabId, { active: true });
        // Also focus the tab's window (unless told not to): an active tab in an
        // unfocused window stays unpainted, which silently breaks perception.
        let focusedWindow = false;
        if (data.focusWindow !== false) {
          try {
            const t = await getTab(switchTabId);
            await browser.windows.update(t.windowId, { focused: true });
            focusedWindow = true;
          } catch (e) { /* best-effort */ }
        }
        sendResponse(id, action, { success: true, tabId: switchTabId, focusedWindow: focusedWindow });
        break;
      }

      case 'tabs.screenshot':
        try {
          await resolveTabId(data); // resolve active tab when omitted + stale-tab enrichment
          // A viewport tab of ours is not photographed as a page: the server shoots its frames and only
          // needs to hear that this is one. With a selector the shell itself is wanted.
          if (VPORTS && !data.selector && await viewportIsHarness(data.tabId)) {
            sendResponse(id, action, { harness: true });
            break;
          }
          const shot = await captureWithDeadline(data);
          // Paint-state probe: a tab in an unfocused/minimized window is not
          // laid out and captures as a blank image; say so instead of letting
          // the agent diagnose a healthy page as broken. Never OVERWRITE a
          // warning a capture path already attached (e.g. the privileged-page
          // full_page fallback).
          if (data.tabId != null && !shot.pageWarning) {
            try {
              const [state] = await boundedStep(newCaptureRun(), 'paint probe', execInTab(data.tabId, {
                code: '(function(){var b=document.body,r=b?b.getBoundingClientRect():null;' +
                      'var w=r?Math.round(r.width):0,h=r?Math.round(r.height):0;' +
                      'var hid=false;try{hid=b&&getComputedStyle(b).display==="none";}catch(e){}' +
                      'return {painted:(w>0&&h>0&&!hid),hiddenByCss:!!hid,focused:document.hasFocus(),' +
                      'vw:window.innerWidth,vh:window.innerHeight,dpr:window.devicePixelRatio||1};})()'
              }), CAPTURE_STEP_MS);
              // The viewport the picture was taken at (what a media query sees), unless the
              // capture path measured it already; a page that is not laid out has none.
              if (state && !shot.viewport && state.vw > 0 && state.vh > 0) {
                shot.viewport = { w: state.vw, h: state.vh, dpr: state.dpr };
              }
              if (state && !state.painted) {
                shot.pageWarning = state.hiddenByCss
                  ? 'Page content is hidden by CSS (display:none on body); the screenshot may be blank, but the DOM is intact.'
                  : 'Page is not laid out (its window is in the background), so this image is likely blank. ' +
                    'page_snapshot and page_read read the page without focus. Last resort for a ' +
                    'picture: tabs action="activate", then capture again; it brings the tab to the ' +
                    'front of the user\'s window.';
              }
            } catch (e) { /* privileged page or race; skip the probe */ }
          }
          // Last-resort blank detection: the probe above reads LAYOUT, but a
          // window can be laid out and still composite a blank frame (that is
          // how a background claude.ai tab once shipped an all-white capture
          // with no warning). Check the pixels themselves.
          if (!shot.pageWarning && shot.dataUrl) {
            try {
              const uniform = await imageIsUniform(shot.dataUrl);
              if (uniform) {
                shot.pageWarning = 'The captured image is a single uniform color (' + uniform + '); ' +
                  'likely a blank frame, not real page content. If its window is in the background, ' +
                  'page_snapshot and page_read read the page without focus. Last resort for a ' +
                  'picture: tabs action="activate", then capture again; it brings the tab to the ' +
                  'front of the user\'s window.';
              }
            } catch (e) { /* best-effort pixel probe */ }
          }
          sendResponse(id, action, shot);
        } catch (captureError) {
          sendError(id, captureError.code || 'CAPTURE_ERROR', `Failed to capture screenshot: ${captureError.message}`);
        }
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown tabs action: ${action}`);
    }
  } catch (error) {
    if (error.code) { sendError(id, error.code, error.message); return; }
    // A file:// open fails with the browser's own "Illegal URL", which says
    // nothing about whether a tab appeared anyway. Measure it before answering.
    const fileMsg = await fileUrlRefusal(data && data.url, 'open a tab on', error.message);
    if (fileMsg) sendError(id, 'FILE_URL_OPEN_REFUSED', fileMsg);
    else sendError(id, 'API_ERROR', `Tabs API error: ${error.message}`);
  }
}

// Helper function to get current tab URL
async function getCurrentTabUrl(tabId) {
  try {
    const tab = await getTab(tabId);
    return tab.url;
  } catch (error) {
    return "Unknown URL";
  }
}

// --- Page automation helpers (automation.js, shared byte for byte with the other trees) ----
// The toolkit is injected as a FILE by runAutomation, and its methods are invoked with a code
// string whose promise answers by message (execInTab).

// Minimal inline page-state probe shared by the content.read drivers (kept
// independent of automation.js so reads work even if that injection fails).
const PAGE_STATE_FN = `function __fxPageState(){
  var b=document.body, r=b?b.getBoundingClientRect():null;
  var w=r?Math.round(r.width):0, h=r?Math.round(r.height):0;
  var hid=false;
  try {
    var bcs=b?getComputedStyle(b):null, hcs=getComputedStyle(document.documentElement);
    hid=!!((bcs&&bcs.display==='none')||(hcs&&hcs.display==='none')||(bcs&&bcs.visibility==='hidden'));
  } catch(e){}
  return { focused:document.hasFocus(), visibility:document.visibilityState, bodyW:w, bodyH:h,
           hiddenByCss:hid, painted:(w>0&&h>0&&!hid), readyState:document.readyState };
}`;

// Inject with a few quick retries. During a navigation the target frame can be
// momentarily absent ("No window matching" / "Frame not found" / not-yet-injected)
// (transient). On final failure we surface the attempt count + a distinct
// INJECT_FAILED status, so a read failure reads as "retried N times", not a silent
// ~30s hang or an opaque one-shot error.
// A file:// tab is NOT a privileged page; content scripts can run there, but
// only while the per-extension local-file opt-in is granted (Firefox 153+ gates
// it; earlier versions grant it through the required <all_urls>). Without this
// branch that failure comes back wearing the generic injection wording, whose own
// suggested diagnosis ("the tab may be a privileged page") is simply WRONG for an
// ordinary local HTML file; and the agent concludes the capability is absent and
// builds a workaround for something that was one toggle away. Returns the
// specific message, or null when file access is on (or unknown), so the generic
// message still covers the genuinely-privileged and mid-navigation cases.
async function fileAccessInjectHint(tabId) {
  let url = '';
  try {
    const tab = await getTab(tabId);
    url = (tab && tab.url) || '';
  } catch (e) {
    return null;
  }
  if (!/^file:\/\//i.test(url)) return null;
  let state = null;
  try { state = await getFileAccessState(); } catch (e) { return null; }
  if (!state || state.can_read_files !== false) return null;
  return 'local file (file://) pages cannot be scripted in Safari: extension.isAllowedFileSchemeAccess() ' +
    'is false for Safari web extensions, so no content script could be injected into ' +
    url.split(/[?#]/)[0] + '. This is a Safari limit, not a setting BrowserPlug can ask for; ' +
    'page_screenshot and requests still work on such a tab. Serve the file over http://localhost ' +
    'to read it.';
}

// executeScript's refusal of a value the script returned, which only a change to the
// script can fix: a DOM node, a function or a window cannot be cloned out of the page.
const NON_CLONABLE_RE = /non-structured-clonable|could not be cloned|DataCloneError/i;

const TRANSIENT_RETRY_MS = 500;

// opts.deadline (epoch ms): one request's ceiling shared by several injections (runAutomation's
// file and call); every attempt gets only what is left of it. Without one, each attempt has the
// 25 s ceiling of its own.
async function executeScriptWithRetry(tabId, details, opts = {}) {
  const attempts = opts.attempts || 4;
  const delayMs = opts.delayMs || 150;
  let lastErr = null;
  let used = 0;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await execInTab(tabId, details,
        opts.deadline ? { timeoutMs: Math.max(1000, opts.deadline - Date.now()) } : {});
    } catch (e) {
      // SITE_ACCESS_PENDING / _DENIED: a retry would raise a second Safari prompt, and the
      // agent needs the instruction in them, not an "injection failed" wrapper around it.
      if (e && e.code) throw e;
      // The ceiling ran out on a page Safari lets us use (site-access.js marks it busy). Measured on
      // Safari 27.0.1 with a 40 s main-thread block: the retry waited for the page again and page_eval
      // answered at 39.7 s, and page_snapshot's two injections ran past the server's 30 s. The
      // busy error is the answer, as it is for page_read.
      if (e && e.busy) throw e;
      lastErr = e;
      const msg = String((e && e.message) || e);
      used = i;
      // Hard failures won't fix themselves; don't burn retries on them. A result that
      // cannot be cloned means the script already RAN: a retry would run it again.
      // Safari's own texts: "Tab not found." for a bad id, "does not have access to this
      // frame" for a page it will not script (the Safari start page, an extension page).
      if (/No tab with id|Invalid tab ID|Tab not found|does not have access to this frame|Missing host permission|Cannot access/i.test(msg)) break;
      if (NON_CLONABLE_RE.test(msg)) break;
      // A tab that is on its way (uncommitted, or committed a moment after Safari refused it) is
      // ready in about a second (measured), longer than the 150/300/450 ms of the other failures:
      // a transient error waits 500/1000/1500 ms (3 s in all) so an ordinary navigation race
      // cannot use up the retries.
      if (i < attempts) await new Promise(r => setTimeout(r, (e && e.transient ? TRANSIENT_RETRY_MS : delayMs) * i));
    }
  }
  const fileHint = await fileAccessInjectHint(tabId);
  if (fileHint) {
    const fe = new Error(fileHint);
    fe.code = 'FILE_ACCESS_DISABLED';
    throw fe;
  }
  const lastMsg = String((lastErr && lastErr.message) || lastErr);
  // A refused host permission is a permanent answer for this frame, never a navigation
  // race: the old "retry" text sent agents back to a call that cannot succeed.
  const tail = /Missing host permission|does not have access to this frame/i.test(lastMsg)
    ? '. The extension is not allowed into that frame (it is from an origin the extension cannot ' +
      'reach, or the tab may be a privileged page), so retrying cannot succeed. Target another ' +
      'frame_id (page_snapshot lists them) or the top document (omit frame_id). ' +
      '(page_screenshot / requests work on a privileged page; page_read / page_eval do not).'
    : '. The tab may have been navigating; retry; if it persists the tab may be a privileged page ' +
      '(page_screenshot / requests work there; page_read / page_eval do not).';
  const e = new Error('content script injection failed after ' + (used || attempts) + ' attempt(s): ' +
    lastMsg + tail);
  e.code = 'INJECT_FAILED';
  throw e;
}

// Inject the toolkit + a single invoke() call into the target tab/frame.
// Firefox resolves a Promise returned from executeScript, so async automation
// methods (wait_for / click / fill) come back in one round-trip.
// ---- snapshot ref staleness (documentId) ------------------------------------------
// A ref like "e5" is minted by snapshot into the toolkit's per-document map, and the
// toolkit dies with its document. After a navigation the ref is simply absent, and the
// failure came back as an ordinary "element not found" - byte-identical to the report for
// a button that was removed from a page that never navigated. The right next move differs
// completely between those two (re-snapshot, versus stop looking for that element), so
// collapsing them costs the agent the one fact it needed.
//
// documentId is what separates them; frameId cannot, because ids are reused and a
// navigation swaps the document underneath the same frameId. Record the document each
// snapshot was taken in, and compare ONLY when a ref-targeted call has already failed:
// the diagnosis costs nothing on the path where the click worked, the same rule the
// click-state confirmation follows.
const SNAPSHOT_DOCS = new Map();   // `${tabId}:${frameId}` -> documentId at snapshot time

// Only a real toolkit envelope counts. A transport-level failure carries no nodesAtStart
// and says nothing about API availability; treating it as "unsupported" would latch a
// false negative that survives until the background restarts.
function noteContentDocIdSupport(out) {
  if (out && typeof out === 'object' && out.nodesAtStart !== undefined) {
    CONTENT_DOC_ID_SUPPORT = !!out.docId;
  }
}

function snapshotDocKey(tabId, frameId) {
  return tabId + ':' + (frameId === undefined || frameId === null ? 0 : frameId);
}

function targetsARef(methodArgs) {
  return /^e\d+$/.test(String((methodArgs && methodArgs.target) || ''));
}

// Rewrite a failed ref lookup into a staleness report, but only when the document
// demonstrably changed. A missing docId on either side means UNKNOWN and leaves the
// original error alone; claiming staleness on a page that never navigated would send an
// agent re-snapshotting in a loop while the real problem went unnamed.
function annotateStaleRef(result, methodArgs, prevDocId) {
  if (!result || result.ok !== false || !targetsARef(methodArgs)) return result;
  if (!prevDocId || !result.docId || result.docId === prevDocId) return result;
  result.code = 'REFS_STALE';
  result.staleRef = String(methodArgs.target);
  // Keep the literal phrase "stale ref": it is the agent-facing contract for this
  // failure, and test_stale_element_ref_after_reload_is_named asserts
  // it. This message SHARPENS that contract (documentId proves the document changed, where
  // the older message inferred it) and must not quietly drop its wording.
  result.error = 'stale ref "' + result.staleRef + '": it was minted by page_snapshot in a ' +
    'document that no longer exists - the page navigated or reloaded since. Element refs do ' +
    'not survive a navigation. Re-run page_snapshot for fresh refs; a CSS selector or ' +
    'accessible-name target survives one.';
  return result;
}

function forgetSnapshotDocs(tabId) {
  const prefix = tabId + ':';
  for (const key of Array.from(SNAPSHOT_DOCS.keys())) {
    if (key.startsWith(prefix)) SNAPSHOT_DOCS.delete(key);
  }
}

// A self-contained expression that reads the current documentId from INSIDE an injected
// script. It is a string because the page_eval path builds code strings; it must never
// throw into the user's script, so every failure answers null (= unknown).
const DOC_ID_EXPR =
  '(function(){try{var r=(typeof browser!=="undefined"&&browser.runtime)||' +
  '(typeof chrome!=="undefined"&&chrome.runtime)||null;' +
  'return (r&&typeof r.getDocumentId==="function")?(r.getDocumentId(window)||null):null;}' +
  'catch(e){return null;}})()';

// The documentId of a frame, read from the background. webNavigation.getAllFrames carries it
// (measured on Safari 27); runtime.getDocumentId inside the page is the first choice and is not
// known to work there, so this is the fallback for the snapshot baseline and for page_eval's
// document-replaced check. null means unknown, never "changed".
async function documentIdForFrame(tabId, frameId) {
  try {
    const frames = await getFrames(tabId);
    const want = (frameId === undefined || frameId === null) ? 0 : frameId;
    const hit = (frames || []).find(f => f.frameId === want);
    return (hit && hit.documentId) || null;
  } catch (e) {
    return null;
  }
}

// Did the document change WHILE the script ran? Both ids must be known; one missing means
// unknown, and unknown must not be reported as a change. This is strictly sharper than the
// tab.status probe next to it: status catches an in-flight load, but a navigation that
// starts and finishes inside the eval's own window leaves status "complete" on both sides
// while the result describes a document that no longer exists.
function evalDocumentChanged(before, after) {
  return !!(before && after && before !== after);
}

// ---- page_eval wrapper ------------------------------------------------------------
// The code page_eval injects around the caller's script. A throw, a syntax error or a
// rejected promise in the caller's own code comes back as an envelope with `error`
// ("SyntaxError: return not in function") instead of rejecting executeScript. A rejection
// would read as an injection failure: executeScriptWithRetry would run the script again
// on every attempt and then report "the tab may have been navigating; retry", sending
// the agent after a navigation that never happened.
const EVAL_ERROR_FN =
  'function(e){var n=e&&e.name,m=e&&e.message;' +
  'm=(m===undefined||m===null)?String(e):String(m);' +
  'return (n&&m.indexOf(String(n))!==0)?String(n)+": "+m:m;}';

// The main world has no wrappedJSObject on Safari. What reaches it: an inline <script>
// the isolated wrapper adds to the page (allowed by most pages, blocked by a strict
// script-src, where it neither runs nor throws), which hands its answer back in a DOM event
// whose detail is a STRING (a string crosses the worlds unchanged, measured). The script
// first dispatches an acknowledgement synchronously, so a blocked inline script is told
// apart from one that is merely still running a promise. A page that allows the inline
// script but not eval answers with its EvalError. Both are EVAL_UNAVAILABLE, naming the
// cause; world="isolated" runs under the page CSP's blind spot and still works.
const MAIN_EVAL_BLOCKED =
  'main-world eval is not possible on this page: its Content-Security-Policy blocks the ' +
  'inline script Safari needs for it. Use world="isolated" (the default), which runs ' +
  'under any CSP and reads the DOM, and return the page values you need from there; ' +
  'page globals set by the page\'s own scripts are not visible to it.';

function mainEvalPageSource(script, tok) {
  return '(function(tok){' +
    'var dispatch=EventTarget.prototype.dispatchEvent,CE=CustomEvent,d=document;' +
    'function emit(n,detail){dispatch.call(d,new CE(n,{detail:detail}));}' +
    'emit("__bpa"+tok,"1");' +
    'function text(e){var n=e&&e.name,m=e&&e.message;m=(m===undefined||m===null)?String(e):String(m);' +
    'return (n&&m.indexOf(String(n))!==0)?String(n)+": "+m:m;}' +
    'function fail(e){var t=text(e);' +
    'emit("__bpr"+tok,JSON.stringify({err:t,blocked:/EvalError|unsafe-eval|trusted-types|Content Security Policy/i.test(t)}));}' +
    'var c;' +
    'try{c=(0,eval)(' + JSON.stringify(script) + ');}catch(e){fail(e);return;}' +
    'Promise.resolve(c).then(function(v){' +
    '  var out;' +
    '  if(v===undefined)out=null;else{try{out=JSON.parse(JSON.stringify(v));}catch(e){out=String(v);}}' +
    '  emit("__bpr"+tok,JSON.stringify({value:out}));' +
    '},fail);' +
    '})(' + JSON.stringify(tok) + ');';
}

function evalWrapperCode(script, world) {
  if (world === 'main') {
    // This wrapper runs in the ISOLATED world, so browser.runtime is reachable and the
    // document identity is captured here, as in the isolated branch.
    const tok = 'm' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    return '(function(){' +
      'var __d0 = ' + DOC_ID_EXPR + ';' +
      'var __errText = ' + EVAL_ERROR_FN + ';' +
      'return new Promise(function(resolve){' +
      '  var tok = ' + JSON.stringify(tok) + ', acked = false;' +
      '  document.addEventListener("__bpa" + tok, function(){ acked = true; }, { once: true });' +
      '  document.addEventListener("__bpr" + tok, function(ev){' +
      '    var o; try { o = JSON.parse(ev.detail); } catch (e) { resolve({ error: "unreadable answer from the page" }); return; }' +
      '    if (o.err !== undefined) { resolve(o.blocked ? { unavailable: true, error: ' + JSON.stringify(MAIN_EVAL_BLOCKED) + ' + " (" + o.err + ")" } : { error: o.err }); return; }' +
      '    resolve({ readyState: document.readyState, docId: __d0, docIdAfter: ' + DOC_ID_EXPR + ', result: o.value });' +
      '  }, { once: true });' +
      '  try {' +
      '    var el = document.createElement("script");' +
      '    el.textContent = ' + JSON.stringify(mainEvalPageSource(script, tok)) + ';' +
      '    (document.head || document.documentElement).appendChild(el);' +
      '    el.remove();' +
      // require-trusted-types-for 'script' makes the assignment above throw a TypeError ("This
      // document requires 'TrustedScript' assignment"). That is the page's CSP refusing the route
      // into its main world, the same answer as a blocked inline script, not an error of the
      // agent's script.
      '  } catch (e) {' +
      '    var t = __errText(e);' +
      '    resolve(/TrustedScript|Trusted ?Types|trusted-types/i.test(t)' +
      '      ? { unavailable: true, error: ' + JSON.stringify(MAIN_EVAL_BLOCKED) + ' + " (" + t + ")" }' +
      '      : { error: t });' +
      '    return;' +
      '  }' +
      // The acknowledgement is dispatched synchronously by the inline script: not seen
      // means it never ran.
      '  if (!acked) resolve({ unavailable: true, error: ' + JSON.stringify(MAIN_EVAL_BLOCKED) + ' });' +
      '});' +
      '})()';
  }
  // Isolated world: capture document.readyState ATOMICALLY with the eval (same
  // synchronous tick). An eval issued right after a reload (wait="none") can land in a
  // document whose DOM is still parsing and truthfully return half-state (empty title,
  // missing nodes); a separate probe would race the document swap and miss it.
  // Indirect eval keeps the script's own semantics: global scope (var persistence across
  // calls) and completion-value result.
  return '(function(){' +
    'var __d0 = ' + DOC_ID_EXPR + ';' +
    'var __errText = ' + EVAL_ERROR_FN + ';' +
    'var __fail = function(e){ return { __browserplugEval: 1, error: __errText(e) }; };' +
    'var completion;' +
    'try { completion = (0, eval)(' + JSON.stringify(script) + '); }' +
    'catch (e) { return __fail(e); }' +
    'return Promise.resolve(completion).then(function(v){' +
    '  return { __browserplugEval: 1, value: v === undefined ? null : v, ' +
    'readyState: document.readyState, docId: __d0, docIdAfter: ' + DOC_ID_EXPR + ' };' +
    '}, __fail);' +
    '})()';
}

// page_eval's answer when executeScript refuses the script's result (NON_CLONABLE_RE).
const NON_CLONABLE_HELP = 'the value the script returned cannot be sent back from the page ' +
  '(a DOM element, a function or a window cannot be). Return plain data instead: a string, ' +
  'number, array or object, for example el.outerHTML or el.textContent rather than el.';

// ---- wait predicates are compiled here, never eval'd by the toolkit -----------------
// A `wait` step's predicate is the agent's JavaScript expression. The toolkit used to
// eval() it in the page, which store review cannot tell apart from an extension evaluating
// strings it did not write. The evaluation moves into the executeScript code string, beside
// the invoke() call it belongs to and in the same place page_eval's wrapper keeps its own
// (0, eval): the isolated world's global scope, so a predicate sees what page_eval
// world="isolated" sees (the DOM, not the page's own globals). The toolkit receives a
// function, `predicateFn`, and applies its policy when it calls it; a predicate that
// does not parse throws a SyntaxError from inside that call, which the toolkit tells
// apart from a run-time throw. (Inlining the expression bare would fail the whole
// injection instead, and the error's name does not survive the way back, so the parse
// failure could not be told from a transport failure.)
function compiledArgs(methodArgs) {
  const json = JSON.stringify(methodArgs || {});
  if (!methodArgs || typeof methodArgs.predicate !== 'string') return json;
  return 'Object.assign(' + json + ', {predicateFn: function () { return (0, eval)(' +
    JSON.stringify(methodArgs.predicate) + '); }})';
}

// A file injected with tabs.executeScript that THROWS while it loads comes back [null], the same
// answer as a file that loaded fine (automation.js ends in an IIFE with no value), so a toolkit
// that never defined itself surfaces much later as "no result from injected automation".
// After an empty answer this asks the page whether the global the file should have defined is
// there. A document replaced under the call is the ordinary cause of an empty answer (a click
// that navigated) and is left to the callers that read it; only a document that was NOT
// replaced and lacks the global gets a structured injection error naming the file.
// deadline (optional, epoch ms): the caller's request ceiling; a page busy past it is the answer.
async function checkInjectedGlobal(tabId, frame, file, expr, sentAt, deadline) {
  if (await actNavCommittedSince(tabId, sentAt, ACT_LOST_NAV_GRACE_MS)) return;
  let defined = true;
  try {
    const r = await execInTab(tabId, Object.assign({ code: 'typeof ' + expr }, frame),
      deadline ? { timeoutMs: Math.max(1000, deadline - Date.now()) } : {});
    defined = !(r && r[0] === 'undefined');
  } catch (e) {
    if (isSiteAccessError(e) || (deadline && e && e.busy)) throw e;
    return;   // cannot ask: do not blame the file
  }
  if (!defined) {
    const err = new Error(file + ' was injected into the tab but did not define ' + expr + ': it threw while ' +
      'loading (Safari hides a throw inside an injected file, so this is the only sign of it), and the ' +
      'page cannot be read or driven by BrowserPlug right now. Reload the extension; if it persists the ' +
      'page itself may be interfering.');
    err.code = 'INJECT_FAILED';
    throw err;
  }
}

async function runAutomation(tabId, method, methodArgs, frameId) {
  const env = { readClosedRoots: await readClosedRoots() };
  const frame = (frameId !== undefined && frameId !== null) ? { frameId } : {};
  // 1. Make sure the toolkit is there: automation.js guards against a second load, so this
  // is a cheap re-injection. It goes in as a file, not a string, so it is not read and
  // shipped through the message layer on every call. The file and the call share one ceiling.
  const deadline = Date.now() + SITE.REQUEST_CEILING_MS;
  await executeScriptWithRetry(tabId, Object.assign({ file: 'automation.js' }, frame), { deadline });
  // 2. Invoke. A document swapped between the two injections runs this without the toolkit
  // and answers null, the answer a page torn down mid-step gives; runActStepWithDeadline
  // reads the dispatch stamp against the tab's commits to tell the two apart.
  const code = 'window.__browserplugAuto ? window.__browserplugAuto.invoke(' +
    JSON.stringify(method) + ', ' + compiledArgs(methodArgs) + ', ' + JSON.stringify(env) + ') : null;';
  const details = Object.assign({ code: code }, frame);
  const key = snapshotDocKey(tabId, frameId);
  const prevDocId = SNAPSHOT_DOCS.get(key);
  { const nav = TAB_NAV.get(tabId) || {}; nav.invokeSentAt = Date.now(); TAB_NAV.set(tabId, nav); }
  const invokeSentAt = Date.now();
  const results = await executeScriptWithRetry(tabId, details, { deadline });
  if (!(results && results.length > 0 && results[0])) {
    await checkInjectedGlobal(tabId, frame, 'automation.js', 'window.__browserplugAuto', invokeSentAt, deadline);
  }
  const out = (results && results.length > 0 && results[0])
    ? results[0]
    : { ok: false, error: 'no result from injected automation' };
  // A snapshot re-bases the record; anything else is a candidate for the staleness
  // diagnosis. The baseline is NOT updated on failure, so every stale ref in a batch
  // gets the same clear answer until a fresh snapshot replaces it.
  noteContentDocIdSupport(out);
  // The envelope carries a docId only where runtime.getDocumentId works inside the page; the
  // background's own reading is the fallback. Both branches stay lazy: a snapshot arms the
  // baseline, and only an already-failed ref lookup pays for the diagnosis.
  if (method === 'snapshot') {
    const docId = (out && out.docId) || await documentIdForFrame(tabId, frameId);
    if (docId) SNAPSHOT_DOCS.set(key, docId);
  } else if (out && out.ok === false && prevDocId && targetsARef(methodArgs) && !actInjectionEmpty(out)) {
    // An empty answer is a call whose document was replaced under it (a click that
    // navigated): the ref lookup never failed, and runActStepWithDeadline reports the
    // navigation only while the answer stays the empty one.
    if (!out.docId) out.docId = await documentIdForFrame(tabId, frameId);
    annotateStaleRef(out, methodArgs, prevDocId);
  }
  return out;
}
// ---- end automation invoke path ----------------------------------------------------
// Slice anchor. refstale.test.mjs takes everything from the staleness header down to here
// so it can drive the real runAutomation, not just the helpers it calls. That distinction
// is the point: the helpers were green while the ARMING code around them was untested,
// which is exactly how the StreamFilter capture path stayed dead through 343 passing JS
// tests. Invariant E checks this anchor in BOTH trees.

// ---- content.read window + diagnostics --------------------------------------
// Two failures, one code path.
//
// The slice was never clamped. page_read(offset=3500) on a 149-char page
// answered `[markdown] chars 3500-3500 of 149 (no content extracted; try
// format="text" or a scope selector)`: the response ALREADY knew the length, still
// rendered a range starting past its own stated end, and then blamed the format. An
// out-of-range offset now returns the FINAL window and SAYS it did, and maxChars<=0
// is a LENGTH PROBE; sizing a document before reading it costs no body.
//
// A 290-char read of a live-chat modal on a page of 400 product cards and a
// 7-char read of a genuinely 7-char page were byte-identical in the response. So
// every read now carries the DOCUMENT's own measurements alongside the extraction;
// element count and visible-text length, and the server flags the discrepancy
// instead of returning a near-empty result as a clean success.
//
// Lifted OUT of the switch so it stays testable: this arming glue (the probe flag,
// the clamp, the metrics threading) is exactly the shape that has gone silently dead
// in this codebase before while every helper it called stayed green.
//
// The in-page halves cannot be ONE shared source string across the trees: chromium's
// scripting.executeScript takes a FUNCTION, and an MV3 ISOLATED-world script is bound
// by the extension CSP, which forbids 'unsafe-eval'; so new Function(sharedSrc)
// throws there. Duplication is forced; the twin JS tests are the compensating control.

// Extracted chars below which a read is "thin" and worth the extra document probes.
const READ_THIN_CHARS = 1000;

// Clamp semantics, exactly:
//   offset >= totalChars (and both > 0) -> return the FINAL window, flagged.
//   offset === totalChars DOES clamp. A legitimate paginator never asks for it (the
//     server only offers `continue with offset=end` while end < total), so this
//     cannot break paging; and the "exactly at the end" case is the one an agent
//     reaches by guessing, which is precisely when an empty window misleads.
//   totalChars === 0 -> NO clamp. There is no tail to return, and the empty-read
//     diagnosis owns that case; clamping would invent an offset for a page that has
//     no content at all.
const READ_WINDOW_FN = `function __fxReadWindow(content, offset, maxChars, probe){
  var total = content.length;
  var out = { totalChars: total, offset: offset, content: '' };
  if (probe) { out.probe = true; out.offset = 0; return out; }
  var eff = offset;
  if (offset > 0 && total > 0 && offset >= total) {
    eff = Math.max(0, total - maxChars);
    out.offsetClamped = true;
    out.requestedOffset = offset;
  }
  out.offset = eff;
  out.content = content.slice(eff, eff + maxChars);
  return out;
}`;

// What the DOCUMENT holds, as opposed to what the extraction returned. nodes and
// bodyChars ride every read (~40 bytes); the three expensive fields only ride a thin
// or probe read, so a healthy read is as cheap as it was. Every probe is try/caught:
// a measurement must never be able to fail the read it is measuring.
const DOC_METRICS_FN = `function __fxDocMetrics(bodyText, wantDetail){
  var m = { nodes: 0, bodyChars: 0 };
  try { m.nodes = document.getElementsByTagName('*').length; } catch(e){}
  var t = bodyText;
  if (t === null || t === undefined) {
    try { t = (document.body && document.body.innerText) || ''; } catch(e){ t = ''; }
  }
  m.bodyChars = t.length;
  if (wantDetail) {
    try { m.iframes = document.getElementsByTagName('iframe').length; } catch(e){}
    try { m.dialogs = document.querySelectorAll('[aria-modal="true"],dialog[open]').length; } catch(e){}
    m.sample = t.replace(/\\s+/g, ' ').trim().slice(0, 300);
  }
  return m;
}`;

// maxChars <= 0 means LENGTH PROBE, not "give me the default". undefined/null keeps
// the 20000 default, so protocol-level callers are untouched; 1..49 still floors at
// 50. That makes the parameter non-monotone at the boundary on purpose: 0 is a mode
// flag, not the bottom of a range.
function readWindowParams(data) {
  const rawMax = data.maxChars;
  const probeOnly = rawMax !== undefined && rawMax !== null && Number(rawMax) <= 0;
  const maxChars = probeOnly ? 0 : Math.max(50, Number(rawMax) > 0 ? Number(rawMax) : 20000);
  return { probeOnly: probeOnly, maxChars: maxChars, offset: Math.max(0, Number(data.offset) || 0) };
}

// The extraction cache. A markdown read of a long article spends about 2 s in Defuddle,
// and paging through it used to extract the whole document again for every offset. The
// cache lives in the page's extension sandbox for the life of the document; an entry is
// keyed by format, scope and URL (each frame has its own sandbox) and any DOM mutation, a
// stylesheet load, a resize or READ_CACHE_TTL_MS drops it. A page that changed is
// extracted again, live, never served from the old copy; when the new length differs from
// the last extraction under the key, the read carries contentChanged, so an agent paging
// with offsets learns the text under them moved.
//
// Nothing watches the page while an extraction runs. Defuddle rewrites srcset on the live
// page's images, and an observer still attached for an older entry (another key, or one
// past the TTL) would take those writes for a page change and drop the entry being made.
// pause() first hands the records already queued to the handler, so a change that landed
// before the read still drops what it invalidates.
//
// One kind of mutation spares some entries: a childList record that only adds or removes
// inert scripts (__fxScriptChurn) keeps the whole-page markdown entries (scriptBlind) and
// drops the rest. Other extensions and tag managers append such scripts long after load.
// The rule is narrow because scripts do reach the output: html includes them, innerText
// follows the page's CSS, and a scope selector can match one. Defuddle reads script text
// (JSON-LD metadata, math/* scripts, MathJax and KaTeX detection, React's $RC streaming
// calls, site extractors' inline data), looks scripts up by id, type and src, counts
// elements by class for the author, and walks the elements around the first h1 before it
// removes scripts. Check that list again when vendor/defuddle.js changes.
//
// An inert script (__fxInertScript) is external, empty and executable, carries no
// attribute Defuddle selects on and is not MathJax or KaTeX. Outside head it must end its
// parent, so it never comes between two elements: Defuddle looks at the elements just
// before and after a heading. The helpers capture window and document because the
// observer and listeners call back after the driver returns.
//
// A MutationObserver on the document does not see inside shadow roots, so the cache also
// observes every root it can find when it starts watching (open ones, and closed ones
// through openOrClosedShadowRoot, which Firefox gives an extension). The properties are read
// through the prototype's accessors and a root is accepted only when it is a document
// fragment, because a page can name a form's control openOrClosedShadowRoot. A root attached
// after that raises no mutation on the document: it is noticed on the next hit, which
// walks the roots again and counts a changed set as a changed page. That walk costs one
// pass over the document per hit, bounded like the toolkit's (automation.js): 10 levels of
// nesting, 1000 roots, 100000 elements scanned. A root past one of those is not watched,
// and the read says which limit it hit (shadowLimits, worded by response_hints.py).
//
// Bump rev when the object's methods change: a read then replaces the object an older
// build left in the same world.
const READ_CACHE_TTL_MS = 120000;
const READ_CACHE_MAX_CHARS = 2000000;
const READ_CACHE_FN = `function __fxReadCache(closed){
  var w = window, d = document, c = w.__browserplugReadCache;
  closed = closed === true;
  if (c && c.doc === d) {
    if (c.rev === 3 && c.closed === closed) return c;
    try { c.drop(); } catch (e) {}
  }
  c = { doc: d, rev: 3, closed: closed, entries: {}, totals: {}, watching: false, roots: null, limits: [] };
  c.unwatch = function(){
    c.watching = false;
    c.roots = null;
    c.limits = [];
    try { c.obs.disconnect(); } catch (e) {}
    w.removeEventListener('resize', c.drop);
    d.removeEventListener('load', c.onLoad, true);
  };
  c.drop = function(){
    c.entries = {};
    if (c.watching) c.unwatch();
  };
  c.onLoad = function(ev){ var t = ev && ev.target; if (t && t.tagName === 'LINK') c.drop(); };
  c.onMutations = function(recs){
    for (var i = 0; i < recs.length; i++) if (!__fxScriptChurn(recs[i], d)) { c.drop(); return; }
    for (var k in c.entries) if (!c.entries[k].scriptBlind) delete c.entries[k];
  };
  c.shadowRoots = function(){
    var out = [], scanned = 0, deep = 0, many = 0, spent = false;
    (function walk(scope, depth){
      var els;
      try { els = scope.querySelectorAll('*'); } catch (e) { return; }
      for (var i = 0; i < els.length; i++) {
        if (scanned >= 100000) { spent = true; return; }
        scanned++;
        var r = __fxShadowRoot(els[i], c.closed);
        if (!r) continue;
        if (depth >= 10) { deep++; continue; }
        if (out.length >= 1000) { many++; continue; }
        out.push(r);
        walk(r, depth + 1);
      }
    })(d, 0);
    c.limits = [];
    if (deep) c.limits.push({ limit: 'depth', cap: 10, count: deep });
    if (many) c.limits.push({ limit: 'roots', cap: 1000, count: many });
    if (spent) c.limits.push({ limit: 'scan', cap: 100000 });
    return out;
  };
  c.shadowMoved = function(){
    var rs = c.shadowRoots();
    if (!c.roots || rs.length !== c.roots.size) return true;
    for (var i = 0; i < rs.length; i++) if (!c.roots.has(rs[i])) return true;
    return false;
  };
  c.watch = function(){
    if (c.watching) return;
    try {
      var opts = { subtree: true, childList: true, attributes: true, characterData: true };
      c.obs = c.obs || new MutationObserver(c.onMutations);
      c.obs.observe(d, opts);
      c.roots = new Set();
      var rs = c.shadowRoots();
      for (var i = 0; i < rs.length; i++) { c.roots.add(rs[i]); c.obs.observe(rs[i], opts); }
      w.addEventListener('resize', c.drop);
      d.addEventListener('load', c.onLoad, true);
      c.watching = true;
    } catch (e) { c.entries = {}; }
  };
  c.pause = function(){
    if (!c.watching) return;
    var queued = [];
    try { queued = c.obs.takeRecords(); } catch (e) {}
    c.unwatch();
    if (queued.length) c.onMutations(queued);
  };
  c.resume = function(){ if (Object.keys(c.entries).length) c.watch(); };
  w.__browserplugReadCache = c;
  return c;
}
function __fxNative(name, proto){
  for (var p = proto; p; p = Object.getPrototypeOf(p)) {
    var x = Object.getOwnPropertyDescriptor(p, name);
    if (x) return x.get || null;
  }
  return null;
}
var __fxShadowHosts = ' article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span ';
function __fxShadowRoot(el, allowClosed){
  try {
    var g = __fxShadowRoot.g;
    if (!g) g = __fxShadowRoot.g = {
      closed: __fxNative('openOrClosedShadowRoot', Element.prototype),
      open: __fxNative('shadowRoot', Element.prototype),
      type: __fxNative('nodeType', Node.prototype),
      name: __fxNative('localName', Element.prototype),
      prop: 'openOrClosedShadowRoot' in Element.prototype,
      // Safari (as Chrome): the closed root comes from browser.dom, which the isolated world
      // has (measured in tabs.executeScript code on 27.0.1); Element.prototype has no such property.
      dom: (function () { try {
        var a = (typeof browser !== 'undefined' && browser.dom) || (typeof chrome !== 'undefined' && chrome.dom) || null;
        return a && typeof a.openOrClosedShadowRoot === 'function' ? a : null;
      } catch (e) { return null; } })()
    };
    // only an element an author root can be attached to is asked (a custom element, or one
    // of the built-ins on the HTML list): the other call can only answer no
    var n = g.name ? g.name.call(el) : '';
    if (!n || (n.indexOf('-') < 1 && __fxShadowHosts.indexOf(' ' + n + ' ') < 0)) return null;
    var isRoot = function (x) { return !!x && !!g.type && g.type.call(x) === 11 && typeof x.querySelectorAll === 'function'; };
    var r = g.open ? g.open.call(el) : null;
    if (!isRoot(r)) {
      r = null;
      // a closed root only when the user has allowed it (closed-roots.js)
      if (allowClosed) {
        if (g.closed) r = g.closed.call(el);
        else if (g.prop) r = el.openOrClosedShadowRoot;
        else if (g.dom) r = g.dom.openOrClosedShadowRoot(el);
      }
    }
    return isRoot(r) ? r : null;
  } catch (e) { return null; }
}
function __fxInertScript(n){
  if (!n || n.nodeName !== 'SCRIPT' || n.firstChild) return false;
  var ok = ['src', 'type', 'async', 'defer', 'crossorigin', 'integrity', 'nonce', 'referrerpolicy',
            'charset', 'nomodule', 'fetchpriority', 'blocking'];
  for (var i = 0; i < n.attributes.length; i++) if (ok.indexOf(n.attributes[i].name) < 0) return false;
  var src = n.getAttribute('src') || '', type = (n.getAttribute('type') || '').trim().toLowerCase();
  if (!src || /mathjax|katex/i.test(src)) return false;
  return !type || type === 'module' || /^(text|application)\\/(x-)?(java|ecma)script$/.test(type);
}
function __fxScriptChurn(rec, d){
  if (rec.type !== 'childList') return false;
  var p = rec.target, i;
  if (p !== d.head && p !== d.body && p !== d.documentElement) return false;
  if (p !== d.head) for (var s = rec.nextSibling; s; s = s.nextSibling) if (s.nodeType === 1) return false;
  for (i = 0; i < rec.addedNodes.length; i++) if (!__fxInertScript(rec.addedNodes[i])) return false;
  for (i = 0; i < rec.removedNodes.length; i++) if (!__fxInertScript(rec.removedNodes[i])) return false;
  return true;
}
function __fxCacheGet(c, key){
  var e = c.entries[key];
  if (e && Date.now() - e.at < ${READ_CACHE_TTL_MS}) {
    if (c.watching && c.shadowMoved()) { c.drop(); return null; }
    return e;
  }
  delete c.entries[key];
  return null;
}
function __fxCachePut(c, key, entry){
  var prev = c.totals[key];
  c.totals[key] = entry.content.length;
  if (entry.content.length <= ${READ_CACHE_MAX_CHARS}) {
    entry.at = Date.now();
    c.entries[key] = entry;
    c.watch();
  }
  return (prev !== undefined && prev !== entry.content.length) ? { previousTotal: prev } : undefined;
}`;

async function runContentRead(readTabId, data) {
  const format = data.format || 'markdown';
  const p = readWindowParams(data);
  const N = p.offset, M = p.maxChars, PROBE = p.probeOnly ? 'true' : 'false';
  const details = {};
  if (data.frameId !== undefined && data.frameId !== null) details.frameId = data.frameId;
  const cacheKey = JSON.stringify(format + '|' + (data.scope ? String(data.scope) : '') + '|');
  // One 25 s ceiling for the whole read (measured on Safari 27.0.1: a 15 MB page answered the first
  // driver, then the second injection ran its own 25 s, and page_read failed at 30 s).
  const deadline = Date.now() + SITE.REQUEST_CEILING_MS;
  const left = () => ({ timeoutMs: Math.max(1000, deadline - Date.now()) });
  const closedRoots = await readClosedRoots();
  const CLOSED = closedRoots ? 'true' : 'false';

  if (format === 'markdown') {
    // One injection when the page already has Defuddle (or a cached extraction): the driver
    // answers needsDefuddle instead of a read when it has neither, and only then is the
    // bundle injected, as a file, and the driver run again without that exit.
    const run = async (needLib) => {
      const [res] = await execInTab(readTabId,
        Object.assign({}, details, { code: markdownDriver(needLib) }), left());
      return res;
    };
    let r = await run(true);
    if (r && r.needsDefuddle) {
      const injectedAt = Date.now();
      await execInTab(readTabId,
        Object.assign({}, details, { file: 'vendor/defuddle.js' }), left());
      // A throw while the bundle loads is [null], like a clean load. The read goes on without
      // it (the driver falls back to plain text) but the file is named as the reason.
      let defuddleError = null;
      try {
        await checkInjectedGlobal(readTabId, details, 'vendor/defuddle.js', 'Defuddle', injectedAt, deadline);
      } catch (e) {
        if (isSiteAccessError(e) || (e && e.busy)) throw e;
        defuddleError = e;
      }
      r = await run(false);
      if (defuddleError && r && r.ok !== false) r.fallback = 'defuddle failed: ' + defuddleError.message;
    }
    return r || { ok: false, error: 'no result from read driver' };
  }

  function markdownDriver(needLib) {
    // A probe still RUNS Defuddle: what it saves is context, not CPU; the length
    // has to be the length of the very extraction the next call would return.
    return '(function(){' + PAGE_STATE_FN + READ_WINDOW_FN + DOC_METRICS_FN + READ_CACHE_FN +
      'try {' +
      // Defuddle treats a contentSelector that matches NOTHING as "no selector"
      // and falls back to whole-document extraction; so an unresolvable scope
      // would silently return the ENTIRE page presented as the scope. Refuse it,
      // exactly as the text/html branch below does. (Same rule as page_act/
      // page_snapshot: a scope that was ASKED FOR never widens to the document.)
      (data.scope
        ? '  var __fxScope = ' + JSON.stringify(String(data.scope)) + ';' +
          '  var __fxHit = null;' +
          '  try { __fxHit = document.querySelector(__fxScope); }' +
          '  catch (e) { return { ok: false, error: "invalid CSS selector for scope: " + __fxScope + "; " + (e && e.message || e), pageState: __fxPageState() }; }' +
          '  if (!__fxHit) { return { ok: false, error: "scope selector matched nothing: " + __fxScope + "; the page was NOT read whole instead; re-run page_snapshot to find the current container, or drop scope to read the page.", pageState: __fxPageState() }; }'
        : '') +
      '  var __fxC = __fxReadCache(' + CLOSED + '), __fxKey = ' + cacheKey + ' + location.href;' +
      '  var r = __fxCacheGet(__fxC, __fxKey), cached = !!r, changed;' +
      '  if (!r) {' +
      (needLib ? '    if (typeof Defuddle === "undefined") return { needsDefuddle: true };' : '') +
      // useAsync:false keeps Defuddle's async extractors off: they fetch() third-party
      // APIs (some with credentials) from inside the user's logged-in page. parse() is
      // synchronous today; the flag still holds if this ever moves to parseAsync(), and
      // resume() would then have to wait for it.
      '    var opts = { url: location.href, markdown: true, useAsync: false };' +
      (data.scope ? '    opts.contentSelector = ' + JSON.stringify(data.scope) + ';' : '') +
      '    __fxC.pause();' +
      '    try { var d = new Defuddle(document, opts).parse(); } finally { __fxC.resume(); }' +
      '    r = { content: d.content || "", title: d.title, site: d.site, author: d.author,' +
      '          published: d.published, wordCount: d.wordCount, scriptBlind: ' + !data.scope + ' };' +
      '    changed = __fxCachePut(__fxC, __fxKey, r);' +
      '  }' +
      '  var content = r.content;' +
      '  var w = __fxReadWindow(content, ' + N + ', ' + M + ', ' + PROBE + ');' +
      '  var m = __fxDocMetrics(null, ' + PROBE + ' || w.totalChars < ' + READ_THIN_CHARS + ');' +
      '  return { ok: true, format: "markdown", url: location.href, title: r.title || document.title,' +
      '           site: r.site || undefined, author: r.author || undefined, published: r.published || undefined,' +
      '           wordCount: r.wordCount || undefined, totalChars: w.totalChars, content: w.content,' +
      '           offset: w.offset, requestedOffset: w.requestedOffset, offsetClamped: w.offsetClamped,' +
      '           probe: w.probe, docMetrics: m, pageState: __fxPageState(),' +
      '           cached: cached || undefined, contentChanged: changed,' +
      '           shadowLimits: __fxC.limits.length ? __fxC.limits : undefined };' +
      '} catch (e) {' +
      // The Defuddle-failure fallback is the branch a CSP or a bundle crash lands
      // on, so it needs the clamp and the metrics just as much; and it gets
      // bodyChars for free, having already computed the text.
      '  var t = (document.body && document.body.innerText) || "";' +
      '  var w2 = __fxReadWindow(t, ' + N + ', ' + M + ', ' + PROBE + ');' +
      '  var m2 = __fxDocMetrics(t, ' + PROBE + ' || w2.totalChars < ' + READ_THIN_CHARS + ');' +
      '  return { ok: true, format: "text", fallback: "defuddle failed: " + String(e && e.message || e),' +
      '           url: location.href, title: document.title, totalChars: w2.totalChars, content: w2.content,' +
      '           offset: w2.offset, requestedOffset: w2.requestedOffset, offsetClamped: w2.offsetClamped,' +
      '           probe: w2.probe, docMetrics: m2, pageState: __fxPageState() };' +
      '}' +
      '})()';
  }

  const scopeExpr = data.scope
    ? 'document.querySelector(' + JSON.stringify(data.scope) + ')'
    : (format === 'html' ? 'document.documentElement' : 'document.body');
  const contentExpr = format === 'html' ? 'el.outerHTML' : '(el.innerText || "")';
  // Reuse the string we already have as bodyChars ONLY when it really is the body's
  // own text: with a scope it is a subtree's, and with html it is markup.
  const bodyTextExpr = (format === 'text' && !data.scope) ? 'content' : 'null';
  const driver = '(function(){' + PAGE_STATE_FN + READ_WINDOW_FN + DOC_METRICS_FN + READ_CACHE_FN +
    'var el = ' + scopeExpr + ';' +
    'if (!el) return { ok: false, error: "scope selector matched nothing: " + ' + JSON.stringify(data.scope || '') + ', pageState: __fxPageState() };' +
    'var __fxC = __fxReadCache(' + CLOSED + '), __fxKey = ' + cacheKey + ' + location.href;' +
    'var hit = __fxCacheGet(__fxC, __fxKey), cached = !!hit, changed;' +
    'if (!hit) {' +
    '  __fxC.pause();' +
    '  try { hit = { content: ' + contentExpr + ' }; } finally { __fxC.resume(); }' +
    '  changed = __fxCachePut(__fxC, __fxKey, hit);' +
    '}' +
    'var content = hit.content;' +
    'var w = __fxReadWindow(content, ' + N + ', ' + M + ', ' + PROBE + ');' +
    'var m = __fxDocMetrics(' + bodyTextExpr + ', ' + PROBE + ' || w.totalChars < ' + READ_THIN_CHARS + ');' +
    'return { ok: true, format: ' + JSON.stringify(format) + ', url: location.href, title: document.title,' +
    '         totalChars: w.totalChars, content: w.content, offset: w.offset,' +
    '         requestedOffset: w.requestedOffset, offsetClamped: w.offsetClamped, probe: w.probe,' +
    '         docMetrics: m, pageState: __fxPageState(), cached: cached || undefined,' +
    '         contentChanged: changed, shadowLimits: __fxC.limits.length ? __fxC.limits : undefined };' +
    '})()';
  const [r] = await execInTab(readTabId, Object.assign({}, details, { code: driver }), left());
  return r || { ok: false, error: 'no result from read driver' };
}

// ---- content.act step deadline ----------------------------------------------
// A click that navigates can leave tabs.executeScript's promise UNRESOLVED; the
// document the toolkit was injected into is torn down mid-call, so nothing ever
// comes back. Without a deadline the whole batch then blows through the SERVER's
// request budget and the agent gets a bare "Request timed out after 22.1 seconds":
// indistinguishable from "nothing happened", when in fact the click may well have
// worked (a lazy "load more" that landed a beat late), or navigated; once, to the
// WRONG page entirely. So every step races a deadline, and a step that overruns it
// still reports what the tab looks like NOW: url/title, whether a navigation
// committed since the step began, and the network/console digest. The batch always
// answers; "timed out" stops meaning "no state change".
const ACT_STEP_TIMEOUT_MS = 12000;   // per non-wait step, unless the step names its own
const ACT_MIN_STEP_MS = 1200;        // below this there is no point starting a step
const ACT_TIMED_OUT = { __actTimedOut: true };

// The after-measure's quiescence poll. waitForSettle ends on NETWORK quiet, and
// a "load more" that appends via a plain setTimeout fires no request at all; so the
// settle can end several hundred ms before the rows land, and a number read there is
// the number from BEFORE the click did its work. Poll until two consecutive readings
// agree, bounded, and never inside the last ACT_MEASURE_MIN_BUDGET_MS of the batch:
// the measurement must never be what blows the budget.
const ACT_MEASURE_QUIET_MS = 200;
const ACT_MEASURE_MAX_MS = 1500;
const ACT_MEASURE_MIN_BUDGET_MS = 2000;

// Budget for one step: its own timeout_ms (or the default), never more than what
// is left of the whole-batch deadline the server handed down.
function actStepBudget(deadlineAt, requestedMs) {
  const asked = Number(requestedMs);
  let budget = (isFinite(asked) && asked > 0) ? asked : ACT_STEP_TIMEOUT_MS;
  if (deadlineAt !== null && deadlineAt !== undefined) {
    budget = Math.min(budget, deadlineAt - Date.now());
  }
  return budget;
}

// actWait honours its own timeout, but it must not honour it PAST the batch
// deadline; a 60s wait inside a 20s budget would starve the report.
function actClampWait(step, deadlineAt) {
  if (deadlineAt === null || deadlineAt === undefined) return step;
  const requested = Number(step.timeout_ms || step.timeoutMs || 10000);
  const remaining = deadlineAt - Date.now();
  if (!(remaining < requested)) return step;
  const clamped = Object.assign({}, step);
  clamped.timeout_ms = Math.max(1000, remaining);
  delete clamped.timeoutMs;
  return clamped;
}

async function actTimeoutReport(tabId, t0, budgetMs, ctx) {
  const kind = (ctx && ctx.kind) || 'step';
  const out = {
    ok: false,
    timedOut: true,
    actionTimedOut: true,
    elapsedMs: Date.now() - t0,
    requestedTimeoutMs: Math.round(budgetMs)
  };
  let tab = null;
  try { tab = await getTab(tabId); } catch (e) { out.tabClosed = true; }
  if (tab) {
    out.urlAfter = tab.url;
    out.titleAfter = tab.title;
    out.tabStatus = tab.status;
  }
  const nav = TAB_NAV.get(tabId) || {};
  out.navigated = !!(nav.lastCommitted && nav.lastCommitted > t0 - 100);
  if (ctx && ctx.urlBefore != null) {
    out.urlBefore = ctx.urlBefore;
    out.urlChanged = !!(tab && tab.url !== ctx.urlBefore);
  }
  const net = netDigestSince(tabId, t0);
  if (net.requests > 0) out.network = net;
  // Through ctx for the same reason as ctx.measure below. A page stuck enough to overrun
  // the step will not answer either; consoleFlushTimedOut then says so.
  if (ctx && typeof ctx.flushConsole === 'function') {
    let flushed = 'timeout';
    try { flushed = await ctx.flushConsole(); } catch (e) { flushed = 'timeout'; }
    if (flushed === 'timeout') out.consoleFlushTimedOut = true;
  }
  const cons = consoleErrorsSince(tabId, t0);
  if (cons.errors > 0) out.consoleErrors = cons;

  // "timed out" must not also mean "and I have no idea whether it worked".
  // Reached through ctx, NEVER by calling the page directly: the twin suites stub this
  // function with no runAutomation in scope, and a report that can throw is no report.
  if (ctx && typeof ctx.measure === 'function' && typeof ctx.nodesBefore === 'number') {
    let after = null;
    try { after = await ctx.measure(); } catch (e) { after = null; }
    if (after && typeof after.nodes === 'number') {
      out.nodesBefore = ctx.nodesBefore;
      out.nodesAfter = after.nodes;
      out.nodeDelta = after.nodes - ctx.nodesBefore;
      const zipped = actZipCounts(ctx.countsBefore, after.counts);
      if (zipped) out.counts = zipped;
    } else {
      out.nodeProbeFailed = true;
    }
  }

  let verdict;
  if (out.tabClosed) {
    verdict = 'The tab was closed while the step was running.';
  } else if (out.navigated || out.urlChanged) {
    verdict = 'The page DID navigate while it ran (now at ' + (out.urlAfter || '?') +
      (out.titleAfter ? ' - "' + String(out.titleAfter).slice(0, 80) + '"' : '') +
      '), so the action almost certainly took effect: re-read the page rather than retrying blindly, ' +
      'and CHECK WHERE YOU LANDED - a timed-out click can commit a navigation you did not intend.';
  } else if (typeof out.nodeDelta === 'number' && out.nodeDelta !== 0) {
    verdict = 'No navigation, but the page changed by ' + out.nodeDelta +
      ' element node(s) while it ran, so the action DID take effect. Re-read the page ' +
      'rather than retrying - a retry would apply it twice.';
  } else if (net.requests > 0) {
    verdict = 'No navigation, but ' + net.requests + ' network request(s) started while it ran, so it ' +
      'may still have taken effect (a lazy "load more" often lands just after the settle window). ' +
      'Re-read the page before retrying.';
  } else {
    verdict = 'No navigation and no network activity was observed, so it probably had no effect - ' +
      'retrying is reasonable.';
    if (typeof out.nodeDelta === 'number') {
      verdict += ' The DOM did not grow or shrink either (0 element nodes).';
    }
  }
  if (ctx && ctx.reportLost && out.tabClosed) {
    // The step answered, so it did not time out; the tab then closed under the report.
    // The closed tab is the whole story: no "replaced" text and no timeout flags (the
    // server would print TIMED OUT for a step that did not time out).
    delete out.timedOut;
    delete out.actionTimedOut;
    out.error = 'the ' + kind + ' step did not finish: ' + verdict;
  } else if (ctx && ctx.reportLost) {
    out.reportLost = true;
    out.error = 'the ' + kind + ' step answered with nothing: the page it ran in was ' +
      'replaced before it could report. ' + verdict;
  } else {
    out.error = 'the ' + kind + ' step did not report back within ' +
      (Math.round(budgetMs / 100) / 10) + 's. ' + verdict;
  }
  return out;
}

// Chrome 159 resolves the injection of a click that navigates with [{result: null}],
// about 2 s after the commit; Chrome 157 leaves it pending (the deadline path above).
// The toolkit always answers with an object, so null or undefined, or the "no result
// from injected automation" stand-in for an empty array, is no answer at all.
// Only a CROSS-DOCUMENT commit (lastDocCommitted) lets such an answer stand for "the page
// was replaced": a pushState or hash change keeps the document, so the toolkit was never
// torn down and the empty answer is a plain failure.
// One cross-document commit must still not count: a document swapped BETWEEN chromium's two
// injections (toolkit, then invoke). The invoke then runs in a fresh world without the
// toolkit, throws, and Chrome reports it as the same null. The InjectionResult's documentId
// cannot tell the cases apart (Canary 159 reports the NEW document's id on the null of a
// navigating click too), so runAutomation stamps nav.invokeSentAt at dispatch and a commit
// that predates it means the step never ran. Gecko stamps nothing, so only the commit rule
// applies there.
const ACT_LOST_NAV_GRACE_MS = 600;   // commit event may trail the resolution
function actInjectionEmpty(outcome) {
  if (outcome === null || outcome === undefined) return true;
  return outcome.ok === false && outcome.error === 'no result from injected automation';
}

// Did a top-frame cross-document commit land for this tab since `since`? Polls briefly,
// never longer than `graceMs` (what is left of the step's budget): the empty resolution
// can beat the webNavigation event to the background.
async function actNavCommittedSince(tabId, since, graceMs) {
  const grace = (typeof graceMs === 'number') ? Math.min(ACT_LOST_NAV_GRACE_MS, graceMs)
    : ACT_LOST_NAV_GRACE_MS;
  const deadline = Date.now() + Math.max(0, grace);
  for (;;) {
    const nav = TAB_NAV.get(tabId) || {};
    if (nav.lastDocCommitted && nav.lastDocCommitted > since - 100) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise(function (r) { setTimeout(r, Math.min(50, left)); });
  }
}

// True when the latest cross-document commit landed no later than the moment the step's
// invoke was dispatched: the document was already replaced, so nothing ran in the page the
// step targeted. A stamp from an earlier step (before `since`) says nothing about this one.
function actSwappedBeforeInvoke(tabId, since) {
  const nav = TAB_NAV.get(tabId) || {};
  return typeof nav.invokeSentAt === 'number' && nav.invokeSentAt >= since &&
    typeof nav.lastDocCommitted === 'number' && nav.lastDocCommitted <= nav.invokeSentAt;
}

// Race one step against its budget. The step's own promise is NOT cancellable
// (there is no such thing for executeScript), so it is left to settle on its own
// with its rejection swallowed; a late failure belongs to a call nobody is
// waiting for any more.
async function runActStepWithDeadline(tabId, run, budgetMs, t0, ctx) {
  const started = Date.now();
  let timer = null;
  const guard = new Promise(function (resolve) {
    timer = setTimeout(function () { resolve(ACT_TIMED_OUT); }, Math.max(500, budgetMs));
  });
  let outcome;
  try {
    const running = run();
    if (running && typeof running.catch === 'function') running.catch(function () { /* orphaned */ });
    outcome = await Promise.race([running, guard]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (outcome !== ACT_TIMED_OUT) {
    if (!actInjectionEmpty(outcome)) return outcome;
    // Answered with nothing. A top-frame cross-document commit since the step began means
    // the page was replaced under it: report it as the deadline path does. Without one the
    // empty answer stays what it was, a failure. The grace poll stays inside the step's
    // budget, so it can never be what overruns it.
    const left = started + Math.max(500, budgetMs) - Date.now();
    if (!(await actNavCommittedSince(tabId, started, left))) return outcome;
    if (actSwappedBeforeInvoke(tabId, started)) {
      return {
        ok: false,
        error: 'the page was replaced before the ' + ((ctx && ctx.kind) || 'step') +
          ' step could run (a navigation committed between the toolkit injection and the ' +
          'call), so nothing was done in it. Read the new page and re-issue the step if it ' +
          'is still wanted.'
      };
    }
    return await actTimeoutReport(tabId, started, budgetMs,
                                  Object.assign({}, ctx, { reportLost: true }));
  }
  return await actTimeoutReport(tabId, t0, budgetMs, ctx);
}

// Batched interaction steps, orchestrated HERE (not in-page) so a step that triggers
// navigation doesn't strand the rest of the sequence, and waits always evaluate
// against the current document. Each state-changing step gets a network/console
// outcome digest. Lifted OUT of the switch on purpose: the arming glue (budget
// threading, notRunSteps, the urlBefore capture) is exactly the kind of code that
// has gone silently dead in this codebase before while every helper it calls stayed
// green, so it needs to be sliceable and unit-testable in its own right.
const ACT_METHOD_BY_KIND = {
  click: 'click', fill: 'fill', type: 'fill', select: 'select', check: 'fill',
  press: 'press', hover: 'hover', scroll: 'scroll',
  tap: 'tap', drag: 'drag', swipe: 'swipe', pinch: 'pinch'
};

// "OK: 1/1 steps completed" answers "did the mechanism run", which is never the
// question; 64 of 101 page_act calls in the corpus were followed by a probe whose only
// purpose was to discover what the action had done. So each step now reports a QUANTITY.
// The split of responsibility is forced by the injection boundary: the PAGE can only say
// "how many elements are here right now", it cannot pair a before with an after across
// two injections. The pairing and the TIMING live here.
//
// One measurement of what the agent said it cares about. Best-effort by construction; a
// privileged page, a mid-navigation document or a torn-down frame must cost the step
// NOTHING, so every failure is a null and the step simply carries no delta. A measurement
// must never be able to fail a step.
async function actMeasure(tabId, want, frameId) {
  try {
    const args = {};
    if (want && want.count) args.count = want.count;
    if (want && want.within !== undefined && want.within !== null) args.within = want.within;
    if (want && want.watch) {
      // inspect scopes COUNTS by args.within but resolves each WATCH entry on its own
      // args, so the scope has to be pushed down per entry; exactly as the after-watch
      // call does. Without it a scoped step's before/after watch rows would describe
      // elements from two different panels.
      args.watch = (want.within === undefined || want.within === null) ? want.watch
        : (Array.isArray(want.watch) ? want.watch : [want.watch]).map(function (w) {
            return typeof w === 'string' ? { target: w, within: want.within }
              : Object.assign({ within: want.within }, w);
          });
    }
    const r = await runAutomation(tabId, 'inspect', args, frameId);
    if (!r || typeof r !== 'object') return null;
    if (typeof r.nodesAtEnd !== 'number' && !r.counts) return null;
    return { nodes: r.nodesAtEnd, counts: r.counts, watched: r.watched };
  } catch (e) {
    return null;
  }
}

function actCountsSame(a, b) {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].count !== b[i].count) return false;
  }
  return true;
}

// Poll until two consecutive readings agree, and say plainly when they never did: a
// lower bound the agent KNOWS is a lower bound beats a confident wrong exact.
function actMeasureMoved(before, after) {
  if (!before || !after) return true;
  if (typeof before.nodes === 'number' && typeof after.nodes === 'number' &&
      before.nodes !== after.nodes) return true;
  return !actCountsSame(before.counts, after.counts);
}

async function actMeasureSettled(tabId, want, frameId, deadlineAt, baseline) {
  let last = await actMeasure(tabId, want, frameId);
  if (!last) return { measure: null, settled: false };
  const until = Date.now() + ACT_MEASURE_MAX_MS;
  let ranOut = true;
  let quiet = false;
  while (Date.now() < until) {
    if (deadlineAt !== null && deadlineAt !== undefined &&
        deadlineAt - Date.now() < ACT_MEASURE_MIN_BUDGET_MS) { ranOut = false; break; }
    await new Promise(r => setTimeout(r, ACT_MEASURE_QUIET_MS));
    const next = await actMeasure(tabId, want, frameId);
    if (!next) { ranOut = false; break; }
    quiet = next.nodes === last.nodes && actCountsSame(next.counts, last.counts);
    last = next;
    // Two equal samples prove the page is STABLE, not that the effect has landed yet.
    // Stopping on them while the page still matches the PRE-step baseline is how a click
    // whose rows arrive 900ms later gets reported as "+0, settled"; a confident wrong
    // answer, and the very defect the step delta exists to remove. So a page that has
    // not moved is watched for the whole window; only one that already MOVED may stop
    // early.
    if (quiet && actMeasureMoved(baseline, last)) return { measure: last, settled: true };
  }
  // Out of window. Settled ONLY if the last two readings agreed: a page that never stopped
  // moving (a carousel, a ticker) has given a LOWER BOUND, not an answer, and must say so.
  // A page that sat still for the whole window genuinely did not change; also an answer.
  return { measure: last, settled: ranOut && quiet };
}

// Pair the two readings BY SELECTOR STRING, never by index: two lists built from the
// same input array cannot drift today, but the records extractor's own bug was exactly
// an index zip that was safe until it wasn't.
function actZipCounts(beforeCounts, afterCounts) {
  if (!afterCounts) return undefined;
  const prior = new Map();
  (beforeCounts || []).forEach(function (c) { prior.set(c.selector, c); });
  return afterCounts.map(function (c) {
    const out = { selector: c.selector };
    const b = prior.get(c.selector);
    if (b && typeof b.count === 'number') out.before = b.count;
    if (typeof c.count === 'number') out.after = c.count;
    if (c.error) out.error = c.error;
    else if (b && b.error) out.error = b.error;
    if (typeof out.before === 'number' && typeof out.after === 'number') {
      out.delta = out.after - out.before;
    }
    return out;
  });
}

// The three outcomes that have to be distinguishable, as ONE token. "matched nothing" is
// already ok:false upstream; this classifies what happened once something DID match.
// 'rerendered' is the case domChanged could never express: the same rows replaced, no
// content gained; which on a listing page reads identically to a successful load-more.
function actEffect(res) {
  if (res.urlChanged || res.dialogOpened || res.expandedChanged || res.navigated) return 'changed';
  if (res.counts && res.counts.some(function (c) {
    return typeof c.delta === 'number' && c.delta !== 0;
  })) return 'changed';
  if (typeof res.nodeDelta === 'number') {
    if (res.nodeDelta !== 0) return 'changed';
    if (res.nodesAdded > 0 || res.nodesRemoved > 0) return 'rerendered';
    return 'none';
  }
  if (res.domChanged) return 'changed';
  return 'unmeasured';
}

async function runActSteps(actTabId, data, frameId) {
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const results = [];
  let allOk = true;
  // The server hands down the budget it will itself wait for, so this loop can
  // always answer BEFORE that budget expires. Absent (an older server), the per-step
  // defaults still bound every step.
  const askedBudget = Number(data.budgetMs);
  const batchDeadline = (isFinite(askedBudget) && askedBudget > 0)
    ? Date.now() + askedBudget : null;
  let batchTimedOut = false;
  const notRunSteps = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] || {};
    const kind = step.action || 'click';
    const t0 = Date.now();
    const stepBudget = actStepBudget(batchDeadline, step.timeout_ms || step.timeoutMs);
    if (batchDeadline !== null && stepBudget < ACT_MIN_STEP_MS) {
      // Out of budget: say which steps never ran rather than starting one we
      // cannot wait for (which would come back as a bare transport timeout).
      for (let j = i; j < steps.length; j++) {
        notRunSteps.push({ step: j, stepAction: (steps[j] || {}).action || 'click' });
      }
      batchTimedOut = true;
      allOk = false;
      break;
    }
    let urlBefore = null;
    try { urlBefore = (await getTab(actTabId)).url; } catch (e) { /* best-effort */ }
    // Only `count`/`watch` need a BEFORE reading of their own. A plain step does
    // not, because its own automation result already carries nodesAtStart; so the extra
    // injection is paid only by the steps that asked for it.
    const measureWant = (step.count || step.watch)
      ? { count: step.count, watch: step.watch, within: step.within } : null;
    let beforeMeasure = null;
    if (measureWant) beforeMeasure = await actMeasure(actTabId, measureWant, frameId);
    // Capped by what is left of the batch, so the flush is never what overruns it.
    const flushConsole = () => flushConsoleCapture(actTabId,
      actStepBudget(batchDeadline, CONSOLE_FLUSH_TIMEOUT_MS));
    let res;
    try {
      if (kind === 'wait') {
        const clamped = actClampWait(step, batchDeadline);
        res = await actWait(actTabId, clamped, frameId);
        if (clamped !== step && res && res.ok === false) res.timeoutClampedToMs = clamped.timeout_ms;
      } else if (ACT_METHOD_BY_KIND[kind]) {
        res = await runActStepWithDeadline(
          actTabId,
          () => runAutomation(actTabId, ACT_METHOD_BY_KIND[kind], step, frameId),
          stepBudget, t0, {
            kind: kind,
            urlBefore: urlBefore,
            nodesBefore: beforeMeasure ? beforeMeasure.nodes : undefined,
            countsBefore: beforeMeasure ? beforeMeasure.counts : undefined,
            measure: () => actMeasure(actTabId, measureWant || {}, frameId),
            flushConsole: flushConsole
          });
      } else {
        res = { ok: false, error: 'unknown step action: ' + kind + ' (use click|fill|select|check|press|hover|scroll|wait|tap|drag|swipe|pinch)' };
      }
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    res = res || { ok: false, error: 'no result' };
    // Post-action observation: clicks get a brief settle window so the
    // digest reflects the requests/navigation the click triggered.
    if (res.ok && (kind === 'click' || kind === 'tap' || step.settle_ms != null)) {
      const settleMs = step.settle_ms != null ? step.settle_ms : 600;
      if (settleMs > 0) {
        const settle = await waitForSettle(actTabId, {
          timeoutMs: settleMs + 1500, quietMs: Math.min(settleMs, 500), sinceTs: t0
        });
        res.settled = settle.settled;
        if (settle.url) res.urlAfter = settle.url;
        if (settle.navCommitted) res.navigated = true;
      }
    }
    if (res.ok && ACT_METHOD_BY_KIND[kind]) {
      const net = netDigestSince(actTabId, t0);
      if (net.requests > 0) res.network = net;
      // An error the step's own handler raised is still in the tab's batch at this point.
      if ((await flushConsole()) === 'timeout') res.consoleFlushTimedOut = true;
      const cons = consoleErrorsSince(actTabId, t0);
      if (cons.errors > 0) res.consoleErrors = cons;
    }
    // What did this step actually CHANGE? Measured AFTER the settle window,
    // because that is where a lazy "load more" lands. A `wait` step is excluded unless
    // it named a count of its own: it has already polled the page to a known state, and
    // charging it two more injections to re-learn that would be pure latency.
    if (res.ok !== false && (ACT_METHOD_BY_KIND[kind] || measureWant)) {
      const nodesBefore = (beforeMeasure && typeof beforeMeasure.nodes === 'number')
        ? beforeMeasure.nodes
        : (typeof res.nodesAtStart === 'number' ? res.nodesAtStart : undefined);
      const m = await actMeasureSettled(actTabId, measureWant || {}, frameId, batchDeadline,
                                        beforeMeasure);
      if (m.measure) {
        if (typeof nodesBefore === 'number' && typeof m.measure.nodes === 'number') {
          res.nodesBefore = nodesBefore;
          res.nodesAfter = m.measure.nodes;
          res.nodeDelta = m.measure.nodes - nodesBefore;
        }
        const zipped = actZipCounts(beforeMeasure ? beforeMeasure.counts : null, m.measure.counts);
        if (zipped) res.counts = zipped;
        res.measureSettled = m.settled;
      } else if (measureWant || kind === 'click' || kind === 'tap') {
        res.measureFailed = true;
      }
      if (beforeMeasure && beforeMeasure.watched && beforeMeasure.watched.length) {
        res.watchedBefore = beforeMeasure.watched;
      }
      res.effect = actEffect(res);
    }
    // Plumbing, not contract: the raw carriers stay off the wire.
    delete res.nodesAtStart;
    delete res.nodesAtEnd;
    if (step.watch && res.ok !== false) {
      try {
        // inspect resolves each watch target on its OWN args, so the step's
        // `within` has to be pushed down into every entry; otherwise a scoped
        // step reports panel 1's state after acting on panel 2. An entry that
        // carries its own `within` keeps it.
        const watch = step.within == null ? step.watch
          : (Array.isArray(step.watch) ? step.watch : [step.watch]).map(w =>
              typeof w === 'string'
                ? { target: w, within: step.within }
                : Object.assign({ within: step.within }, w));
        const w = await runAutomation(actTabId, 'inspect', { watch: watch }, frameId);
        if (w && w.watched) res.watched = w.watched;
      } catch (e) { /* best-effort */ }
    }
    res.step = i;
    res.stepAction = kind;
    results.push(res);
    if (res.ok === false && !step.continue_on_error) { allOk = false; break; }
    if (res.ok === false) allOk = false;
  }
  return {
    ok: allOk,
    completedSteps: results.filter(r => r.ok !== false).length,
    totalSteps: steps.length,
    batchTimedOut: batchTimedOut || undefined,
    notRunSteps: notRunSteps.length ? notRunSteps : undefined,
    results: results
  };
}

// Content handlers
async function handleContentAction(id, action, data) {
  try {
    switch (action) {
      case 'content.execute_script':
        try {
          // One ceiling for the whole call, counted from here: the tab checks below can wait on a busy
          // page too (measured on Safari 27.0.1: ~10 s of them on a 40 s main-thread block, then the
          // injection's own 25 s, so page_eval answered at 35.5 s).
          const evalDeadline = Date.now() + SITE.REQUEST_CEILING_MS;
          const execTabId = await resolveTabId(data, { requireContent: true });
          const execDetails = { code: evalWrapperCode(data.script, data.world) };
          if (data.frameId !== undefined && data.frameId !== null) execDetails.frameId = data.frameId;
          else if (data.allFrames) execDetails.allFrames = true;
          // Mid-navigation, the injection binds to Firefox's TRANSIENT
          // placeholder document (right URL, readyState "complete", but empty;
          // no title, no body), so the document's own readyState cannot expose
          // the problem. tab.status can: it reads "loading" for the whole
          // in-flight window. Check on both sides of the eval and flag if
          // either saw a load in progress.
          let tabLoadingBefore = false;
          try { tabLoadingBefore = (await getTab(execTabId)).status === 'loading'; } catch (e) {}
          // The document's identity read from here too, because runtime.getDocumentId inside
          // the page is not known to work on Safari; an id the page reports wins.
          // Skipped without all-sites access: getAllFrames is a tab call, and the injection that
          // follows is the one that should raise (and report) the prompt.
          const docBeforeOob = (data.allFrames || SITE.state() !== 'all') ? null
            : await documentIdForFrame(execTabId, data.frameId);
          let executeResults;
          try {
            executeResults = await executeScriptWithRetry(execTabId, execDetails, { deadline: evalDeadline });
          } catch (injectErr) {
            if (NON_CLONABLE_RE.test(String((injectErr && injectErr.message) || injectErr))) {
              sendError(id, 'SCRIPT_ERROR', NON_CLONABLE_HELP);
              break;
            }
            throw injectErr;
          }
          // The caller's own code threw: report its error, which no retry would change.
          const first = executeResults && executeResults.length > 0 ? executeResults[0] : null;
          if (!data.allFrames && first && typeof first === 'object' && first.__browserplugEval &&
              first.error !== undefined) {
            sendError(id, 'SCRIPT_ERROR', String(first.error));
            break;
          }
          let tabLoadingAfter = false;
          try { tabLoadingAfter = (await getTab(execTabId)).status === 'loading'; } catch (e) {}
          let docReadyState = null;
          let evalDocBefore = null;
          let evalDocAfter = null;
          const unwrapEval = (r) => {
            if (r && typeof r === 'object' && r.__browserplugEval) {
              if (!docReadyState) docReadyState = r.readyState;
              if (!evalDocBefore) evalDocBefore = r.docId || null;
              if (!evalDocAfter) evalDocAfter = r.docIdAfter || null;
              return r.value;
            }
            return r;
          };
          // executeScript returns an array of results (one per injected frame)
          let result = data.allFrames
            ? (executeResults || []).map(unwrapEval)
            : unwrapEval(executeResults && executeResults.length > 0 ? executeResults[0] : null);
          if (data.world === 'main' && result && typeof result === 'object' && !data.allFrames) {
            if (result.error) {
              // EVAL_UNAVAILABLE: the page's CSP leaves no route into the main world (as
              // the chromium tree's switch-off does); anything else is the script's own.
              sendError(id, result.unavailable ? 'EVAL_UNAVAILABLE' : 'SCRIPT_ERROR', result.error);
              break;
            }
            if (result.readyState && !docReadyState) docReadyState = result.readyState;
            // The main-world envelope carries its own document identity (captured in the
            // isolated wrapper around the page-compartment eval), so world="main" gets the
            // same mid-eval replacement check as world="isolated".
            if (!evalDocBefore) evalDocBefore = result.docId || null;
            if (!evalDocAfter) evalDocAfter = result.docIdAfter || null;
            result = result.result;
          }
          sendResponse(id, action, {
            result: result,
            url: await getCurrentTabUrl(execTabId),
            readyState: docReadyState || undefined,
            tabLoading: (tabLoadingBefore || tabLoadingAfter) || undefined,
            // The document was REPLACED while the script ran, so the value describes a
            // page that is already gone. Omitted (not false) when either id is unknown.
            documentChanged: evalDocumentChanged(
              evalDocBefore || docBeforeOob,
              evalDocAfter || (docBeforeOob ? await documentIdForFrame(execTabId, data.frameId) : null)) || undefined
          });
        } catch (scriptError) {
          sendError(id, scriptError.code || 'SCRIPT_ERROR', `Script execution failed: ${scriptError.message}`);
        }
        break;

      case 'content.read': {
        // Unified page reading: markdown (defuddle main-content extraction),
        // text (innerText), html (outerHTML). Injection-based (executeScript),
        // NOT content-script messaging; so it cannot hit "Receiving end does
        // not exist" and works on tabs loaded before the extension.
        const readTabId = await resolveTabId(data, { requireContent: true });
        try {
          sendResponse(id, action, await runContentRead(readTabId, data));
        } catch (readErr) {
          // content.read injects directly (not through executeScriptWithRetry), so
          // it needs its own file:// diagnosis or it reports the raw platform error.
          const fileHint = await fileAccessInjectHint(readTabId);
          if (fileHint) sendError(id, 'FILE_ACCESS_DISABLED', fileHint);
          else sendError(id, readErr.code || 'SCRIPT_ERROR', `page read failed: ${readErr.message}`);
        }
        break;
      }

      case 'content.act': {
        const actTabId = await resolveTabId(data, { requireContent: true });
        // On a viewport tab a call with no frame_id runs in every viewport frame.
        // The server sends expectHarness when it believes this tab is a viewport tab; if it is not
        // ours any more, nothing is done in it (with a frame_id this checks, without one the mirror
        // checks once its turn in the queue has come).
        const hasFrame = data.frameId !== undefined && data.frameId !== null;
        if (data.expectHarness === true && VPORTS && hasFrame) await viewportExpectHarness(actTabId);
        const mirrored = !hasFrame && VPORTS ? await viewportMirrorAct(actTabId, data) : null;
        sendResponse(id, action, mirrored || await runActSteps(actTabId, data, data.frameId));
        break;
      }

      case 'content.snapshot':
      case 'content.page_state': {
        const method = action.split('.')[1]; // snapshot|page_state
        try {
          const autoTabId = await resolveTabId(data, { requireContent: true });
          const result = await runAutomation(autoTabId, method, data, data.frameId);
          sendResponse(id, action, result || { ok: false, error: 'no result' });
        } catch (autoErr) {
          sendError(id, autoErr.code || 'AUTOMATION_ERROR', `page ${method} failed: ${autoErr.message}`);
        }
        break;
      }

      case 'content.frames': {
        try {
          // tab_id is optional on every page_* tool, so it is optional here too.
          // Without this, getAllFrames({tabId: undefined}) THREW, the error was
          // swallowed by the caller's try/except, and page_snapshot() silently
          // listed no iframes at all on its most common call path (no tab_id);
          // while its docstring promised them.
          const framesTabId = await resolveTabId(data);
          const frames = await getFrames(framesTabId);
          sendResponse(id, action, {
            frames: (frames || []).map(f => ({
              frameId: f.frameId,
              parentFrameId: f.parentFrameId,
              url: f.url,
              errorOccurred: f.errorOccurred || false
            }))
          });
        } catch (framesErr) {
          if (framesErr.code) sendError(id, framesErr.code, framesErr.message);   // SITE_ACCESS_*
          else sendError(id, 'API_ERROR', `Could not list frames: ${framesErr.message} (requires webNavigation permission)`);
        }
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown content action: ${action}`);
    }
  } catch (error) {
    // Preserve recoverable codes (STALE_TAB / CONTENT_UNREACHABLE) and pass
    // their already-actionable message through verbatim; no generic prefix.
    if (error.code) {
      sendError(id, error.code, error.message, error.details || {});
    } else {
      sendError(id, 'API_ERROR', `Content API error: ${error.message}`);
    }
  }
}

// Navigation handlers
// Capture the current site's Service Worker registrations for the loaded
// top-level document. navigator.serviceWorker is a DOM API, which the isolated world
// reaches as it reaches the DOM itself, so no main-world route is needed (and none exists
// on Safari). Only primitives are read back out. Best-effort + time-boxed: a site that
// registers its SW after settle may be missed, and any failure (privileged page, injection
// blocked) yields null; this never throws.
async function captureServiceWorkers(tabId) {
  const code = `(async () => {
    try {
      const swc = window.navigator && window.navigator.serviceWorker;
      if (!swc) return null;
      const snap = o => o ? { scriptURL: o.scriptURL, state: o.state } : null;
      const regs = await Promise.race([
        swc.getRegistrations(),
        new Promise(res => setTimeout(() => res(null), 1000))
      ]);
      if (!regs) return { timedOut: true };
      const out = [];
      for (let i = 0; i < regs.length; i++) {
        const r = regs[i];
        out.push({
          scope: r.scope,
          active: snap(r.active),
          waiting: snap(r.waiting),
          installing: snap(r.installing),
          updateViaCache: r.updateViaCache
        });
      }
      const ctrl = swc.controller;
      return { controlled: !!ctrl, controller: snap(ctrl), registrations: out };
    } catch (e) { return { error: String((e && e.message) || e) }; }
  })()`;
  try {
    const [res] = await execInTab(tabId, { code });
    return res || null;
  } catch (e) {
    return null; // privileged page / injection blocked → nothing to report
  }
}

// ---- wait="dom": the DOM stops changing ---------------------------------------------
// navigate(wait="dom") returns once the document has gone DOM_STABLE_MS without a
// mutation, for at most DOM_STABLE_MAX_MS after the load event: the rule
// chrome-devtools-mcp applies after its own load event (a MutationObserver on the body:
// childList, subtree, attributes; 100 ms; 3 s). The observer only records when the last
// mutation happened. The clock runs here, because a background tab throttles its own
// timers to about one a second and the page's setTimeout would stretch every 100 ms wait.
// The observer starts at the commit (armDomWatch), so the quiet time already behind the
// load event counts; DOM_POST_LOAD_MIN_MS is the least the wait runs after the load
// event, for a fetch the page starts there.
const DOM_STABLE_MS = 100;
const DOM_POST_LOAD_MIN_MS = 50;
const DOM_STABLE_MAX_MS = 3000;
const DOM_ARM_MS = 5000;
// (stop, stableMs, notBefore, early): reads the watch, installing it first when the
// document has none. It disconnects itself when asked to stop, on an error, and once the
// DOM has been quiet for stableMs at or after notBefore, so the last probe is also the
// stop. `early` only installs, and does nothing before the document has a root element.
const DOM_WATCH_CODE = `(function (stop, stableMs, notBefore, early) {
  var s = window.__browserplugDomWatch;
  if (early && !(document.body || document.documentElement)) return null;
  if (!s || s.doc !== document) {
    s = { doc: document, last: Date.now(), records: 0 };
    try {
      s.obs = new MutationObserver(function (list) { s.records += list.length; s.last = Date.now(); });
      s.obs.observe(document.body || document.documentElement,
        { childList: true, subtree: true, attributes: true });
    } catch (e) { s.error = String((e && e.message) || e); }
    window.__browserplugDomWatch = s;
  }
  var out = { sinceLast: Date.now() - s.last, records: s.records, error: s.error };
  if (early) return out;
  out.stable = !out.error && stableMs != null && out.sinceLast >= stableMs && Date.now() >= notBefore;
  if (stop || out.stable || out.error) {
    try { if (s.obs) s.obs.disconnect(); } catch (e) {}
    window.__browserplugDomWatch = null;
  }
  return out;
})`;

async function probeDomWatch(tabId, stop, stableMs, notBefore, early) {
  const args = [!!stop, stableMs == null ? 'null' : stableMs, notBefore || 0, !!early].join(',');
  const [r] = await execInTab(tabId, {
    code: DOM_WATCH_CODE + '(' + args + ')',
    runAt: early ? 'document_start' : 'document_idle', frameId: 0
  });
  return r || null;
}

// A wait="dom" navigation arms its tab; the tab's next top-level commit, within DOM_ARM_MS,
// starts the observer. A failed injection costs nothing: the first probe installs it late.
const DOM_ARMED = new Map(); // tabId -> time the arming lapses
function armDomWatch(d) {
  if (d.frameId !== 0) return;
  const until = DOM_ARMED.get(d.tabId);
  if (!until || Date.now() > until) { DOM_ARMED.delete(d.tabId); return; }
  probeDomWatch(d.tabId, false, null, 0, true).catch(() => { /* privileged page or gone */ });
}
browser.webNavigation.onCommitted.addListener(armDomWatch);

// {stable, ms, records, error}: stable once DOM_STABLE_MS passed with no mutation; not
// stable when budgetMs ran out first, or when the page could not be observed (`error`).
// The probe that finds the DOM stable, runs out the budget or fails also removes the watch.
async function waitForStableDom(tabId, budgetMs) {
  const start = Date.now();
  const until = start + Math.max(0, budgetMs);
  const notBefore = start + DOM_POST_LOAD_MIN_MS;
  let probe = null;
  while (true) {
    const last = Date.now() >= until;
    try { probe = await probeDomWatch(tabId, last, DOM_STABLE_MS, notBefore); } catch (e) {
      return { stable: false, ms: Date.now() - start, error: String((e && e.message) || e) };
    }
    if (!probe || probe.error) {
      return { stable: false, ms: Date.now() - start,
               error: (probe && probe.error) || 'no result from the DOM probe' };
    }
    if (probe.stable || last) {
      return { stable: !!probe.stable, ms: Date.now() - start, records: probe.records };
    }
    const now = Date.now();
    await new Promise(r => setTimeout(r, Math.min(until - now,
      Math.max(DOM_STABLE_MS - probe.sinceLast, notBefore - now, 1))));
  }
}

// ---- navigation landing diagnostics -----------------------------------------
// The requested-vs-landed check itself lives in the SERVER (it is pure string
// work over two URLs). Two of the facts it needs cannot be derived from tab.url,
// so they are collected here:
//   httpStatus: the MAIN DOCUMENT's response status. A 404 or a 403 with a full
//     HTML body renders as a perfectly normal page, and the status was previously
//     buried in the request digest among every failed sub-resource. Scanning
//     BACKWARDS over main_frame entries yields the FINAL status under either
//     redirect model (see the engine note below).
//   urlBefore: where the tab was before the navigation was issued, so "the
//     navigation never took effect and the tab is still where it was" stops being
//     indistinguishable from "it arrived at exactly that URL".
// gecko: FF152+ REPLACES the channel on a redirect, so one navigation's hops
// land on SEVERAL entries and the continuation is the LATEST of them.
// Sub-resources are excluded by the type check on purpose: a 500 from an analytics
// beacon is not the document's status, and reporting it as one would be worse than
// reporting nothing.
// Lifted OUT of the switch so it is sliceable and unit-testable; this file has been
// bitten before by arming glue with no unit coverage, which stays dead while every
// helper it calls is green.
function mainFrameOutcome(tabId, t0) {
  const lg = TAB_REQUESTS.get(tabId) || [];
  const mainReq = latestMainFrameRequest(tabId, t0);
  let errReq = null;
  const hops = [];
  for (let i = lg.length - 1; i >= 0; i--) {
    const rq = lg[i];
    if (rq.type !== 'main_frame' || rq.start < t0 - 50) continue;
    if (rq.error && !errReq) errReq = rq;
  }
  for (let i = 0; i < lg.length; i++) {
    const rq = lg[i];
    if (rq.type !== 'main_frame' || rq.start < t0 - 50) continue;
    if (rq.redirects && rq.redirects.length) hops.push(...rq.redirects);
  }
  const out = {};
  if (hops.length) out.redirects = hops.map(h => ({ to: h.to, status: h.status }));
  if (mainReq && mainReq.ip) out.dialedAddress = mainReq.ip;
  if (mainReq && typeof mainReq.status === 'number') out.httpStatus = mainReq.status;
  if (errReq && errReq.error) { out.reqError = errReq.error; out.reqErrorUrl = errReq.url; }
  return out;
}

// The latest main-frame request since t0: the one that decides where the tab landed.
function latestMainFrameRequest(tabId, t0) {
  const lg = TAB_REQUESTS.get(tabId) || [];
  for (let i = lg.length - 1; i >= 0; i--) {
    if (lg[i].type === 'main_frame' && lg[i].start >= t0 - 50) return lg[i];
  }
  return null;
}

// Absent rather than wrong: a tab that closed, or an id that never existed, yields
// null and the server simply says nothing about where the tab was.
async function navUrlBefore(tabId) {
  try { return (await getTab(tabId)).url || null; } catch (e) { return null; }
}

// A load aborted, in any spelling: gecko's webRequest names NS_BINDING_ABORTED, gecko's
// webNavigation gives its decimal nsresult, Chrome says net::ERR_ABORTED.
function isNavAbort(err) {
  return ['NS_BINDING_ABORTED', 'Error code ' + 0x804B0002, 'net::ERR_ABORTED'].includes(String(err));
}

// The URL identity the abort rules compare: canonical form, fragment dropped.
function navUrlKey(u) {
  try { const x = new URL(u); x.hash = ''; return x.href; } catch (e) { return String(u); }
}

// When a navigation replaces a load still in progress (a fresh tab's about:blank, a page
// still loading), webNavigation can report that load's abort after the new document has
// committed, so the abort outlives the commit that clears lastNavError. It names the
// replaced load's URL. It counts as the navigation's own only while it names one of
// `ownUrls`: the URL asked for, a redirect followed, the document committed. With none of
// those known nothing tells the two apart, and the abort stands.
function abortOfReplacedLoad(navError, errorUrl, ownUrls) {
  const urls = (ownUrls || []).filter(Boolean);
  if (!isNavAbort(navError) || !errorUrl || !urls.length) return false;
  return !urls.map(navUrlKey).includes(navUrlKey(errorUrl));
}

// Firefox reports a navigation twice when it moves the tab to another content process:
// both processes send their web-progress events (WebNavigationContent.cpp: "This can fire
// twice when process switches are involved", Bugzilla 1732564). The process the tab leaves
// ends its own attempt at the SAME URL with NS_BINDING_ABORTED, and because each process
// has its own channel to the parent, that abort can arrive after the new process committed
// the document, even after the load finished. A document at the URL the abort names that
// finished loading since t0 (webNavigation.onCompleted) answers it: the navigation's load
// completed. A load that was stopped or replaced never completes (the abort is how it
// ends), so that abort is still reported.
function abortOfCompletedLoad(navError, errorUrl, nav, t0) {
  if (!isNavAbort(navError) || !errorUrl) return false;
  const key = navUrlKey(errorUrl);
  return (nav.events || []).some(e => e.ev === 'done' && e.at >= t0 - 50 && navUrlKey(e.url) === key);
}

// An abort of the very document the tab committed since t0, whose load has not been seen
// to complete yet. Only this abort can still turn out to be the echo above, so only this
// one is worth waiting a moment for (ABORT_ECHO_GRACE_MS).
function abortAwaitingCompletion(nav, t0) {
  return !!(nav.lastNavError && nav.lastNavErrorAt >= t0 - 50 && isNavAbort(nav.lastNavError)
    && nav.lastNavErrorUrl && nav.lastCommitted >= t0
    && navUrlKey(nav.lastNavErrorUrl) === navUrlKey(nav.lastCommittedUrl)
    && !abortOfCompletedLoad(nav.lastNavError, nav.lastNavErrorUrl, nav, t0));
}

// How long a settled navigate waits for that completion. The tab already reports the load
// complete, so the event is normally milliseconds away; without it the abort is reported.
const ABORT_ECHO_GRACE_MS = 1000;

// The net error of a navigation issued at t0. `target` is the URL it asked for: null for
// back and forward, which do not know theirs beforehand.
function navigationError(nav, t0, outcome, target) {
  const own = [target, nav.lastCommitted >= t0 ? nav.lastCommittedUrl : null,
    ...(outcome.redirects || []).map(h => h.to)];
  const err = nav.lastNavError;
  const fromNav = err && nav.lastNavErrorAt >= t0 - 50
    && !abortOfReplacedLoad(err, nav.lastNavErrorUrl, own)
    && !abortOfCompletedLoad(err, nav.lastNavErrorUrl, nav, t0) ? err : null;
  if (fromNav) return fromNav;
  // Chrome's request log often records a replaced load as the generic net::ERR_FAILED; Firefox's
  // names its aborts, so the rule never fires here. It is the same block in both trees.
  // webNavigation saying ERR_ABORTED for that same URL since t0 makes it the abort it was.
  if (outcome.reqError === 'net::ERR_FAILED' && outcome.reqErrorUrl && (nav.events || []).some(e =>
    e.ev === 'error' && e.at >= t0 - 50 && isNavAbort(e.error)
    && navUrlKey(e.url) === navUrlKey(outcome.reqErrorUrl))) return 'net::ERR_ABORTED';
  return outcome.reqError || null;
}

// The tab's main-frame webNavigation events since t0, as ms after t0, for a report that
// carries a net error: the order they arrived in tells an echo from an abort that ended the load.
function navEventsSince(nav, t0) {
  return (nav.events || []).filter(e => e.at >= t0 - 50).map(e => {
    const out = { ev: e.ev, url: e.url, ms: e.at - t0 };
    if (e.error) out.error = e.error;
    return out;
  });
}

// What a tab open that did not commit adds to the tab or window it returns: the URL still
// pending, and either the net error with the main-frame events behind it (the server prints
// them under an abort, as navigate's result does) or the timeout.
function noteOpenFailure(target, c, url, tabId, sinceTs) {
  target.navPending = url;
  if (c.navError) {
    target.navError = humanizeNetError(c.navError);
    target.navEvents = navEventsSince(TAB_NAV.get(tabId) || {}, sinceTs);
  } else if (c.timedOut) {
    target.navTimedOut = true;
  }
}

async function handleNavigationAction(id, action, data) {
  try {
    switch (action) {
      // Unified navigation with settle-by-default: performs the op, then waits
      // until the page actually settles (commit + load + network-quiet +
      // optional selector) and reports the POST-settle url/title plus a digest
      // of failed requests / console errors raised during the transition.
      case 'navigation.navigate': {
        const navTabId = await resolveTabId(data);
        const op = data.op || 'goto';
        // Refused before anything changes, the tab's routing included.
        if (op === 'goto' && !data.url) { sendError(id, 'INVALID_PARAMETER', 'url is required for goto'); return; }
        // Opt-in routing: set/clear this tab's SOCKS proxy BEFORE navigating so
        // the new navigation (and its DNS) goes through it. Bad value → abort
        // (fail-closed), never a silent direct load.
        if (data.proxy !== undefined) {
          const pp = parseProxyEndpoint(data.proxy);
          // Safari has no proxy API: refuse rather than navigate direct with routing
          // that cannot be enforced.
          if (pp.ok && !pp.direct && !(await hasProxyPermission())) {
            sendError(id, PROXY_UNSUPPORTED_CODE, PROXY_PERM_ERROR); return;
          }
          if (pp.ok && !pp.direct) ensureProxyListener();
          const perr = applyTabProxy(navTabId, data.proxy);
          if (perr) { sendError(id, 'INVALID_PROXY', perr); return; }
        }
        const urlBefore = await navUrlBefore(navTabId);
        const t0 = Date.now();
        const commitBefore = (TAB_NAV.get(navTabId) || {}).lastCommitted;
        // Record the attempt up front so (a) a sibling navigate started after us can
        // be detected as having "superseded" this one, and (b) an about:blank
        // refusal can name the pending URL.
        { const ns = TAB_NAV.get(navTabId) || {};
          ns.lastNavIssuedAt = t0;
          ns.lastAttemptedUrl = (op === 'goto' ? data.url : op);
          TAB_NAV.set(navTabId, ns); }
        if (data.wait === 'dom') DOM_ARMED.set(navTabId, t0 + DOM_ARM_MS);
        forgetOwnNavigation(navTabId);   // the next document has to prove access again
        if (op === 'goto') {
          await siteGuard(() => browser.tabs.update(navTabId, { url: data.url }), 'tabs.update');
        } else if (op === 'back') {
          await siteGuard(() => browser.tabs.goBack(navTabId), 'tabs.goBack');
        } else if (op === 'forward') {
          await siteGuard(() => browser.tabs.goForward(navTabId), 'tabs.goForward');
        } else if (op === 'reload') {
          await siteGuard(() => browser.tabs.reload(navTabId, { bypassCache: !!data.bypassCache }), 'tabs.reload');
        } else {
          sendError(id, 'INVALID_PARAMETER', `Unknown navigation op: ${op}`);
          return;
        }
        let result = { ok: true, op: op, tabId: navTabId };
        if (data.wait === 'none') {
          try {
            const tab = await getTab(navTabId);
            result.url = tab.url;
            result.title = tab.title;
          } catch (e) { /* ignore */ }
        } else {
          // "settled": load, commit and NAV_QUIET_MS of network quiet. "load": load and
          // commit, whatever the network is doing; the result's network digest counts the
          // requests still in flight. "dom": load and commit, then a DOM that stopped
          // changing.
          const waitMode = (data.wait === 'load' || data.wait === 'dom') ? data.wait : 'settled';
          const timeoutMs = Math.min(data.timeoutMs || 20000, 120000);
          const settle = await waitForSettle(navTabId, {
            timeoutMs: timeoutMs,
            quietMs: waitMode === 'settled' ? NAV_QUIET_MS : 0,
            skipNetwork: waitMode !== 'settled',
            sinceTs: t0,
            expectNav: true,
            ignoreBlankCommit: op === 'goto' && !!data.url && data.url !== 'about:blank',
            priorCommitAt: commitBefore,
            urlBefore: urlBefore,
            targetUrl: op === 'goto' ? data.url : undefined,
            // reload, back and forward return to a page of some website, so they can be refused too
            deniable: op !== 'goto' || isWebAddress(data.url),
            sameUrlGoto: op === 'goto' && sameAddress(data.url, urlBefore),
            selector: data.waitFor || null
          });
          Object.assign(result, settle);
          result.waitMode = waitMode;
          DOM_ARMED.delete(navTabId);
          if (waitMode === 'dom' && !settle.settled) {
            probeDomWatch(navTabId, true).catch(() => { /* the document is gone */ });
          }
          if (waitMode === 'dom' && settle.settled) {
            const dom = await waitForStableDom(navTabId,
              Math.min(DOM_STABLE_MAX_MS, Math.max(0, timeoutMs - settle.waitedMs)));
            result.domStable = dom.stable;
            if (dom.error) result.domError = dom.error;
            result.waitedMs = settle.waitedMs + dom.ms;
            if (dom.stable) result.timing.dom = result.waitedMs;
            // A client-rendered page often sets its title after the load event.
            try {
              const tab = await getTab(navTabId);
              result.url = tab.url;
              result.title = tab.title;
            } catch (e) { /* the tab closed; the settle's answer stands */ }
          }
          // An abort that names the document just committed can be the echo of a process
          // switch (abortOfCompletedLoad); its load gets a moment to report completion.
          if (settle.settled && abortAwaitingCompletion(TAB_NAV.get(navTabId) || {}, t0)) {
            await waitForTabCondition(navTabId, ABORT_ECHO_GRACE_MS,
              () => !abortAwaitingCompletion(TAB_NAV.get(navTabId) || {}, t0));
          }
          // Only on the settle path: with wait:"none" the tab has not moved yet, so
          // landed === urlBefore always and "the navigation did not take effect"
          // would fire on every single call.
          if (urlBefore) result.urlBefore = urlBefore;
          const committedAt = (TAB_NAV.get(navTabId) || {}).lastCommitted;
          const net = netDigestFor(navTabId, t0, committedAt >= t0 ? committedAt : null);
          if ((net.failed && net.failed.length > 0) || net.pending > 0) result.network = net;
          // Any wait mode can settle before the page's batched console entries arrive.
          const flushedBy = {};
          if ((await flushConsoleCapture(navTabId, CONSOLE_FLUSH_TIMEOUT_MS, flushedBy)) === 'timeout') {
            result.consoleFlushTimedOut = true;
          }
          const cons = consoleErrorDigest(navTabId, t0, flushedBy.doc || null);
          if (cons.errors > 0) result.consoleErrors = cons;

          // Current-site Service Worker registrations for the loaded document
          // (best-effort, quiet when the site has none). Only http(s) documents
          // can host a SW and accept content-script injection.
          if (typeof result.url === 'string' && /^https?:/i.test(result.url)) {
            const sw = await captureServiceWorkers(navTabId);
            if (sw && (sw.controlled || (sw.registrations && sw.registrations.length > 0))) {
              result.serviceWorkers = sw;
            }
          }

          // --- failure diagnostics: WHY didn't it load? ---
          const navState = TAB_NAV.get(navTabId) || {};
          // Most-recent main-frame request since we started, its redirect hops, its
          // dialed peer, its HTTP status and the most-recent errored one; ONE
          // implementation, in mainFrameOutcome above. (A sibling navigation may have
          // added a later, successful request, which must not mask our abort.)
          const outcome = mainFrameOutcome(navTabId, t0);
          if (outcome.redirects) result.redirects = outcome.redirects;
          if (outcome.dialedAddress) result.dialedAddress = outcome.dialedAddress; // absent on a pure hang
          if (outcome.httpStatus != null) result.httpStatus = outcome.httpStatus;
          const rawErr = navigationError(navState, t0, outcome,
            op === 'goto' ? data.url : (op === 'reload' ? urlBefore : null));
          if (rawErr) {
            result.netError = humanizeNetError(rawErr);
            result.navEvents = navEventsSince(navState, t0);
          }
          // An abort caused by a NEWER same-tab navigation is self-inflicted, not a page error.
          if (isNavAbort(rawErr) && navState.lastNavIssuedAt && navState.lastNavIssuedAt > t0) {
            result.superseded = true;
          }
          // about:blank sentinel: a goto to a real URL that never rendered a document.
          if (op === 'goto' && (!result.url || result.url === 'about:blank') && data.url && data.url !== 'about:blank') {
            result.aboutBlank = true;
            result.pendingUrl = data.url;
          }
        }
        sendResponse(id, action, result);
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown navigation action: ${action}`);
    }
  } catch (error) {
    if (error.code) { sendError(id, error.code, error.message); return; }
    // Same measured refusal as the tabs path; a navigate to file:// must say
    // whether the tab moved, not just repeat "Illegal URL".
    const fileMsg = await fileUrlRefusal(data && data.url, 'navigate a tab to', error.message);
    if (fileMsg) sendError(id, 'FILE_URL_OPEN_REFUSED', fileMsg);
    else sendError(id, 'API_ERROR', `Navigation API error: ${error.message}`);
  }
}

// Windows handlers
async function handleWindowsAction(id, action, data) {
  // A browser without the windows API (a phone) would throw a raw TypeError here and hand
  // the agent an internal error instead of a fact about the platform. Safari on a Mac has
  // it; the guard is kept so the fact is still named if a build ever lacks it.
  if (!browser.windows) {
    sendError(id, 'WINDOWS_UNSUPPORTED',
      `${action} needs the windows API, which this browser does not implement. ` +
      'Use the tabs actions instead (list / open / activate / close).');
    return;
  }
  try {
    switch (action) {
      case 'windows.get_last_focused':
        // populate lists the window's tabs, which is a tab-touching call (site access).
        const lastFocusedWindow = await siteGuard(() => browser.windows.getLastFocused({
          populate: data.populate !== false
        }), 'windows.getLastFocused');
        sendResponse(id, action, { window: lastFocusedWindow });
        break;

      case 'windows.create':
        const createOptions = {};
        if (data.url) createOptions.url = data.url;
        if (data.type) createOptions.type = data.type;
        if (data.state) createOptions.state = data.state;
        if (data.focused !== undefined) createOptions.focused = data.focused;
        if (data.width) createOptions.width = data.width;
        if (data.height) createOptions.height = data.height;
        if (data.top) createOptions.top = data.top;
        if (data.left) createOptions.left = data.left;
        if (data.incognito !== undefined) createOptions.incognito = data.incognito;

        // Safari OPENS a private window it will not show the extension and answers null for
        // it (measured on 27.0.1: the window appears on screen, windows.create resolves null,
        // windows.getAll does not list it), so the request is refused before it is made
        // unless the user allowed the extension in private browsing.
        const incognitoRefusal = 'Safari keeps private windows invisible to BrowserPlug unless ' +
          'the user allows it in Safari > Settings > Extensions > BrowserPlug > "Allow in ' +
          'Private Browsing".';
        if (data.incognito && !(await browser.extension.isAllowedIncognitoAccess())) {
          sendError(id, 'INCOGNITO_UNAVAILABLE', incognitoRefusal + ' No window was opened.');
          return;
        }
        const t0winCommit = Date.now();
        const newWindow = await siteGuard(() => browser.windows.create(createOptions), 'windows.create');
        if (!newWindow) {
          sendError(id, 'INCOGNITO_UNAVAILABLE', data.incognito
            ? 'Safari did not return the private window it was asked for. ' + incognitoRefusal +
              ' Safari may have opened it anyway, out of BrowserPlug\'s sight.'
            : 'Safari did not return a window for this request, so nothing is known about it.');
          return;
        }
        // Same commit honesty as tabs.create: never echo the REQUESTED url as the
        // tab's url while the tab is actually parked on about:blank; the
        // incognito/new-window open path must not be the one place a false
        // "loaded at <url>" survives.
        if (data.url && data.url !== 'about:blank') {
          const wtab = (newWindow.tabs && newWindow.tabs[0]) || null;
          if (wtab) {
            const c = await waitForCommit(wtab.id, t0winCommit, 8000, data.url).catch((e) => {
              if (e && e.code === 'SITE_ACCESS_DENIED') e.message += ' (The window was opened with tab ' + wtab.id + ' and is still open.)';
              throw e;
            });
            if (c.url) wtab.url = c.url;
            if (c.title) wtab.title = c.title;
            if (!c.committed) noteOpenFailure(newWindow, c, data.url, wtab.id, t0winCommit);
          }
        }
        sendResponse(id, action, { window: newWindow });
        break;

      case 'windows.close':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.close');
          return;
        }
        await browser.windows.remove(data.windowId);
        sendResponse(id, action, { success: true, windowId: data.windowId });
        break;

      case 'windows.update':
        if (!data.windowId) {
          sendError(id, 'INVALID_PARAMETER', 'windowId is required for windows.update');
          return;
        }
        const updateOptions = {};
        if (data.state) updateOptions.state = data.state;
        if (data.focused !== undefined) updateOptions.focused = data.focused;
        if (data.width) updateOptions.width = data.width;
        if (data.height) updateOptions.height = data.height;
        if (data.top !== undefined) updateOptions.top = data.top;
        if (data.left !== undefined) updateOptions.left = data.left;
        
        const updatedWindow = await siteGuard(() => browser.windows.update(data.windowId, updateOptions), 'windows.update');
        // After a resize, what the page inside now sees: a narrow request is clamped by the
        // browser, and the window's own size says nothing about the page's.
        const resized = !!(data.state || data.width || data.height);
        const measured = resized && VPORTS ? await viewportOfWindow(data.windowId) : null;
        const windowViewport = measured ? measured.viewport : null;
        // The window is read again once the viewport has been measured, so the two agree: the
        // answer to the update itself can still show the old size.
        let settledWindow = updatedWindow;
        if (windowViewport) {
          try { settledWindow = await browser.windows.get(data.windowId); } catch (e) { /* keep the first answer */ }
        }
        // `tabId` is the window's active tab, the one the viewport was measured in.
        sendResponse(id, action, windowViewport ? { window: settledWindow, viewport: windowViewport, tabId: measured.tabId } : { window: updatedWindow });
        break;

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown windows action: ${action}`);
    }
  } catch (error) {
    // A coded error (SITE_ACCESS_PENDING / _DENIED from the guard) keeps its code.
    if (error.code) { sendError(id, error.code, error.message); return; }
    // Handle specific window errors
    if (error.message && error.message.includes('No window with id')) {
      sendError(id, 'WINDOW_NOT_FOUND', `Window with ID ${data.windowId} not found`);
    } else if (error.message && error.message.includes('Invalid window state')) {
      sendError(id, 'INVALID_WINDOW_STATE', error.message);
    } else if (error.message && error.message.includes('Invalid window type')) {
      sendError(id, 'INVALID_WINDOW_TYPE', error.message);
    } else {
      sendError(id, 'API_ERROR', `Windows API error: ${error.message}`);
    }
  }
}

// REMOVED: onStartup listener to prevent race conditions during testing
// Extension will only connect on explicit user actions or valid storage events

// Request monitoring state
const activeMonitors = new Map(); // monitor_id -> monitor config
const retiredMonitors = new Map(); // monitor_id -> { at, reason, monitor } (data still readable)
const evictedMonitors = new Map(); // monitor_id -> { at, reason }; data gone, id remembered
const capturedRequests = new Map(); // monitor_id -> array of requests
const requestDetails = new Map(); // request_id -> full request details
const capturedResponseBodies = new Map(); // request_id -> response body data
let monitorIdSeq = 0; // bumped per start_monitoring so two starts in the same ms still get unique ids

// A monitor that outlives its purpose keeps the observation listeners registered and, for
// body capture, arms the page-side fetch/XHR wrapper in every tab. An agent that forgets
// its stop_monitoring must not leave that armed for the browser session, so every monitor
// dies on its own three ways:
//   - TTL: expires after ttl_seconds (default 10 min, clamped 10s..1h)
//   - server gone: captures only ever feed the server, so a WebSocket that has been
//     down for the grace period retires them. The grace must comfortably outlast a
//     server /restart (reconnects in seconds); a blip must NOT kill a live monitor.
//   - retention: a stopped/expired monitor KEEPS its captured data for a while, so
//     the normal start -> stop -> list -> get flow still works after the stop; the
//     sweeper evicts it once the window passes.
const MONITOR_TTL_DEFAULT_MS = 10 * 60 * 1000;
const MONITOR_TTL_MIN_MS = 10 * 1000;
const MONITOR_TTL_MAX_MS = 60 * 60 * 1000;
const MONITOR_RETENTION_MS = 5 * 60 * 1000;
const MONITOR_DISCONNECT_GRACE_MS = 60 * 1000;
const MONITOR_SWEEP_INTERVAL_MS = 15 * 1000;
// Hard caps on the capture maps, in the spirit of the always-on ring buffers
// (TAB_REQUESTS 300 / TAB_CONSOLE 600): oldest-first (FIFO) eviction, so a
// long-running monitor on a busy pattern can never grow without bound. The bounded
// maps are requestDetails, capturedRequests (per monitor), capturedResponseBodies
// (count AND total bytes); each relayed body is cut at the clamped max_body_size.
// Eviction is MONITOR-AWARE: dropping a requestDetails entry also drops it from its
// monitor's list, so list_captured can never advertise a request get_content has
// already lost.
const REQUEST_DETAILS_MAX = 500;
const CAPTURED_PER_MONITOR_MAX = 300;
const CAPTURED_BODIES_MAX = 100;
// max_body_size is agent-settable, so it is CLAMPED: without a ceiling one monitor
// could ask for a body bigger than the whole byte budget and evict every other body
// (including its own) the moment it landed. The total budget stays a comfortable
// multiple of one clamped body.
const MAX_BODY_SIZE_DEFAULT = 50000;
const MAX_BODY_SIZE_LIMIT = 2 * 1024 * 1024;
const CAPTURED_BODIES_MAX_BYTES = 20 * 1024 * 1024;
const EVICTED_MONITORS_MAX = 50;

let monitorSweepTimer = null;
let monitorsLastServedAt = Date.now(); // last moment the server was there to consume captures

function monitorTtlMs(options) {
  const secs = options && Number(options.ttl_seconds);
  if (!secs || !isFinite(secs)) return MONITOR_TTL_DEFAULT_MS;
  return Math.min(MONITOR_TTL_MAX_MS, Math.max(MONITOR_TTL_MIN_MS, secs * 1000));
}

function clampMaxBodySize(value) {
  const n = Number(value);
  if (!n || !isFinite(n) || n <= 0) return MAX_BODY_SIZE_DEFAULT;
  return Math.min(MAX_BODY_SIZE_LIMIT, Math.floor(n));
}

// Where a monitor id stands RIGHT NOW; list_captured/get_content answer very
// differently for "still running" vs "ended, data still readable" vs "ended and
// evicted" vs "never existed", and an empty list for any of the last three is a lie.
function monitorState(monitorId) {
  if (activeMonitors.has(monitorId)) return 'active';
  if (retiredMonitors.has(monitorId)) return 'retired';
  if (evictedMonitors.has(monitorId)) return 'expired';
  return 'unknown';
}

// The monitor's config outlives its retirement (its captures are still readable, and
// reading them must honour the policy (e.g. sensitive_headers) it was armed with).
function monitorConfig(monitorId) {
  const active = activeMonitors.get(monitorId);
  if (active) return active;
  const retired = retiredMonitors.get(monitorId);
  return (retired && retired.monitor) || null;
}

// The ONE teardown path; explicit stop, TTL expiry and disconnect cleanup all go
// through it, so the listeners can never outlive the last active monitor.
//
// Body capture is disarmed by telling the pages: the wrappers in content-main.js capture
// only while the broadcast says a body-capturing monitor is armed.
function retireMonitor(monitorId, reason) {
  const monitor = activeMonitors.get(monitorId);
  if (!monitor) return null;
  activeMonitors.delete(monitorId);
  retiredMonitors.set(monitorId, { at: Date.now(), reason: reason, monitor: monitor });
  monitor.status = 'stopped';

  if (activeMonitors.size === 0) stopWebRequestMonitoring();
  broadcastMonitorState();   // disarm the page wrappers if body capture just ended
  console.log(`🛑 Monitor ${monitorId} retired (${reason})`);
  return monitor;
}

// Drop everything a retired monitor captured, once its retention window has passed.
function evictMonitorData(monitorId, reason) {
  capturedRequests.delete(monitorId);
  for (const [requestId, detail] of requestDetails) {
    const ids = detail.monitor_ids || [detail.monitor_id];
    if (ids.indexOf(monitorId) === -1) continue;
    // shared with another live monitor? then only this monitor's claim goes
    detail.monitor_ids = ids.filter(m => m !== monitorId);
    if (Array.isArray(detail.listed_in)) {
      detail.listed_in = detail.listed_in.filter(m => m !== monitorId);
    }
    if (detail.monitor_ids.some(m => activeMonitors.has(m) || retiredMonitors.has(m))) continue;
    requestDetails.delete(requestId);
    capturedResponseBodies.delete(requestId);
  }
  evictedMonitors.set(monitorId, { at: Date.now(), reason: reason || 'retention window passed' });
  while (evictedMonitors.size > EVICTED_MONITORS_MAX) {
    evictedMonitors.delete(evictedMonitors.keys().next().value);
  }
}

function bodyBytes(record) {
  if (!record) return 0;
  if (typeof record.content_length === 'number') return record.content_length;
  return (record.response_body || '').length;
}

// Remove a request from its monitor's list, so what list_captured advertises and
// what get_content can still answer for never drift apart.
function dropFromMonitorList(requestId, monitorId) {
  const list = capturedRequests.get(monitorId);
  if (!list) return;
  const i = list.findIndex(r => r.request_id === requestId);
  if (i >= 0) list.splice(i, 1);
}

// Drop a request from ONE monitor's view. Its detail/body are shared with every other
// monitor that matched the same request, so they may only be deleted once no monitor
// still lists it; otherwise a sibling's list would advertise a request get_content
// could no longer serve.
function forgetRequestForMonitor(requestId, monitorId) {
  dropFromMonitorList(requestId, monitorId);
  const detail = requestDetails.get(requestId);
  if (detail && Array.isArray(detail.listed_in)) {
    detail.listed_in = detail.listed_in.filter(m => m !== monitorId);
    if (detail.listed_in.some(m => activeMonitors.has(m) || retiredMonitors.has(m))) return;
  }
  requestDetails.delete(requestId);
  capturedResponseBodies.delete(requestId);
}

// Every monitor that captured this request may fetch it (overlapping url_patterns are
// legitimate); only a monitor that never saw it is refused.
function requestBelongsToMonitor(detail, monitorId) {
  if (!monitorId) return true; // protocol-level callers may omit it
  const ids = detail.monitor_ids || [detail.monitor_id];
  return ids.indexOf(monitorId) !== -1;
}

function enforceCaptureCaps() {
  while (requestDetails.size > REQUEST_DETAILS_MAX) {
    const oldest = requestDetails.keys().next().value;
    const detail = requestDetails.get(oldest);
    requestDetails.delete(oldest);
    capturedResponseBodies.delete(oldest);
    // un-list it from EVERY monitor that held it, or list_captured would keep
    // advertising a request get_content can no longer serve.
    if (detail) {
      for (const m of (detail.listed_in || [detail.monitor_id])) dropFromMonitorList(oldest, m);
    }
  }
  let bytes = 0;
  for (const record of capturedResponseBodies.values()) bytes += bodyBytes(record);
  while (capturedResponseBodies.size > CAPTURED_BODIES_MAX || bytes > CAPTURED_BODIES_MAX_BYTES) {
    const oldest = capturedResponseBodies.keys().next().value;
    if (oldest === undefined) break;
    bytes -= bodyBytes(capturedResponseBodies.get(oldest));
    capturedResponseBodies.delete(oldest);
    // The request itself stays listed (its metadata is still true), but get_content
    // must be able to say the BODY was evicted rather than "none was captured".
    const detail = requestDetails.get(oldest);
    if (detail) detail.body_evicted = true;
  }
}

function sweepMonitors() {
  const now = Date.now();
  // Only count time the server was actually unreachable: while connected the clock
  // keeps resetting, so a reconnect within the grace period costs the monitor nothing.
  if (isConnected) monitorsLastServedAt = now;
  const serverGone = !isConnected && (now - monitorsLastServedAt) > MONITOR_DISCONNECT_GRACE_MS;

  for (const [monitorId, monitor] of activeMonitors) {
    if (serverGone) {
      retireMonitor(monitorId, 'server connection lost; nothing left to consume the captures');
    } else if (now >= monitor.expires_at) {
      retireMonitor(monitorId, 'TTL expired');
    }
  }

  for (const [monitorId, retired] of retiredMonitors) {
    if (now - retired.at > MONITOR_RETENTION_MS) {
      retiredMonitors.delete(monitorId);
      evictMonitorData(monitorId, `${retired.reason}; captures aged out after the ${Math.round(MONITOR_RETENTION_MS / 60000)} min retention window`);
    }
  }

  enforceCaptureCaps();
  if (activeMonitors.size === 0 && retiredMonitors.size === 0) stopMonitorSweeper();
}

function ensureMonitorSweeper() {
  monitorsLastServedAt = Date.now();
  if (!monitorSweepTimer) monitorSweepTimer = setInterval(sweepMonitors, MONITOR_SWEEP_INTERVAL_MS);
}

function stopMonitorSweeper() {
  if (monitorSweepTimer) { clearInterval(monitorSweepTimer); monitorSweepTimer = null; }
}

// Body capture on Safari. There is no filterResponseData and no blocking webRequest, so the
// body comes from the page: the MAIN-world wrapper in content-main.js clones matching
// fetch/XHR responses (1 MB cap) while a body-capturing monitor is armed, content.js relays
// them as `net_body` messages, and each one is correlated here to its webRequest record by
// tab, url, method and nearest timestamp (the chromium tree's design). Fetch and XHR bodies
// only: document, image, media and beacon bodies are not capturable. The wrapper reads
// decoded text, so no Accept-Encoding override is needed and the user's downloads are left
// alone.
function bodyCaptureArmed() {
  for (const m of activeMonitors.values()) {
    if (m.options && m.options.capture_response_bodies) return true;
  }
  return false;
}
function bodyCaptureUrlPatterns() {
  const set = new Set();
  for (const m of activeMonitors.values()) {
    if (m.options && m.options.capture_response_bodies) {
      for (const p of (m.url_patterns || [])) set.add(p);
    }
  }
  return Array.from(set);
}
async function broadcastMonitorState() {
  // The state is read when each message is sent, not when the call began: listing the tabs
  // awaits, and a monitor stopped meanwhile must not be followed by a late "armed".
  const tell = (tabId) => {
    const msg = { action: 'browserplug_monitor_state', armed: bodyCaptureArmed(), urlPatterns: bodyCaptureUrlPatterns() };
    try { browser.tabs.sendMessage(tabId, msg).catch(() => {}); } catch (e) { /* no CS in this tab */ }
  };
  // Not armed: only the tabs told it was. Nothing to do, and no tab call, for a monitor that
  // never captured bodies (a metadata-only monitor arms nothing).
  if (!bodyCaptureArmed()) {
    for (const tabId of Array.from(bodyArmedTabs)) tell(tabId);
    bodyArmedTabs.clear();
    return;
  }
  // Armed: every tab has to hear it, which needs the list, which is a tab call. It is made
  // only with all-sites access; with less, a page that loads pulls the state itself
  // (get_monitor_state) and the tabs already told are told again.
  if (SITE.state() !== 'all') {
    for (const tabId of bodyArmedTabs) tell(tabId);
    return;
  }
  try {
    const tabs = await queryTabs({});
    const stillArmed = bodyCaptureArmed();
    for (const t of tabs) {
      if (t.id == null) continue;
      if (stillArmed) bodyArmedTabs.add(t.id);
      tell(t.id);
    }
    if (!stillArmed) bodyArmedTabs.clear();
  } catch (e) { /* best-effort */ }
}

// Find the most recent captured requestDetails matching (tabId, url, method) near ts.
function correlateNetBody(tabId, entry) {
  let best = null, bestDelta = Infinity;
  const wantMethod = (entry.method || 'GET');
  const wantTs = entry.ts || Date.now();
  for (const [rid, detail] of requestDetails) {
    if (detail.tab_id !== tabId) continue;
    if (detail.url !== entry.url) continue;
    if ((detail.method || 'GET') !== wantMethod) continue;
    let dt = Infinity;
    try { dt = Math.abs(new Date(detail.timestamp).getTime() - wantTs); } catch (e) { /* none */ }
    if (dt < bestDelta) { bestDelta = dt; best = rid; }
  }
  return best;
}

function storeNetBody(tabId, entry) {
  if (!entry || !entry.url) return;
  const requestId = correlateNetBody(tabId, entry);
  if (!requestId) return; // could not correlate; get_content honestly says "not captured"
  const detail = requestDetails.get(requestId);
  const ids = detail ? (detail.monitor_ids || [detail.monitor_id]) : [];
  // Respect content_types_to_capture + max_body_size of a matching body-capture monitor.
  let ctOk = false;
  let maxSize = MAX_BODY_SIZE_DEFAULT;
  for (const mid of ids) {
    const m = monitorConfig(mid);
    if (m && m.options && m.options.capture_response_bodies) {
      if (shouldCaptureContentTypeBG(entry.contentType, m.options.content_types_to_capture)) {
        ctOk = true;
        maxSize = clampMaxBodySize(m.options.max_body_size);
        break;
      }
    }
  }
  if (!ctOk) return;

  let body = String(entry.body == null ? '' : entry.body);
  let truncated = !!entry.truncated;
  if (body.length > maxSize) { body = body.slice(0, maxSize); truncated = true; }
  const contentType = (detail && detail.response_content_type) || entry.contentType || null;
  const fullSize = detail && typeof detail.response_content_length === 'number' &&
                   detail.response_content_length > 0 ? detail.response_content_length : undefined;
  capturedResponseBodies.set(requestId, {
    request_id: requestId,
    url: detail ? detail.url : entry.url,
    method: detail ? detail.method : (entry.method || 'GET'),
    status_code: detail ? detail.status_code : entry.status,
    content_type: contentType,
    content_length: body.length,
    full_size_bytes: fullSize,
    response_body: body,
    encoding: 'utf-8',           // the wrapper relays decoded text
    truncated: truncated,
    timestamp: new Date().toISOString(),
    source: 'fetch_wrap'
  });
  enforceCaptureCaps();
}

// Background-side twin of content.js shouldCaptureContentType (same semantics:
// empty list = capture everything; entries match by substring, "type/*" by family).
function shouldCaptureContentTypeBG(contentType, captureTypes) {
  if (!captureTypes || captureTypes.length === 0) return true;
  if (!contentType) return false;
  return captureTypes.some(type => {
    if (type.includes('*')) {
      const baseType = type.split('/')[0];
      return contentType.startsWith(baseType);
    }
    return contentType.includes(type);
  });
}

// A strict (fatal) UTF-8 decode is the honest test for "is this text?": invalid byte
// sequences throw, so a clean decode means text and a throw means binary. A body cut
// at max_body_size can end mid-codepoint; trim the dangling bytes (a UTF-8 sequence
// is at most 4 bytes) before calling it binary.
function decodeTextBytes(bytes, truncated) {
  const strict = (b) => {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
    catch (e) { return null; }
  };
  let text = strict(bytes);
  if (text === null && truncated) {
    for (let trim = 1; trim <= 3 && text === null; trim++) {
      text = strict(bytes.subarray(0, bytes.length - trim));
    }
  }
  return text;
}

function mergeChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(new Uint8Array(c), off); off += c.byteLength; }
  return merged;
}

// btoa() needs a binary string, and String.fromCharCode.apply(null, hugeArray)
// blows the call stack; build it in 32K slices.
function base64FromBytes(bytes) {
  let binary = '';
  const SLICE = 0x8000;
  for (let i = 0; i < bytes.length; i += SLICE) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + SLICE));
  }
  return btoa(binary);
}

// WebRequest listener functions
let onBeforeRequestListener = null;
let onBeforeSendHeadersListener = null;
let onHeadersReceivedListener = null;
let onCompletedListener = null;
let onErrorOccurredListener = null;


function startWebRequestMonitoring(monitor) {
  console.log(`🔍 Starting WebRequest monitoring for monitor ${monitor.id}`);

  if (activeMonitors.size === 0) {
    // First monitor - set up listeners
    setupWebRequestListeners();
  }
}

function setupWebRequestListeners() {
  if (onBeforeRequestListener) {
    // Already set up
    return;
  }

  console.log('🔧 Setting up WebRequest API listeners');

  // All of these only observe: Safari has no blocking webRequest (and the manifest asks for
  // no webRequestBlocking), and a body is read from the page instead (storeNetBody).
  // Registered for <all_urls>, so none of them filters on a port: a `urls` pattern with a
  // port makes Safari throw from addListener.
  onBeforeRequestListener = function(details) {
    handleWebRequestEvent('onBeforeRequest', details);
  };

  // This is where request_headers come from. Safari shows no Cookie header to webRequest
  // (measured), whatever extraInfoSpec asks for.
  onBeforeSendHeadersListener = function(details) {
    handleWebRequestEvent('onBeforeSendHeaders', details);
  };

  onHeadersReceivedListener = function(details) {
    handleWebRequestEvent('onHeadersReceived', details);
  };

  // Completed - captures final timing and status. Set-Cookie arrives only here on Safari,
  // never in onHeadersReceived; redactHeaders hides it anyway.
  onCompletedListener = function(details) {
    handleWebRequestEvent('onCompleted', details);
  };

  // Error - captures failed requests. Every failure Safari reports is net::ERR_ABORTED.
  onErrorOccurredListener = function(details) {
    handleWebRequestEvent('onErrorOccurred', details);
  };

  browser.webRequest.onBeforeRequest.addListener(
    onBeforeRequestListener,
    { urls: ["<all_urls>"] },
    ["requestBody"]
  );

  browser.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersListener,
    { urls: ["<all_urls>"] },
    ["requestHeaders"]
  );

  browser.webRequest.onHeadersReceived.addListener(
    onHeadersReceivedListener,
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );

  browser.webRequest.onCompleted.addListener(
    onCompletedListener,
    { urls: ["<all_urls>"] }
  );

  browser.webRequest.onErrorOccurred.addListener(
    onErrorOccurredListener,
    { urls: ["<all_urls>"] }
  );

  console.log('✅ WebRequest listeners registered');
}

function stopWebRequestMonitoring() {
  if (activeMonitors.size > 0) {
    // Still have active monitors
    return;
  }

  console.log('🛑 Stopping WebRequest monitoring - removing listeners');

  if (onBeforeRequestListener) {
    browser.webRequest.onBeforeRequest.removeListener(onBeforeRequestListener);
    onBeforeRequestListener = null;
  }

  if (onBeforeSendHeadersListener) {
    browser.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeadersListener);
    onBeforeSendHeadersListener = null;
  }

  if (onHeadersReceivedListener) {
    browser.webRequest.onHeadersReceived.removeListener(onHeadersReceivedListener);
    onHeadersReceivedListener = null;
  }

  if (onCompletedListener) {
    browser.webRequest.onCompleted.removeListener(onCompletedListener);
    onCompletedListener = null;
  }

  if (onErrorOccurredListener) {
    browser.webRequest.onErrorOccurred.removeListener(onErrorOccurredListener);
    onErrorOccurredListener = null;
  }

  console.log('✅ WebRequest listeners removed');
}

function handleWebRequestEvent(eventType, details) {
  // Check if any monitor should capture this request
  for (const [monitorId, monitor] of activeMonitors) {
    if (shouldCaptureRequest(monitor, details)) {
      captureRequestEvent(monitorId, eventType, details);
    }
  }
}

function shouldCaptureRequest(monitor, details) {
  // Check tab filter
  if (monitor.tab_id && details.tabId !== monitor.tab_id) {
    return false;
  }

  // Check URL patterns
  if (monitor.url_patterns && monitor.url_patterns.length > 0) {
    const url = details.url;
    return monitor.url_patterns.some(pattern => {
      if (pattern === '*') return true;

      // Convert glob pattern to regex
      const regexPattern = pattern
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');

      try {
        return new RegExp(regexPattern).test(url);
      } catch (e) {
        console.warn(`Invalid URL pattern: ${pattern}`, e);
        return false;
      }
    });
  }

  return true; // No filters, capture all
}

function captureRequestEvent(monitorId, eventType, details) {
  const requestId = details.requestId;
  const timestamp = new Date().toISOString();

  // Get or create request record. ONE record per requestId, but SEVERAL monitors can
  // match the same request (overlapping url_patterns); so membership is a list, not a
  // single owner. Attributing the request to the first matcher alone would leave every
  // other monitor's list empty and make get_content reject a request that monitor
  // genuinely captured.
  let request = requestDetails.get(requestId);
  if (request) {
    if (request.monitor_ids.indexOf(monitorId) === -1) request.monitor_ids.push(monitorId);
  }
  if (!request) {
    request = {
      request_id: requestId,
      monitor_id: monitorId,       // first matcher; kept for the response's headline
      monitor_ids: [monitorId],    // every monitor that matched it
      listed_in: [],               // monitors whose captured list already holds it
      url: details.url,
      method: details.method || 'GET',
      tab_id: details.tabId,
      frame_id: details.frameId,
      type: requestType(details),
      timestamp: timestamp,
      events: []
    };
    requestDetails.set(requestId, request);
    enforceCaptureCaps();
  }

  // Add event data
  const event = {
    type: eventType,
    timestamp: timestamp,
    timeStamp: details.timeStamp
  };

  switch (eventType) {
    case 'onBeforeRequest':
      event.url = details.url;
      event.method = details.method;
      event.requestBody = details.requestBody;
      break;

    // The request's outgoing headers as the page composed them. The ONLY source of
    // request_headers; copied, not aliased, so a later change to the browser's array is not
    // reported as what was sent.
    case 'onBeforeSendHeaders':
      event.requestHeaders = (details.requestHeaders || [])
        .map(h => ({ name: h.name, value: h.value }));
      break;

    case 'onHeadersReceived':
      event.responseHeaders = details.responseHeaders;
      event.statusCode = details.statusCode;
      event.statusLine = details.statusLine;
      request.status_code = details.statusCode;
      request.response_headers = details.responseHeaders;

      // Extract content length and type from headers
      if (details.responseHeaders) {
        for (const header of details.responseHeaders) {
          if (header.name.toLowerCase() === 'content-length') {
            request.response_content_length = parseInt(header.value) || 0;
          }
          if (header.name.toLowerCase() === 'content-type') {
            request.response_content_type = header.value;
          }
        }
      }
      if (typeof details.fromCache === 'boolean') request.from_cache = details.fromCache;
      break;

    case 'onCompleted':
      event.statusCode = details.statusCode;
      request.status_code = details.statusCode;
      request.completed = true;
      if (typeof details.fromCache === 'boolean') request.from_cache = details.fromCache;
      request.duration_ms = details.timeStamp - (request.events[0]?.timeStamp || details.timeStamp);
      break;

    case 'onErrorOccurred':
      event.error = details.error;
      request.error = details.error;
      request.completed = true;
      break;
  }

  request.events.push(event);

  // If request is complete, add it to THIS monitor's captured list (once per monitor;
  // a request matched by two monitors must appear in both lists).
  if (request.completed && request.listed_in.indexOf(monitorId) === -1) {
    const captured = capturedRequests.get(monitorId) || [];
    captured.push({
      request_id: requestId,
      url: request.url,
      method: request.method,
      status_code: request.status_code,
      duration_ms: request.duration_ms || 0,
      timestamp: request.timestamp,
      tab_id: request.tab_id,
      type: request.type,
      error: request.error,
      response_size_bytes: request.response_content_length || 0,
      response_content_type: request.response_content_type || null
    });
    // FIFO-bound the session's list, and drop the detail/body of anything that falls
    // off it; list_captured would never surface those again anyway.
    if (captured.length > CAPTURED_PER_MONITOR_MAX) {
      for (const dropped of captured.splice(0, captured.length - CAPTURED_PER_MONITOR_MAX)) {
        forgetRequestForMonitor(dropped.request_id, monitorId);
      }
    }
    capturedRequests.set(monitorId, captured);
    request.listed_in.push(monitorId);
  }
}

// Credentials must never land in an agent's context just because it asked for a
// request's headers. The monitor's `sensitive_headers` option ADDS to this floor and
// can never subtract from it; the server's start-time default is a strict subset of
// it, so the floor is what every default-options agent actually gets.
//
// The floor covers BOTH directions, and the two have different credential
// vocabularies; sizing it for one is how you leak the other:
//   response -> set-cookie is how a session is handed out.
//   request  -> authorization/cookie, but ALSO the bearer-token-by-another-name
//               headers that SPAs actually authenticate with. Those were exposed the
//               moment request_headers became real (they were always {} before), so
//               a floor that stops at authorization/cookie leaks a live API key
//               verbatim out of the user's logged-in browser on the very first
//               `requests(action="get")`.
// Anything credential-shaped belongs here. A false positive costs one <redacted> in a
// debug session; a false negative costs the user's key.
const ALWAYS_REDACTED_HEADERS = [
  // both directions
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  // request-side: the common API-key / token / session header spellings
  'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'auth-token',
  'x-access-token', 'access-token', 'x-session-token', 'x-session-id',
  'x-csrf-token', 'x-xsrf-token', 'csrf-token', 'xsrf-token',
  'x-amz-security-token', 'x-goog-api-key', 'x-functions-key',
];

function redactHeaders(headers, monitorId) {
  const names = new Set(ALWAYS_REDACTED_HEADERS);
  const cfg = monitorConfig(monitorId);
  const extra = cfg && cfg.options && cfg.options.sensitive_headers;
  if (Array.isArray(extra)) for (const n of extra) names.add(String(n).toLowerCase());
  const out = {};
  for (const name of Object.keys(headers || {})) {
    out[name] = names.has(name.toLowerCase()) ? '<redacted>' : headers[name];
  }
  return out;
}

// get_content's note for a request it holds no body for. Every variant starts "No response
// body was captured" (tests match it).
function noBodyNote(detail) {
  const cache = detail.from_cache ? ' It came from the HTTP cache, which does not stop capture.' : '';
  return 'No response body was captured for this request. On Safari only fetch/XHR response ' +
    'bodies are capturable (via the page fetch/XHR wrapper), not document, image, media or ' +
    'beacon bodies; the monitor may also not have been capturing bodies, its ' +
    'content_types_to_capture may exclude this type, or the request started before the monitor ' +
    'did.' + cache + ' size_bytes is the Content-Length the server reported.';
}

function pickHeader(headers, name) {
  const key = Object.keys(headers || {}).find(k => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

// webRequest hands the request body over as `formData` (already decoded) OR as
// `raw` ArrayBuffers; JSON.stringify()ing the latter yields "[{}]" and LOSES the
// body, so decode the bytes: UTF-8 when they decode cleanly, base64 (gated by
// include_binary, exactly like the response path) when they don't.
function describeRequestBody(requestBody, contentType, includeBinary) {
  const none = (note) => ({ included: false, content: null, content_type: contentType || null,
                            encoding: null, size_bytes: 0, truncated: false, note: note });
  if (!requestBody) return none('No request body was sent (or the browser exposed none for this request type)');
  if (requestBody.formData) {
    const json = JSON.stringify(requestBody.formData);
    return {
      included: true, content: json, content_type: contentType || null, encoding: 'utf-8',
      size_bytes: json.length, truncated: false,
      note: 'Form fields as JSON; webRequest decodes them; the raw encoded body is not exposed'
    };
  }
  const raw = Array.isArray(requestBody.raw) ? requestBody.raw.filter(p => p && p.bytes) : [];
  if (raw.length > 0) {
    const bytes = mergeChunks(raw.map(p => p.bytes));
    const text = decodeTextBytes(bytes, false);
    if (text !== null) {
      return { included: true, content: text, content_type: contentType || null,
               encoding: 'utf-8', size_bytes: bytes.length, truncated: false };
    }
    if (!includeBinary) {
      return { included: false, content: null, content_type: contentType || null,
               encoding: 'base64', size_bytes: bytes.length, truncated: false,
               note: 'Binary request body; re-request this request_id with include_binary=true to receive it' };
    }
    return { included: true, content: base64FromBytes(bytes), content_type: contentType || null,
             encoding: 'base64', size_bytes: bytes.length, truncated: false };
  }
  if (requestBody.error) return none(`The browser could not read the request body: ${requestBody.error}`);
  // e.g. a file/blob upload: webRequest reports the body exists but hands over no bytes.
  return none('A request body was sent but the browser exposed no readable bytes for it (e.g. a file/blob upload)');
}

// ---- closed shadow roots (Options > Advanced; the logic is closed-roots.js) ----
// The user's switch for reading closed shadow roots, read from storage.local and kept current
// by storage.onChanged, so a change applies to the next call with no reload. It goes to the
// page with every automation call and every read; off, or unreadable, means open roots only.
// A read made with the switch in one position is not served in the other (the cache keeps the
// position it was made under).
const CLOSED_ROOTS = globalThis.BrowserplugClosedRoots
  ? globalThis.BrowserplugClosedRoots.createReader(browser) : null;
async function readClosedRoots() {
  try { return CLOSED_ROOTS ? await CLOSED_ROOTS.get() : false; } catch (e) { return false; }
}

// ---- body censorship glue (Options > General; the logic is body-censor.js) ----
// requests.get_content returns bodies raw unless the user opted in: the "censor secrets"
// toggle and/or custom patterns. The settings are read on EVERY get, so a change applies
// to traffic that is already captured. Neither failure answers raw while censoring may be
// on: a missing module with censoring switched on is refused, and so is a get whose
// settings cannot be read and were never read before.
//
// The settings as last read; null when unknown. A settings change clears it, so a later
// failed read never falls back to a toggle position the user has since changed.
let lastCensorSettings = null;
if (browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes && (changes.censorSecrets || changes.censorPatterns)) {
      lastCensorSettings = null;
    }
  });
}

function censorUnavailable(message) {
  const err = new Error(message);
  err.code = 'CENSOR_UNAVAILABLE';
  return err;
}

// A failed read falls back to the last known settings and, with none, refuses, since
// censoring may be on.
async function readCensorSettings(defaults) {
  try {
    lastCensorSettings = await browser.storage.sync.get(defaults);
  } catch (e) {
    if (!lastCensorSettings) {
      throw censorUnavailable('could not read the body censoring settings '
        + `(${(e && e.message) || e}), so raw bodies are not returned; retry`);
    }
  }
  return lastCensorSettings;
}

async function censorRequestBodies(result) {
  const C = globalThis.BrowserplugBodyCensor;
  if (!C) {
    const raw = await readCensorSettings({ censorSecrets: false, censorPatterns: [] });
    if (raw.censorSecrets === true) {
      throw censorUnavailable('body censoring is switched on in Options but its module did not load; raw bodies are not returned');
    }
    return result;
  }
  C.censorResult(result, C.prepareSettings(await readCensorSettings(C.SETTINGS_DEFAULTS)));
  return result;
}

// Request monitoring handlers
async function handleRequestsAction(id, action, data) {
  try {
    switch (action) {
      // Retroactive inspection from the always-on per-tab rolling log: no
      // pre-armed monitor needed. Summaries only (no bodies); body capture
      // still requires a start_monitoring session.
      case 'requests.recent': {
        const recentTabId = await resolveTabId(data);
        let log = (TAB_REQUESTS.get(recentTabId) || []).slice();
        if (!data.includeStatic) {
          // keep failed static resources; a 404'd script/stylesheet is signal
          log = log.filter(r => !STATIC_TYPES.has(r.type) || (r.status && r.status >= 400) || r.error);
        }
        if (data.filter) {
          try {
            const re = new RegExp(data.filter, 'i');
            log = log.filter(r => re.test(r.url));
          } catch (e) {
            sendError(id, 'INVALID_PARAMETER', `invalid filter regex: ${e.message}`);
            return;
          }
        }
        if (typeof data.sinceMs === 'number') {
          const cutoff = Date.now() - data.sinceMs;
          log = log.filter(r => r.start >= cutoff);
        }
        const total = log.length;
        log = log.slice(-(data.limit || 30));
        sendResponse(id, action, {
          tabId: recentTabId,
          total: total,
          returned: log.length,
          requests: log.map(r => ({
            method: r.method,
            url: r.url,
            type: r.type,
            status: r.status != null ? r.status : (r.error ? null : 'pending'),
            error: r.error,
            durMs: r.end ? Math.round(r.end - r.start) : undefined,
            fromCache: r.fromCache,
            ip: r.ip,
            ageMs: Math.round(Date.now() - r.start)
          }))
        });
        break;
      }

      case 'requests.start_monitoring':
        const monitor_id = `mon_${Date.now()}_${++monitorIdSeq}`;
        const monitorTtl = monitorTtlMs(data.options);
        const monitor = {
          id: monitor_id,
          url_patterns: data.url_patterns || [],
          options: data.options || {},
          tab_id: data.tab_id || null,
          started_at: new Date().toISOString(),
          expires_at: Date.now() + monitorTtl,
          status: 'active'
        };

        // Start actual monitoring
        startWebRequestMonitoring(monitor);

        // Store monitor
        activeMonitors.set(monitor_id, monitor);
        capturedRequests.set(monitor_id, []);
        ensureMonitorSweeper();
        // Arm the page fetch/XHR wrapper for body capture. A no-op for a metadata-only
        // monitor (bodyCaptureArmed stays whatever it was).
        broadcastMonitorState();

        sendResponse(id, action, {
          monitor_id: monitor_id,
          status: 'active',
          started_at: monitor.started_at,
          expires_at: new Date(monitor.expires_at).toISOString(),
          ttl_seconds: Math.round(monitorTtl / 1000),
          url_patterns: monitor.url_patterns,
          options: monitor.options
        });
        break;

      case 'requests.stop_monitoring':
        const monitorToStop = activeMonitors.get(data.monitor_id);
        if (!monitorToStop) {
          const stopState = monitorState(data.monitor_id);
          if (stopState === 'retired') {
            sendError(id, 'MONITOR_NOT_FOUND',
              `Monitor ${data.monitor_id} already ended (${retiredMonitors.get(data.monitor_id).reason}); its captures stay readable until they age out`);
          } else if (stopState === 'expired') {
            sendError(id, 'MONITOR_EXPIRED',
              `Monitor ${data.monitor_id} already ended (${evictedMonitors.get(data.monitor_id).reason}) and its captures have since been evicted`);
          } else {
            sendError(id, 'MONITOR_NOT_FOUND', `Monitor ${data.monitor_id} not found`);
          }
          break;
        }

        // Calculate statistics
        const captured = capturedRequests.get(data.monitor_id) || [];
        const startTime = new Date(monitorToStop.started_at).getTime();
        const stopTime = Date.now();
        const durationSeconds = (stopTime - startTime) / 1000;

        // Retires the monitor and removes the listeners if it was the last active
        // one; its captures stay readable (list/get) for the retention window.
        retireMonitor(data.monitor_id, 'stopped by the client');

        sendResponse(id, action, {
          monitor_id: data.monitor_id,
          status: 'stopped',
          stopped_at: new Date().toISOString(),
          total_requests_captured: captured.length,
          statistics: {
            duration_seconds: durationSeconds,
            requests_per_second: captured.length / Math.max(durationSeconds, 1),
            total_data_size: captured.reduce((sum, req) => sum + (req.response_size_bytes || 0), 0)
          }
        });
        break;

      case 'requests.list_captured': {
        // A monitor that expired (TTL), was retired when the server dropped, or whose
        // retention window has passed must SAY so; answering {total_requests: 0} for
        // any of those reads as "the traffic never happened".
        const listState = monitorState(data.monitor_id);
        if (listState === 'unknown') {
          sendError(id, 'MONITOR_NOT_FOUND',
            `Monitor ${data.monitor_id} not found; it never existed (or the extension was reloaded and lost it)`);
          break;
        }
        if (listState === 'expired') {
          const ev = evictedMonitors.get(data.monitor_id);
          sendError(id, 'MONITOR_EXPIRED',
            `Monitor ${data.monitor_id} ended (${ev.reason}) and its captures have since been evicted; start a new monitor and reproduce the traffic`);
          break;
        }
        const listRetired = retiredMonitors.get(data.monitor_id);
        const monitorRequests = capturedRequests.get(data.monitor_id) || [];

        sendResponse(id, action, Object.assign({
          monitor_id: data.monitor_id,
          status: listState === 'active' ? 'active' : 'stopped',
          total_requests: monitorRequests.length,
          requests: monitorRequests.map(req => ({
            request_id: req.request_id,
            url: req.url,
            method: req.method,
            status_code: req.status_code,
            duration_ms: req.duration_ms,
            timestamp: req.timestamp,
            tab_id: req.tab_id,
            type: req.type,
            error: req.error
          }))
        }, listRetired ? {
          ended_reason: listRetired.reason,
          readable_for_seconds: Math.max(0,
            Math.round((MONITOR_RETENTION_MS - (Date.now() - listRetired.at)) / 1000))
        } : {}));
        break;
      }

      case 'requests.get_content': {
        // Same lifecycle honesty as list_captured (the server always sends monitor_id;
        // the protocol-level tests don't, and then there is nothing to validate against).
        if (data.monitor_id) {
          const getState = monitorState(data.monitor_id);
          if (getState === 'unknown') {
            sendError(id, 'MONITOR_NOT_FOUND',
              `Monitor ${data.monitor_id} not found; it never existed (or the extension was reloaded and lost it)`);
            break;
          }
          if (getState === 'expired') {
            const ev = evictedMonitors.get(data.monitor_id);
            sendError(id, 'MONITOR_EXPIRED',
              `Monitor ${data.monitor_id} ended (${ev.reason}) and its captures have since been evicted; start a new monitor and reproduce the traffic`);
            break;
          }
        }

        const requestDetail = requestDetails.get(data.request_id);
        if (!requestDetail) {
          sendError(id, 'REQUEST_NOT_FOUND',
            `Request ${data.request_id} not found; it was never captured, or it aged out of the bounded capture buffer (the ${REQUEST_DETAILS_MAX} most recent requests)`);
          break;
        }
        // The request is keyed globally, so without this check monitor B's id could
        // fetch a request only monitor A ever captured. Overlapping patterns are
        // legitimate, though; a request captured by BOTH is fetchable through either.
        if (!requestBelongsToMonitor(requestDetail, data.monitor_id)) {
          sendError(id, 'REQUEST_NOT_FOUND',
            `Request ${data.request_id} was not captured by monitor ${data.monitor_id} ` +
            `(it belongs to ${(requestDetail.monitor_ids || [requestDetail.monitor_id]).join(', ')})`);
          break;
        }

        // Extract headers from events
        let requestHeaders = null;
        let responseHeaders = {};
        let requestBody = null;

        for (const event of requestDetail.events) {
          if (event.type === 'onBeforeRequest' && event.requestBody) {
            requestBody = event.requestBody;
          }
          // FIRST hop wins, not last. A redirect chain keeps ONE requestId (so one
          // record) but fires onBeforeSendHeaders per hop, while `url` is stamped once
          // at record creation from the FIRST hop. Taking the last hop's headers
          // therefore reports the credentials sent to the redirect TARGET under the
          // ORIGINAL url; telling the agent that a request to shop.example carried
          // accounts.example's Authorization. Headers and url must describe the same
          // hop; url is the first, so these are too.
          if (event.type === 'onBeforeSendHeaders' && event.requestHeaders
              && requestHeaders === null) {
            requestHeaders = event.requestHeaders.reduce((acc, header) => {
              acc[header.name] = header.value;
              return acc;
            }, {});
          }
          if (event.type === 'onHeadersReceived' && event.responseHeaders) {
            responseHeaders = event.responseHeaders.reduce((acc, header) => {
              acc[header.name] = header.value;
              return acc;
            }, {});
          }
        }
        const responseContentType = pickHeader(responseHeaders, 'content-type') ||
                                    requestDetail.response_content_type || null;
        // Redaction follows the monitor the AGENT asked through (it is that monitor's
        // sensitive_headers policy), falling back to the one that captured it.
        const monitorOfRequest = data.monitor_id || requestDetail.monitor_id;

        // `{}` cannot say WHY it is empty, and "the request sent no headers" is never
        // true; that ambiguity is the whole reason the always-{} bug went unnoticed
        // for the life of the feature. If no hop ever carried them (Firefox does not
        // fire onBeforeSendHeaders for a response served straight from cache), say so
        // rather than implying an empty header set.
        const headersNote = requestHeaders === null
          ? 'Request headers were not captured for this request (no onBeforeSendHeaders '
            + 'fired; typically a response served from cache, or a monitor started '
            + 'after the request was already in flight). This is NOT "the request sent '
            + 'no headers".'
          : undefined;

        const contentResult = {
          request_id: data.request_id,
          monitor_id: monitorOfRequest,
          request_headers: redactHeaders(requestHeaders, monitorOfRequest),
          request_headers_note: headersNote,
          response_headers: redactHeaders(responseHeaders, monitorOfRequest),
          request_body: describeRequestBody(
            requestBody, pickHeader(requestHeaders, 'content-type'), !!data.include_binary),
          response_body: (() => {
            // Direct lookup by requestId: storeNetBody correlated the page wrapper's body to
            // this record when it arrived, so a miss means no capturable body for this
            // request (a url+method+status fallback here once answered with ANOTHER
            // request's body while claiming included:true).
            const rec = capturedResponseBodies.get(data.request_id);
            if (!rec) {
              return {
                included: false,
                content: null,
                content_type: responseContentType,
                encoding: null,
                // What the server said the body weighed, even though we don't hold it.
                size_bytes: requestDetail.response_content_length || 0,
                truncated: false,
                note: requestDetail.body_evicted
                  ? 'The captured body was EVICTED to keep the capture buffers bounded (newer/larger bodies since). The request itself is still listed; re-run it under a fresh monitor to capture the body again.'
                  : noBodyNote(requestDetail)
              };
            }

            const bodyEncoding = rec.encoding || 'utf-8';
            const returned = typeof rec.content_length === 'number'
              ? rec.content_length
              : (rec.response_body || '').length;
            const full = typeof rec.full_size_bytes === 'number' ? rec.full_size_bytes : undefined;
            // size_bytes is what you GET; full_size_bytes is what the body really
            // weighed (Content-Length) when the capture stopped short of it.
            const sizeNote = rec.truncated
              ? ` Truncated at max_body_size: ${returned} bytes returned${full ? ` of ${full}` : ' (the full size is unknown; the server sent no Content-Length)'}.`
              : '';
            // storeNetBody is the ONLY writer of capturedResponseBodies.
            const sourceNote = 'Response body captured via the page fetch/XHR wrapper (fetch/XHR only on this engine).';

            // A base64 blob is worthless in an agent's context window and costs it
            // dearly; withhold it (with the metadata that lets the caller decide)
            // unless the caller explicitly asked for binary.
            if (bodyEncoding === 'base64' && !data.include_binary) {
              return Object.assign({
                included: false,
                content: null,
                content_type: rec.content_type || null,
                encoding: 'base64',
                size_bytes: returned,
                truncated: !!rec.truncated,
                note: 'Binary response body captured (base64); re-request this request_id with include_binary=true to receive it.' + sizeNote
              }, full ? { full_size_bytes: full } : {});
            }

            return Object.assign({
              included: true,
              content: rec.response_body,
              content_type: rec.content_type || null,
              encoding: bodyEncoding,
              size_bytes: returned,
              truncated: !!rec.truncated,
              note: sourceNote + sizeNote
            }, full ? { full_size_bytes: full } : {});
          })()
        };
        await censorRequestBodies(contentResult);
        sendResponse(id, action, contentResult);
        break;
      }

      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown requests action: ${action}`);
    }
  } catch (error) {
    if (error.code) sendError(id, error.code, error.message);
    else sendError(id, 'API_ERROR', `Requests API error: ${error.message}`);
  }
}

// Test helper action handler
//
// The test.* actions read popup, options and storage state and set the closed-roots and
// keep-viewport-tab switches. Production ships config.js with BUILD_CONFIG = null; only the
// test harness bakes testMode: true into its per-session copy of the extension, so a normal
// install refuses them and a WebSocket peer cannot change that (nothing on the wire writes
// config.js). The gate is the chromium tree's: BUILD_CONFIG.testMode, not seeded storage.
async function testHelpersEnabled() {
  return typeof BUILD_CONFIG !== 'undefined' && !!BUILD_CONFIG &&
    typeof BUILD_CONFIG === 'object' && BUILD_CONFIG.testMode === true;
}

const TEST_ACTIONS_REFUSAL = 'test.* actions are test-harness helpers and this build does not have them ' +
  'enabled. They exist only for the integration suite, which starts the browser in a test profile; ' +
  'a normal install refuses them by design. Use the tabs, navigate and page_* tools instead.';

async function handleTestAction(id, action, data) {
  // Fail closed BEFORE the switch: a refusal here means no test.* handler can run, so a new
  // case added below is gated without anyone remembering to gate it.
  if (!(await testHelpersEnabled())) {
    sendError(id, 'TEST_ACTIONS_UNSUPPORTED', `${action}: ${TEST_ACTIONS_REFUSAL}`);
    return;
  }
  try {
    switch (action) {
      case 'test.get_popup_state':
        await handleGetPopupState(id, data);
        break;
        
      case 'test.get_options_state':
        await handleGetOptionsState(id, data);
        break;
        
      case 'test.get_storage_values':
        await handleGetStorageValues(id, data);
        break;
        
      case 'test.validate_ui_sync':
        await handleValidateUISync(id, data);
        break;

      case 'test.set_closed_roots':
        await handleSetClosedRoots(id, data);
        break;

      case 'test.set_keep_viewport_tab':
        await handleSetKeepViewportTab(id, data);
        break;
        


      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown test action: ${action}`);
    }
  } catch (error) {
    console.error(`Error handling test action ${action}:`, error);
    sendError(id, 'TEST_ERROR', `Test action failed: ${error.message}`, { action, error: error.toString() });
  }
}

// Get current popup display state
async function handleGetPopupState(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get({
      hostname: 'localhost',
      port: 8772,
      retryInterval: 5000,
      maxRetries: -1,
      pingTimeout: 5000,
      testPort: null,
      testHostname: null
    });
    
    // Calculate effective values (same logic as popup.js)
    const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
    const effectivePort = storageConfig.testPort || storageConfig.port || 8772;
    const serverUrl = `ws://${effectiveHostname}:${effectivePort}`;
    const hasTestOverrides = storageConfig.testPort !== null || storageConfig.testHostname !== null;
    
    sendResponse(id, 'test.get_popup_state', {
      serverUrl: serverUrl,
      retryInterval: storageConfig.retryInterval,
      maxRetries: storageConfig.maxRetries,
      pingTimeout: storageConfig.pingTimeout,
      hasTestOverrides: hasTestOverrides,
      effectiveHostname: effectiveHostname,
      effectivePort: effectivePort,
      testIndicatorShown: hasTestOverrides,
      storageValues: storageConfig
    });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get popup state: ${error.message}`);
  }
}

// Get current options page display state  
async function handleGetOptionsState(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get({
      hostname: 'localhost',
      port: 8772,
      retryInterval: 5000,
      maxRetries: -1,
      pingTimeout: 5000,
      testPort: null,
      testHostname: null
    });
    
    // Calculate display values (same logic as options.js)
    const displayHostname = storageConfig.testHostname || storageConfig.hostname;
    const displayPort = storageConfig.testPort || storageConfig.port;
    const webSocketUrl = `ws://${displayHostname}:${displayPort}`;
    const hasTestOverrides = storageConfig.testPort !== null || storageConfig.testHostname !== null;
    
    sendResponse(id, 'test.get_options_state', {
      displayHostname: displayHostname,
      displayPort: displayPort,
      retryInterval: storageConfig.retryInterval,
      maxRetries: storageConfig.maxRetries,
      pingTimeout: storageConfig.pingTimeout,
      webSocketUrl: webSocketUrl,
      hasTestOverrides: hasTestOverrides,
      testOverrideWarningShown: hasTestOverrides,
      storageValues: storageConfig
    });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get options state: ${error.message}`);
  }
}

// Get raw storage values
async function handleGetStorageValues(id, data) {
  try {
    const storageConfig = await browser.storage.sync.get();
    sendResponse(id, 'test.get_storage_values', storageConfig);
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to get storage values: ${error.message}`);
  }
}

// Switch the reading of closed shadow roots on or off, as the Options > Advanced checkbox does
// (storage.local; the reader in closed-roots.js hears it through storage.onChanged).
async function handleSetClosedRoots(id, data) {
  try {
    const enabled = !!(data && data.enabled === true);
    await browser.storage.local.set({ [globalThis.BrowserplugClosedRoots.KEY]: enabled });
    sendResponse(id, 'test.set_closed_roots', { enabled });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to set the closed roots switch: ${error.message}`);
  }
}

// Switch "keep the viewport tab open after a multi-size screenshot" on or off, as the Options card
// does (storage.sync; the reader in viewports.js hears it through storage.onChanged).
async function handleSetKeepViewportTab(id, data) {
  try {
    const keep = !!(data && data.keep === true);
    await browser.storage.sync.set({ [globalThis.BrowserplugViewports.KEEP_KEY]: keep });
    sendResponse(id, 'test.set_keep_viewport_tab', { keep });
  } catch (error) {
    sendError(id, 'STORAGE_ERROR', `Failed to set the keep-viewport-tab switch: ${error.message}`);
  }
}

// Validate UI-storage synchronization
async function handleValidateUISync(id, data) {
  try {
    const { expectedValues } = data;
    
    // Get current storage values
    const storageConfig = await browser.storage.sync.get();
    
    // Get popup state
    const popupState = await getPopupStateForValidation(storageConfig);
    
    // Get options state  
    const optionsState = await getOptionsStateForValidation(storageConfig);
    
    // Check storage matches expected values
    let storageMatches = true;
    const issues = [];
    
    if (expectedValues) {
      for (const [key, expectedValue] of Object.entries(expectedValues)) {
        if (storageConfig[key] !== expectedValue) {
          storageMatches = false;
          issues.push(`Storage ${key}: expected ${expectedValue}, got ${storageConfig[key]}`);
        }
      }
    }
    
    // Validate popup displays correct effective values
    const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
    const effectivePort = storageConfig.testPort || storageConfig.port || 8772;
    
    const popupSyncValid = popupState.effectiveHostname === effectiveHostname && 
                          popupState.effectivePort === effectivePort;
    
    const optionsSyncValid = optionsState.displayHostname === effectiveHostname &&
                            optionsState.displayPort === effectivePort;
    
    if (!popupSyncValid) {
      issues.push(`Popup sync invalid: expected ${effectiveHostname}:${effectivePort}, got ${popupState.effectiveHostname}:${popupState.effectivePort}`);
    }
    
    if (!optionsSyncValid) {
      issues.push(`Options sync invalid: expected ${effectiveHostname}:${effectivePort}, got ${optionsState.displayHostname}:${optionsState.displayPort}`);
    }
    
    sendResponse(id, 'test.validate_ui_sync', {
      popupSyncValid: popupSyncValid,
      optionsSyncValid: optionsSyncValid,
      storageMatches: storageMatches,
      effectiveValues: {
        hostname: effectiveHostname,
        port: effectivePort
      },
      issues: issues
    });
  } catch (error) {
    sendError(id, 'VALIDATION_ERROR', `Failed to validate UI sync: ${error.message}`);
  }
}

// Helper function for validation
async function getPopupStateForValidation(storageConfig) {
  const effectiveHostname = storageConfig.testHostname || storageConfig.hostname || 'localhost';
  const effectivePort = storageConfig.testPort || storageConfig.port || 8772;
  
  return {
    effectiveHostname,
    effectivePort,
    hasTestOverrides: storageConfig.testPort !== null || storageConfig.testHostname !== null
  };
}

// Helper function for validation
async function getOptionsStateForValidation(storageConfig) {
  const displayHostname = storageConfig.testHostname || storageConfig.hostname;
  const displayPort = storageConfig.testPort || storageConfig.port;
  
  return {
    displayHostname,
    displayPort,
    hasTestOverrides: storageConfig.testPort !== null || storageConfig.testHostname !== null
  };
}

// ✅ INITIALIZATION: Load config and connect automatically after loading completes
// This ensures storage configuration is fully loaded before connection attempts
console.log('🚀 Extension starting - loading configuration...');

// Initialize extension: load config then connect
async function initializeExtension() {
  try {
    console.log('🚀 Initializing extension...');
    updateActionIndicator(); // show an initial toolbar state immediately
    console.log('📍 BEFORE loadConfig() - CONFIG:', JSON.stringify(CONFIG, null, 2));

    await loadConfig();

    console.log('✅ Configuration loaded successfully');
    console.log('📍 AFTER loadConfig() - CONFIG:', JSON.stringify(CONFIG, null, 2));

    // Connect after config load
    console.log('🔌 Connecting to MCP server...');
    connectToMCPServer();

  } catch (error) {
    console.error('❌ Failed to initialize extension:', error);
    // A refused bake is final: retrying every second only spammed the console and kept the
    // toolbar on "Connecting to ws://localhost:null…" (measured in Safari 27.0.1).
    if (error && error.code === 'CONFIG_REFUSED') {
      setConnectionPhase('stopped');
      // The hover says why; nothing after this changes the phase (the watchdog and Reconnect stop
      // in connectToMCPServer), so the title stays.
      try { browser.browserAction.setTitle({ title: 'BrowserPlug: Not started: ' + configRefused }); } catch (e) { /* teardown */ }
      return;
    }
    console.log('🔄 Will retry initialization in 1 second...');
    setTimeout(() => {
      initializeExtension();
    }, 1000);
  }
}

// Start initialization
initializeExtension();

// Self-heal watchdog: even if the retry loop ever stops, or the background page was
// suspended/revived, periodically ensure we're connected and re-initiate if not. This
// means the extension reconnects on its own after a server restart; no manual Reconnect.
try {
  browser.alarms.create('browserplug-reconnect-watchdog', { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'browserplug-reconnect-watchdog') return;
    if (stoppedByUser) return; // user explicitly stopped; don't auto-revive
    if (!websocket || websocket.readyState !== WebSocket.OPEN) {
      console.log('⏰ Watchdog: not connected; re-initiating connection');
      journalNote('reconnect', { reason: 'watchdog' });
      retryAttempts = 0;
      connectToMCPServer();
    } else {
      // Connected: refresh diagnostic state (e.g. file-access opt-in) on /health
      sendExtensionHello();
      // Safety net: if the health-probe interval was ever lost (e.g. background
      // page revived), make sure it's running again.
      if (!healthProbeTimer) startHealthProbe();
    }
  });
} catch (e) {
  console.error('Could not set up reconnect watchdog:', e);
}

// --- UI surface routing ----------------------------------------------------
// The toolbar button can open the BrowserPlug interface (popup/popup.html) in one of these
// surfaces, chosen in the options page ("uiSurface" in storage.sync):
//   popup    - the default browser_action panel (closes on blur) (default)
//   tab      - the interface opened as an ordinary tab
// Safari has no sidebar (no sidebarAction, no sidePanel), and the port offers no detached window
// (windows.create type 'popup' does work there, measured, but the contract is popup and tab),
// so those two values, which another browser may have synced in, read as 'popup' here and the
// options page does not offer them (effectiveUiSurface). For 'tab' we
// clear the browser_action popup so that browserAction.onClicked fires and we can route the
// click ourselves.
let uiSurface = 'popup';

// uiSurface is a SYNCED key, so this browser can inherit a surface it cannot show. Decide it
// locally rather than writing 'popup' back to storage: this browser must not overwrite
// another one's choice to fix its own platform.
function effectiveUiSurface() {
  return uiSurface === 'tab' ? 'tab' : 'popup';
}

function applyUiSurface() {
  const ba = browser.browserAction;
  if (!ba || !ba.setPopup) return;
  try {
    // '' → onClicked fires; a URL → the browser opens that panel itself.
    ba.setPopup({ popup: effectiveUiSurface() === 'popup' ? 'popup/popup.html' : '' });
  } catch (e) {
    console.error('applyUiSurface failed:', e);
  }
}

async function openInterfaceTab() {
  const url = browser.runtime.getURL('popup/popup.html');
  try {
    let existing = [];
    try { existing = await queryTabs({ url }); } catch (e) { /* fall back to create */ }
    if (existing && existing.length) {
      await browser.tabs.update(existing[0].id, { active: true });
      if (existing[0].windowId != null) {
        await browser.windows.update(existing[0].windowId, { focused: true });
      }
      return;
    }
    await browser.tabs.create({ url });
  } catch (e) {
    console.error('openInterfaceTab failed:', e);
  }
}

if (browser.browserAction && browser.browserAction.onClicked) {
  browser.browserAction.onClicked.addListener(() => {
    // Only fires when the popup is cleared (the effective surface is not 'popup'); it reads
    // the effective value so the routing and the popup registration can never disagree
    // about which surface is in force.
    const surface = effectiveUiSurface();
    if (surface === 'tab') openInterfaceTab();   // the only surface that clears the popup
  });
}

// React live when the surface is changed in the options page.
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.uiSurface) {
    uiSurface = changes.uiSurface.newValue || 'popup';
    applyUiSurface();
  }
});

// Load the persisted surface and apply it (independent of the MCP connection, so
// the toolbar button behaves correctly even before/without a server).
(async () => {
  try {
    const { uiSurface: s } = await browser.storage.sync.get({ uiSurface: 'popup' });
    uiSurface = s || 'popup';
  } catch (e) {
    console.error('Loading uiSurface failed:', e);
  }
  applyUiSurface();
})();

// --- Toolbar-button context menu -------------------------------------------
// Add an "Options" item to the right-click menu of our toolbar button so the
// options page is reachable from the button itself (it opens options_ui). In a Manifest V2
// Safari extension the namespace is `contextMenus` (there is no `menus`), and
// contexts: ['browser_action'] is valid there (measured; in V3 it is 'action').
const toolbarMenus = browser.menus || browser.contextMenus;
if (toolbarMenus && toolbarMenus.create) {
  const OPTIONS_MENU_ID = 'browserplug-open-options';
  try {
    toolbarMenus.create({
      id: OPTIONS_MENU_ID,
      title: browser.i18n.getMessage('toolbarMenuOptions') || 'Options',
      contexts: ['browser_action'],
    });
  } catch (e) {
    console.error('Creating toolbar context menu failed:', e);
  }
  listen(toolbarMenus.onClicked, (info) => {
    if (info.menuItemId === OPTIONS_MENU_ID) {
      browser.runtime.openOptionsPage().catch((e) =>
        console.error('openOptionsPage failed:', e));
    }
  });
}

// ---- viewports (multi-size screenshots; the logic is viewports.js) ----
// page_screenshot(viewports=[...]) opens a HARNESS tab on the page's origin, replaces its
// document with a shell of one iframe per size (viewports.js builds it), and takes the
// pictures the server's layout asks for. One harness per source tab: the registry maps the
// source tab to it, and a harness tab to its record. The harness is a background tab; the
// user's own tab is only moved aside for a moment. Safari draws the pieces with
// captureVisibleTab, the chromium tree's way: the harness is made the active tab of its window,
// the frames are staged (viewports.js) so that one screen holds a block of every frame that
// still has a slice, and one capture shoots the pass. The previous tab is put back afterwards.
//
// Calls for one source tab run one after another (viewportSerial): the shell, the frames'
// scroll positions and the registry are shared state, and two builds at once opened two tabs.
// A call that outlives its time limit is told to stop (run.aborted), so it does not go on
// working after the caller has been answered.
const VPORTS = globalThis.BrowserplugViewports || null;
const KEEP_VIEWPORT_TAB = VPORTS ? VPORTS.createReader(browser) : null;
async function readKeepViewportTab() {
  try { return KEEP_VIEWPORT_TAB ? await KEEP_VIEWPORT_TAB.get() : true; } catch (e) { return true; }
}

const VIEWPORT_HARNESS = new Map();      // harness tab id -> record (below)
const VIEWPORT_BY_SOURCE = new Map();    // source tab id -> harness tab id
const VIEWPORT_TOUCH = new Map();        // origin -> {users: Set of harness tab ids, ready: Promise of the registration}
const VIEWPORT_FRAME_REQS = new Map();   // harness tab id -> Map(frame id -> {state: pending|done|error, error})
const VIEWPORT_QUEUES = new Map();       // source tab id -> the tail of its queue of calls
const VIEWPORT_PREPARE_MS = 45000;       // each under the server's 90 s request timeout
const VIEWPORT_CAPTURE_MS = 40000;
const VIEWPORT_SOFT_MARGIN_MS = 8000;    // capture stops taking pictures this long before its hard limit and draws what it has
const VIEWPORT_LOAD_MS = 15000;          // how long the frames get to load
const VIEWPORT_STUCK_MS = 3000;          // frames still blank after this: the seed may forbid frames
const VIEWPORT_GRACE_MS = 600;           // request events can arrive late: wait this long before calling frames refused
const VIEWPORT_STEP_MS = 10000;          // one in-page step
const VIEWPORT_MAX_KEPT = 4;             // harness tabs kept open per browser

// A record: {harnessTabId, sourceTabId, sourceUrl, origin, want: [requested frames],
// frames: [what the last probe saw], touchOrigin, seedIndex: which seed document the shell is
// on, token: a random string written into the shell, which is how we know the tab is still ours,
// gen: which build of the shell, touchOk: Set of the touch frames verified as faked, lastUsed,
// owner: the call using the record now (null when none)}.

function viewportError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const viewportSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A call that ran past its limit has been answered already; it stops at the next step.
function viewportCheck(run) {
  if (run && run.aborted) {
    throw viewportError('VIEWPORT_STALLED', 'the multi-size screenshot was abandoned: it ran past its time limit');
  }
}

// `work(run)` bounded by `ms`; on expiry the run is told to stop. The run knows when it started
// and how long it has, so a step can work out how much of its hard limit is left.
function viewportBounded(work, ms, label) {
  const run = { aborted: false, startedAt: Date.now(), ms };
  return VPORTS.within(work(run), ms, label).catch((e) => {
    if (e && e.code === 'VIEWPORT_STALLED') run.aborted = true;
    throw e;
  });
}

// One call at a time per key. A failed call does not block the next. A call gives up its place
// when it is done or when `ms` have passed since IT started (not since it was queued), whichever
// is first: a call that hangs inside the browser must not hold every later call for this tab
// behind it for good, and a call waiting its turn must not release the one running before it.
function viewportSerial(key, fn, ms) {
  let work;
  const tail = (VIEWPORT_QUEUES.get(key) || Promise.resolve()).then(() => {
    work = Promise.resolve().then(fn);
    let timer;
    const expiry = new Promise((resolve) => { timer = setTimeout(resolve, ms > 0 ? ms : VIEWPORT_CAPTURE_MS); });
    return Promise.race([work.then(() => {}, () => {}), expiry]).then(() => clearTimeout(timer));
  });
  VIEWPORT_QUEUES.set(key, tail);
  tail.then(() => { if (VIEWPORT_QUEUES.get(key) === tail) VIEWPORT_QUEUES.delete(key); });
  return tail.then(() => work);
}

// Any page tool that names a harness tab counts as using it (resolveTabId calls this), so the
// limit on kept tabs never closes one the agent is working in.
function viewportTouched(tabId) {
  const rec = VIEWPORT_HARNESS.get(tabId);
  if (rec) rec.lastUsed = Date.now();
}

// A call takes a record when it starts using it and gives it back when it is done. Only the call
// that holds a record may close it, so a call that was abandoned (and answered long ago) and finds
// that a later call has taken the record leaves its tab alone. A record with a holder is in use.
function viewportHold(rec) {
  const held = {};
  rec.owner = held;
  return held;
}

function viewportRelease(rec, held) {
  if (rec.owner === held) rec.owner = null;
  rec.lastUsed = Date.now();
}

// A random string for one harness, written into its shell. It is how the tab is known as ours.
function viewportToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Run one of viewports.js's page functions in the harness tab (gecko: extension world).
async function viewportPage(tabId, fn, arg) {
  const results = await executeScriptWithRetry(tabId, { code: VPORTS.pageCode(fn, arg) });
  return results && results[0];
}

// What the frames' requests are doing, which the page cannot see: pending (the server has not
// answered), done, or failed with the reason (a server that forbids framing). A frame with no
// request at all never left the harness: its holder refused it.
// Safari types a frame's request "main_frame" (measured) and gives it a parentFrameId that
// does not match webNavigation's, so a request of a harness tab counts as a frame's when it is
// "sub_frame" or a "main_frame" of a frame other than the top one, and its parent is taken to
// be the harness itself (the frames of a shell are direct children of the top frame).
function viewportFrameRequest(d) {
  if (!VIEWPORT_HARNESS.has(d.tabId)) return null;
  if (requestType(d) !== 'sub_frame') return null;
  return { parent: d.type === 'sub_frame' ? d.parentFrameId : 0 };
}
function viewportNoteRequest(d, state) {
  const frame = viewportFrameRequest(d);
  if (!frame) return;
  let reqs = VIEWPORT_FRAME_REQS.get(d.tabId);
  if (!reqs) { reqs = new Map(); VIEWPORT_FRAME_REQS.set(d.tabId, reqs); }
  const before = reqs.get(d.frameId) || {};
  // A new request for the frame starts without the header of the one before it.
  reqs.set(d.frameId, { state, error: state === 'error' ? d.error : before.error,
                        guard: state === 'pending' ? undefined : before.guard, parent: frame.parent });
}

// The framing header a frame's response carried (X-Frame-Options, or a frame-ancestors rule), so a
// refused frame can name it. The request error alone is "ERR_BLOCKED_BY_RESPONSE" on Chromium.
function viewportNoteHeaders(d) {
  const frame = viewportFrameRequest(d);
  if (!frame) return;
  let reqs = VIEWPORT_FRAME_REQS.get(d.tabId);
  if (!reqs) { reqs = new Map(); VIEWPORT_FRAME_REQS.set(d.tabId, reqs); }
  const before = reqs.get(d.frameId) || {};
  reqs.set(d.frameId, { state: before.state || 'pending', error: before.error,
                        guard: VPORTS.framingGuard(d.responseHeaders) || undefined, parent: frame.parent });
}
// No `types` filter: the frames' requests are not typed "sub_frame" on Safari, so the filter
// cannot say which requests are frames' and every request of every tab reaches these listeners.
// Gecko registered them once with types: ['sub_frame']; here they exist only while a harness
// does (syncViewportWatch, called wherever VIEWPORT_HARNESS changes), so the browser pays for the
// four listeners, one of them asking for response headers, only while a multi-size screenshot has
// a harness tab open. Filtering inside is the fallback that remains while one is: the first line
// of each handler drops a request of a tab that is not a harness.
const VIEWPORT_REQUEST_FILTER = { urls: ['<all_urls>'] };
const viewportWatchers = [
  [browser.webRequest.onBeforeRequest, (d) => viewportNoteRequest(d, 'pending'), []],
  [browser.webRequest.onCompleted, (d) => viewportNoteRequest(d, 'done'), []],
  [browser.webRequest.onErrorOccurred, (d) => viewportNoteRequest(d, 'error'), []],
  [browser.webRequest.onHeadersReceived, viewportNoteHeaders, [['responseHeaders']]]
];
let viewportWatching = false;
function syncViewportWatch() {
  const want = VIEWPORT_HARNESS.size > 0;
  if (want === viewportWatching) return;
  viewportWatching = want;
  for (const [event, handler, extra] of viewportWatchers) {
    if (!event) continue;
    if (want) event.addListener(handler, VIEWPORT_REQUEST_FILTER, ...extra);
    else event.removeListener(handler);
  }
}

// What the requests say about one frame (`frame` is the probe's row for it). A frame the
// background has no id for has no request of its own to find: Chrome cannot run a script in the
// error page of a refused frame, so the id never comes. Every frame of a harness loads the same
// address, so such a frame is given the refusal of the last direct child of the harness that was
// refused (an error, or a framing header on its response). Frames inside the frames (parent not
// the top frame) never count, and neither does a frame that loaded.
function viewportFrameReq(tabId, frame) {
  const reqs = VIEWPORT_FRAME_REQS.get(tabId);
  if (!reqs || !frame) return undefined;
  const own = typeof frame.frameId === 'number' ? reqs.get(frame.frameId) : undefined;
  if (own || frame.state === 'ready') return own;
  let refusal;
  reqs.forEach((req) => { if (req.parent === 0 && (req.state === 'error' || req.guard)) refusal = req; });
  return refusal;
}

function viewportFrameError(tabId, frame) {
  const req = viewportFrameReq(tabId, frame);
  return req && req.state === 'error' ? req.error : undefined;
}

function viewportFrameGuard(tabId, frame) {
  const req = viewportFrameReq(tabId, frame);
  return req && req.guard ? req.guard : undefined;
}

// The touch content script is registered once per origin, for as long as any harness with a
// touch frame uses it. The entry is created before the registration finishes, so a second
// harness on the same origin joins it instead of registering again.
function viewportTouchOff(origin, tabId) {
  const entry = VIEWPORT_TOUCH.get(origin);
  if (!entry) return;
  entry.users.delete(tabId);
  if (entry.users.size) return;
  VIEWPORT_TOUCH.delete(origin);
  entry.ready.then((reg) => (reg && reg.unregister ? reg.unregister() : null)).catch(() => {});
}

async function viewportTouchOn(origin, tabId, warnings) {
  // Touch emulation needs a script registered for the harness origin's NEXT documents
  // (allFrames, document_start). Gecko does it with contentScripts.register; Safari's
  // Manifest V2 has no contentScripts namespace (and scripting.registerContentScripts is V3),
  // so @touch frames are plain frames and the caller is told.
  if (!(browser.contentScripts && typeof browser.contentScripts.register === 'function')) {
    warnings.push('touch emulation is unavailable on Safari (it cannot register a script for the ' +
      'next documents of a site), so @touch frames are plain');
    return false;
  }
  let entry = VIEWPORT_TOUCH.get(origin);
  if (!entry) {
    entry = { users: new Set(), ready: null };
    entry.ready = Promise.resolve().then(() => browser.contentScripts.register({
      matches: [VPORTS.touchPattern(origin)], js: [{ file: VPORTS.TOUCH_FILE }],
      allFrames: true, runAt: 'document_start'
    }));
    VIEWPORT_TOUCH.set(origin, entry);
  }
  entry.users.add(tabId);
  try {
    await entry.ready;
    return true;
  } catch (e) {
    entry.users.delete(tabId);
    if (!entry.users.size && VIEWPORT_TOUCH.get(origin) === entry) VIEWPORT_TOUCH.delete(origin);
    warnings.push('touch emulation is unavailable, so @touch frames are plain: ' + ((e && e.message) || e));
    return false;
  }
}

function viewportForget(rec) {
  VIEWPORT_HARNESS.delete(rec.harnessTabId);
  syncViewportWatch();
  if (VIEWPORT_BY_SOURCE.get(rec.sourceTabId) === rec.harnessTabId) VIEWPORT_BY_SOURCE.delete(rec.sourceTabId);
  VIEWPORT_FRAME_REQS.delete(rec.harnessTabId);
  if (rec.touchOrigin) viewportTouchOff(rec.touchOrigin, rec.harnessTabId);
  rec.touchOrigin = null;
}

// A closed tab is forgotten: a harness with its registry entry and touch registration, a
// source tab as the key of its harness (the harness stays and keeps its URL).
browser.tabs.onRemoved.addListener((tabId) => {
  const rec = VIEWPORT_HARNESS.get(tabId);
  if (rec) viewportForget(rec);
  VIEWPORT_BY_SOURCE.delete(tabId);
});

async function viewportTabOrNull(tabId) {
  try { return await getTab(tabId); } catch (e) { return null; }
}

// Is this tab a harness of ours right now? The tab screenshot asks before it captures anything:
// a tab that is one is not photographed as a page, the server shoots its frames. A tab that is
// not ours any more is forgotten; one that cannot be read just now is treated as an ordinary tab.
async function viewportIsHarness(tabId) {
  const rec = VIEWPORT_HARNESS.get(tabId);
  if (!rec) return false;
  try {
    if ((await viewportOwnership(rec)) !== 'foreign') return true;
    viewportForget(rec);
  } catch (e) { /* could not tell */ }
  return false;
}

// Wait for the tab's navigation to commit and its load to finish, bounded.
async function viewportLoad(tabId, since, url) {
  const c = await waitForCommit(tabId, since, 8000, url);
  if (!c.committed) {
    throw viewportError('VIEWPORT_HARNESS_FAILED', 'the viewport tab did not load ' + url +
      (c.navError ? ' (' + humanizeNetError(c.navError) + ')' : ''));
  }
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const tab = await viewportTabOrNull(tabId);
    if (!tab || tab.status === 'complete') break;
    await viewportSleep(100);
  }
}

// Open the harness tab on the first seed that loads: next to the source, in its window. Never in
// the source's container: the tab object shows its cookieStoreId, but tabs.create refuses one
// ("No permission for cookieStoreId") without the cookies permission, which BrowserPlug does not
// request, so the tab always opens in the default container. A seed that does not load is closed
// again before the next is tried.
async function viewportOpenTab(source, seeds) {
  const proxy = TAB_PROXY.get(source.id) || null;
  let last = null;
  for (let i = 0; i < seeds.length; i++) {
    const since = Date.now();
    const opts = { active: false, url: proxy ? 'about:blank' : seeds[i] };
    if (typeof source.windowId === 'number') opts.windowId = source.windowId;
    if (typeof source.index === 'number') opts.index = source.index + 1;
    const tab = await siteGuard(() => browser.tabs.create(opts), 'tabs.create');
    try {
      if (proxy) {
        // Same routing as the source, or the harness would load from the direct path.
        ensureProxyListener();
        setTabProxy(tab.id, proxy);
        forgetOwnNavigation(tab.id);
        await siteGuard(() => browser.tabs.update(tab.id, { url: seeds[i] }), 'tabs.update');
      }
      await viewportLoad(tab.id, since, seeds[i]);
      return { tab, seedIndex: i };
    } catch (e) {
      last = e;
      try { await browser.tabs.remove(tab.id); } catch (e2) { /* already gone */ }
    }
  }
  throw last || viewportError('VIEWPORT_HARNESS_FAILED', 'no viewport tab could be opened');
}

// Put the shell into the harness tab. The tab has to be ours: just opened here, or checked by
// viewportOwnership. Seeds are tried in order from `from`: the first is a script-free file on
// the origin, the second the page itself. In place first (no `from`) for a tab that already
// shows a seed.
async function viewportBuildShell(rec, seeds, from) {
  rec.gen = (rec.gen || 0) + 1;
  rec.touchOk = new Set();
  const cfg = { origin: rec.origin, sourceUrl: rec.sourceUrl, frames: rec.want, gen: rec.gen, token: rec.token };
  let last = null;
  const attempt = async () => {
    try { last = await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.installShell, cfg), VIEWPORT_STEP_MS, 'building the viewport shell'); }
    catch (e) { last = { ok: false, reason: (e && e.message) || String(e) }; }
    return !!(last && last.ok);
  };
  const done = () => last;
  VIEWPORT_FRAME_REQS.delete(rec.harnessTabId);
  if (from == null && await attempt()) return done();
  for (let i = from || 0; i < seeds.length; i++) {
    try {
      const since = Date.now();
      forgetOwnNavigation(rec.harnessTabId);
      await siteGuard(() => browser.tabs.update(rec.harnessTabId, { url: seeds[i] }), 'tabs.update');
      await viewportLoad(rec.harnessTabId, since, seeds[i]);
      rec.seedIndex = i;
    } catch (e) { last = { ok: false, reason: (e && e.message) || String(e) }; continue; }
    if (await attempt()) return done();
  }
  throw viewportError('VIEWPORT_HARNESS_FAILED', 'could not build the viewport frames on ' + rec.origin +
    ': ' + ((last && last.reason) || 'unknown') + '. The extension may not be allowed to run scripts on that site.');
}

// Read the harness tab. A page that answers without our token is somebody else's: the user
// navigated the tab, or a page took it over (NOT_A_VIEWPORT_TAB). Any other failure is the
// browser not answering, which says nothing about whose the tab is.
async function viewportProbe(rec) {
  const probe = await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.probeFrames), VIEWPORT_STEP_MS, 'reading the viewport frames');
  if (!probe || !probe.shell || probe.token !== rec.token) {
    throw viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + rec.harnessTabId + ' no longer shows its viewport frames ' +
      '(it was navigated away). Take the screenshot again on the source tab to build it anew.');
  }
  return probe;
}

// Whose is this tab? 'ours': it shows our shell (the page we can read has our token). 'revive':
// the browser unloaded it (discarded), so there is nothing to read; it is loaded onto its seed
// again and rebuilt. 'foreign': gone, a privileged page, or a page we can read that lacks our
// token: left alone, never rebuilt in and never closed. When the tab cannot be read for any other
// reason nothing is known, so the call fails with VIEWPORT_STALLED and changes nothing.
async function viewportOwnership(rec) {
  const tab = await viewportTabOrNull(rec.harnessTabId);
  if (!tab) return 'foreign';
  if (tab.discarded || tab.status === 'unloaded') return 'revive';
  if (isPrivilegedUrl(tab.url)) return 'foreign';
  try {
    await viewportProbe(rec);
    return 'ours';
  } catch (e) {
    if (e && e.code === 'NOT_A_VIEWPORT_TAB') return 'foreign';
    throw viewportError('VIEWPORT_STALLED', 'Tab ' + rec.harnessTabId + ' could not be read just now (' +
      ((e && e.message) || e) + '), so nothing was changed. Try again in a moment.');
  }
}

// Close a registered harness, but only if this call still holds it and the tab is ours just now.
// A tab the user took over is forgotten and left open. Says whether it was closed.
async function viewportCloseIfOurs(rec, held) {
  if (rec.owner !== held) return false;
  const state = await viewportOwnership(rec);
  if (rec.owner !== held) return false;
  if (state === 'foreign') {
    viewportForget(rec);
    return false;
  }
  await viewportClose(rec);
  return true;
}

// Load a harness the browser unloaded back onto its seed and build the shell again for the sizes
// it had, then check touch again.
async function viewportRevive(rec, run, warnings) {
  await viewportBuildShell(rec, VPORTS.seedUrls(rec.sourceUrl), rec.seedIndex || 0);
  viewportCheck(run);
  const waited = await viewportWaitLoaded(rec, VIEWPORT_LOAD_MS, run);
  await viewportMeasure(rec, waited.waitedMs, waited.probe);
  if (rec.touchOrigin) await viewportVerifyTouch(rec, warnings, run);
}

// A harness that is going to be used: refuse one that is not ours, revive one that needs it.
async function viewportEnsure(rec, run, warnings) {
  const state = await viewportOwnership(rec);
  if (state === 'foreign') {
    viewportForget(rec);
    throw viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + rec.harnessTabId + ' no longer shows its viewport frames ' +
      '(it was navigated away). Take the screenshot again on the source tab to build it anew.');
  }
  if (state === 'revive') await viewportRevive(rec, run, warnings);
}

// What page_act says when the server believed the tab was a harness and it is not (any more).
function viewportGone(tabId) {
  return viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + tabId + ' is no longer a viewport tab (it was closed or ' +
    'navigated away), so nothing was done in it. Build it again with page_screenshot(viewports=[...]) on the source tab.');
}

// page_act with expectHarness and a frame_id: the server believes this tab is a harness. If it is
// not ours any more, or was unloaded (its frames have new ids), no step is run. Without a frame_id
// the mirror makes the same check itself once its turn in the queue comes.
async function viewportExpectHarness(tabId) {
  const rec = VIEWPORT_HARNESS.get(tabId);
  if (!rec) throw viewportGone(tabId);
  const state = await viewportOwnership(rec);
  if (state === 'foreign') { viewportForget(rec); throw viewportGone(tabId); }
  if (state === 'revive') {
    throw viewportError('NOT_A_VIEWPORT_TAB', 'The viewport tab ' + tabId + ' was unloaded, so its frames have new ids. ' +
      'Shoot it again with page_screenshot(tab_id=' + tabId + ') to rebuild it, then act again.');
  }
}

// Poll until no frame is still loading, or `ms` have passed. `stuck` is true when no frame got
// anywhere because its holder refused it: each is blank with no request made for it, or failed
// on the holder's Content-Security-Policy, or is unreadable with no request at all. A frame
// whose request is pending (a slow server) is not stuck. That is what a seed document whose
// policy forbids frames looks like (Firefox leaves the frame on about:blank and makes no
// request), and a reason to try the page itself as the seed.
async function viewportWaitLoaded(rec, ms, run) {
  const t0 = Date.now();
  for (;;) {
    viewportCheck(run);
    const probe = await viewportProbe(rec);
    const waitedMs = Date.now() - t0;
    const blank = (f) => {
      const req = viewportFrameReq(rec.harnessTabId, f);
      if (req && req.state === 'pending') return false;
      if (req && req.state === 'error') return /BLOCKED_BY_CSP|CSP_FRAME_SRC|FRAME_SRC/i.test(req.error || '');
      if (req) return false;
      return (f.state === 'loading' && (!f.url || f.url === 'about:blank')) || f.state === 'unreachable';
    };
    const stuck = probe.frames.length > 0 && probe.frames.every(blank);
    const loading = probe.frames.some((f) => f.state === 'loading');
    // The request events of a failing frame trail the page by a moment, so "refused" needs a
    // short grace before it is believed, and a frame that is still loading a longer one.
    const proven = stuck && waitedMs >= (loading ? VIEWPORT_STUCK_MS : VIEWPORT_GRACE_MS);
    if ((!loading && !stuck) || waitedMs >= ms || proven) {
      viewportCheck(run);     // a call that was abandoned while the probe was out goes no further (no rebuild, no measure)
      return { probe, waitedMs, stuck };
    }
    await viewportSleep(150);
  }
}

// Read every frame and store the result on the record.
async function viewportMeasure(rec, waitedMs, probeIn) {
  const probe = probeIn || await viewportProbe(rec);
  let known = [];
  try { known = (await getFrames(rec.harnessTabId)) || []; } catch (e) { /* url stays unknown */ }
  rec.laid = probe.laid;
  rec.frames = rec.want.map((want) => {
    const seen = probe.frames.find((f) => f.index === want.index);
    const frameId = seen && seen.frameId;
    const urlRow = known.find((k) => k.frameId === frameId);
    return VPORTS.frameReport(want, seen, {
      url: urlRow && urlRow.url, error: viewportFrameError(rec.harnessTabId, seen),
      guard: viewportFrameGuard(rec.harnessTabId, seen), origin: rec.origin, waitedMs
    });
  });
  viewportMarkTouch(rec);
  return rec.frames;
}

// A touch frame says whether the fake verifiably took effect (a plain frame says nothing), so
// the server does not have to read a warning to know. A frame that failed to load is not faked.
function viewportMarkTouch(rec) {
  for (const f of rec.frames) {
    if (f.touch) f.touchApplied = !!(f.ok && rec.touchOk && rec.touchOk.has(f.index));
  }
}

// A read that must not fail the call it is part of: on an error it warns and answers null.
async function viewportTouchSafe(rec, warnings) {
  try { return await viewportTouchNow(rec); } catch (e) {
    warnings.push('could not check touch emulation: ' + ((e && e.message) || e));
    return null;
  }
}

// Which touch frames are faked right now, read the way the page reads its own navigator.
async function viewportTouchNow(rec) {
  const want = rec.frames.filter((f) => f.touch && f.ok).map((f) => f.index);
  if (!want.length) return new Set();
  const res = (await viewportPage(rec.harnessTabId, VPORTS.page.checkTouch, want)) || [];
  return new Set(res.filter((r) => r.ok).map((r) => r.index));
}

// Did the touch script reach each touch frame? It is registered only just before the frames
// load, so a frame that came up first is loaded again once.
async function viewportVerifyTouch(rec, warnings, run) {
  if (!rec.frames.some((f) => f.touch && f.ok)) return;
  let faked = await viewportTouchSafe(rec, warnings);
  if (!faked) { rec.touchOk = new Set(); viewportMarkTouch(rec); return; }
  const bad = () => rec.frames.filter((f) => f.touch && f.ok && !faked.has(f.index)).map((f) => f.index);
  if (bad().length) {
    await viewportPage(rec.harnessTabId, VPORTS.page.reloadFrames, bad());
    const waited = await viewportWaitLoaded(rec, 8000, run);
    await viewportMeasure(rec, waited.waitedMs, waited.probe);
    faked = (await viewportTouchSafe(rec, warnings)) || new Set();
  }
  rec.touchOk = faked;
  viewportMarkTouch(rec);
  const left = bad();
  if (left.length) {
    warnings.push('touch emulation did not take effect in ' + left.map((i) => VPORTS.labelFor(i)).join(', ') +
      ' (maxTouchPoints is still 0 there), so those frames are plain');
  }
}

// Let fonts and images finish, and for a full-page shot scroll each frame through its length
// once so lazy loaders run; then put the frames back at the top.
async function viewportSettle(rec, fullPage, settleMs, run) {
  if (settleMs === 0) return;
  const cap = settleMs == null ? 1200 : Math.max(0, settleMs);
  try {
    await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.settleFrames,
      { capMs: cap, mode: fullPage ? 'all' : 'view' }), cap + 3000, 'settling the viewport frames');
  } catch (e) { /* best effort */ }
  if (!fullPage) return;
  const ok = rec.frames.filter((f) => f.ok);
  const end = Date.now() + 8000;
  const bands = Math.min(40, Math.max(0, ...ok.map((f) => Math.ceil((f.contentHeight || f.h) / f.h))));
  try {
    for (let band = 1; band < bands && Date.now() < end; band++) {
      viewportCheck(run);
      const items = ok.filter((f) => band * f.h < (f.contentHeight || 0)).map((f) => ({ index: f.index, y: band * f.h }));
      if (!items.length) break;
      await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.scrollFrames, items), 5000, 'scrolling a frame');
      await viewportSleep(60);
    }
    await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.scrollFrames,
      ok.map((f) => ({ index: f.index, y: 0 }))), 5000, 'scrolling the frames back');
  } catch (e) {
    if (e && e.code === 'VIEWPORT_STALLED' && run && run.aborted) throw e;
  }
}

function viewportReply(rec, reused, warnings) {
  const out = { harnessTabId: rec.harnessTabId, sourceTabId: rec.sourceTabId, sourceUrl: rec.sourceUrl,
                reused: !!reused, frames: rec.frames };
  if (warnings.length) out.warnings = warnings;
  const late = rec.frames.filter((f) => f.warning).map((f) => f.label + ': ' + f.warning);
  if (late.length) out.warnings = (out.warnings || []).concat(late);
  return out;
}

async function viewportClose(rec) {
  try { await browser.tabs.remove(rec.harnessTabId); } catch (e) { /* already gone */ }
  viewportForget(rec);
}

// At most VIEWPORT_MAX_KEPT harness tabs stay open. Making room closes the one used longest ago
// (lastUsed, which every page tool that names a harness refreshes) that no call is using, after
// checking that it is still ours: a tab the user took over is only forgotten, and one that cannot
// be read just now is skipped. If every one is in use, the new tab opens over the limit.
async function viewportMakeRoom(warnings) {
  const skipped = new Set();
  while (VIEWPORT_HARNESS.size >= VIEWPORT_MAX_KEPT) {
    let oldest = null;
    for (const r of VIEWPORT_HARNESS.values()) {
      if (r.owner || skipped.has(r)) continue;
      if (!oldest || (r.lastUsed || 0) < (oldest.lastUsed || 0)) oldest = r;
    }
    if (!oldest) {
      warnings.push((VIEWPORT_HARNESS.size + 1) + ' viewport tabs open');
      return;
    }
    const id = oldest.harnessTabId;
    const held = viewportHold(oldest);
    try {
      if (await viewportCloseIfOurs(oldest, held)) warnings.push('closed viewport tab ' + id + ' (limit ' + VIEWPORT_MAX_KEPT + ')');
    } catch (e) {
      skipped.add(oldest);
    } finally { viewportRelease(oldest, held); }
  }
}

// viewports.prepare: find or build the harness, load the frames, measure them.
async function viewportPrepare(data, run) {
  if (!VPORTS) throw viewportError('VIEWPORTS_UNAVAILABLE', 'viewports.js did not load in this extension');
  viewportCheck(run);
  const tabId = await resolveTabId(data);
  const warnings = [];
  const asked = Array.isArray(data.viewports) ? data.viewports : [];
  const fullPage = !!data.fullPage;
  let rec = VIEWPORT_HARNESS.get(tabId) || null;

  if (!asked.length) {
    // Re-measure a harness as it is now (after a reload of the page in the frames, say).
    if (!rec) throw viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + tabId + ' is not a viewport tab. Pass viewports=["375x812", "1280"] to build one from a page.');
    const held = viewportHold(rec);
    try {
      const state = await viewportOwnership(rec);
      if (state === 'foreign') {
        viewportForget(rec);
        throw viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + tabId + ' no longer shows its viewport frames. Take the screenshot again on the source tab to build it anew.');
      }
      if (state === 'revive') await viewportRevive(rec, run, warnings);
      const waited = await viewportWaitLoaded(rec, VIEWPORT_LOAD_MS, run);
      await viewportMeasure(rec, waited.waitedMs, waited.probe);
      viewportCheck(run);
      await viewportSettle(rec, fullPage, data.settleMs, run);
      viewportCheck(run);
      await viewportMeasure(rec, waited.waitedMs);
      // The frames may have been reloaded since: say what is faked now.
      rec.touchOk = (await viewportTouchSafe(rec, warnings)) || new Set();
      viewportMarkTouch(rec);
      return viewportReply(rec, true, warnings);
    } finally { viewportRelease(rec, held); }
  }

  const want = VPORTS.normalizeViewports(asked);
  let sourceTabId, sourceUrl, source = null;
  if (rec) {
    sourceTabId = rec.sourceTabId;
    sourceUrl = rec.sourceUrl;
  } else {
    source = await getTab(tabId);
    sourceTabId = tabId;
    sourceUrl = source.url;
    const known = VIEWPORT_BY_SOURCE.get(sourceTabId);
    if (known != null && VIEWPORT_HARNESS.has(known)) rec = VIEWPORT_HARNESS.get(known);
  }
  let held = null;          // this call's hold on the record it works in
  let from;                 // a harness the browser unloaded is built again from its seed, not in place
  let createdHere = false;
  try {
    if (rec) {
      held = viewportHold(rec);
      const state = await viewportOwnership(rec);
      if (state === 'foreign') {
        // The tab is not showing our shell any more (the user navigated it, or a page took it
        // over): leave it alone and open a fresh one next to whatever is left.
        const old = await viewportTabOrNull(rec.harnessTabId);
        viewportForget(rec);
        rec = null;
        held = null;
        source = source || old || await viewportTabOrNull(sourceTabId);
        if (!source) throw viewportError('NOT_A_VIEWPORT_TAB', 'Neither the viewport tab nor its source tab is there any more.');
      } else if (state === 'revive') {
        from = rec.seedIndex || 0;
      }
    }
    const refusal = VPORTS.sourceRefusal(sourceUrl);
    if (refusal) throw viewportError('VIEWPORT_SOURCE_UNSUPPORTED', refusal);
    const origin = VPORTS.originOf(sourceUrl);
    const seeds = VPORTS.seedUrls(sourceUrl);
    const reused = !!rec;

    if (!rec) {
      await viewportMakeRoom(warnings);
      viewportCheck(run);
      const opened = await viewportOpenTab(source, seeds);
      rec = { harnessTabId: opened.tab.id, sourceTabId, sourceUrl, origin, want, frames: [], touchOrigin: null,
              seedIndex: opened.seedIndex, token: viewportToken(), gen: 0, lastUsed: Date.now(), owner: null };
      VIEWPORT_HARNESS.set(rec.harnessTabId, rec);
      syncViewportWatch();
      VIEWPORT_BY_SOURCE.set(sourceTabId, rec.harnessTabId);
      held = viewportHold(rec);
      createdHere = true;
    }
    viewportCheck(run);
    // A source that moved since the last shot makes the same harness load its new URL.
    rec.sourceUrl = sourceUrl;
    rec.sourceTabId = sourceTabId;
    rec.origin = origin;
    rec.want = want;
    VIEWPORT_BY_SOURCE.set(sourceTabId, rec.harnessTabId);

    // The touch script has to be registered before the frames start loading.
    const wantsTouch = want.some((f) => f.touch);
    if (wantsTouch && rec.touchOrigin !== origin) {
      if (rec.touchOrigin) viewportTouchOff(rec.touchOrigin, rec.harnessTabId);
      rec.touchOrigin = (await viewportTouchOn(origin, rec.harnessTabId, warnings)) ? origin : null;
    } else if (!wantsTouch && rec.touchOrigin) {
      viewportTouchOff(rec.touchOrigin, rec.harnessTabId);
      rec.touchOrigin = null;
    }

    await viewportBuildShell(rec, seeds, from);
    viewportCheck(run);
    let waited = await viewportWaitLoaded(rec, VIEWPORT_LOAD_MS, run);
    if (waited.stuck && !rec.seedIndex && seeds.length > 1) {
      // Nothing loaded in any frame because the seed document forbids frames. Try the page itself.
      try {
        await viewportBuildShell(rec, seeds, 1);
        waited = await viewportWaitLoaded(rec, VIEWPORT_LOAD_MS, run);
      } catch (e) {
        if (e && e.code === 'VIEWPORT_STALLED') throw e;
      }
    }
    await viewportMeasure(rec, waited.waitedMs, waited.probe);
    viewportCheck(run);
    if (rec.touchOrigin) await viewportVerifyTouch(rec, warnings, run);
    viewportCheck(run);
    await viewportSettle(rec, fullPage, data.settleMs, run);
    viewportCheck(run);
    await viewportMeasure(rec, waited.waitedMs);
    viewportCheck(run);

    const reply = viewportReply(rec, reused, warnings);
    if (!rec.frames.some((f) => f.ok)) {
      // Nothing to shoot or act in: do not leave an empty harness behind. A tab this call opened
      // is closed; one it did not is closed only if it is still ours (else it is only forgotten).
      if (createdHere) await viewportClose(rec);
      else {
        try { await viewportCloseIfOurs(rec, held); } catch (e) { /* could not tell: it stays */ }
      }
      if (!VIEWPORT_HARNESS.has(rec.harnessTabId)) reply.harnessClosed = true;
    }
    return reply;
  } catch (e) {
    // A tab that was taken over is forgotten. Whatever this call opened it closes, and with it the
    // touch registration it added, unless a later call took the record in the meantime. A harness
    // that was already there stays.
    if (rec && e && e.code === 'NOT_A_VIEWPORT_TAB') viewportForget(rec);
    else if (createdHere && rec.owner === held) await viewportClose(rec);
    throw e;
  } finally {
    if (rec && held) viewportRelease(rec, held);
  }
}

// viewports.capture: take the pieces the layout asks for and draw the one image. A segment of
// the layout is taken as slices a frame can show at once (viewports.js sliceSegment). The slices,
// each cut to what one screen holds (splitRegion), are packed into passes (planPasses: one
// block per frame per pass), and a pass shoots its frames together with one captureVisibleTab.
async function viewportCapture(data, run) {
  if (!VPORTS) throw viewportError('VIEWPORTS_UNAVAILABLE', 'viewports.js did not load in this extension');
  viewportCheck(run);
  const rec = VIEWPORT_HARNESS.get(data.harnessTabId);
  if (!rec) throw viewportError('NOT_A_VIEWPORT_TAB', 'Tab ' + data.harnessTabId + ' is not a viewport tab.');
  const layout = VPORTS.checkLayout(data.layout);
  const format = data.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = data.quality || 90;
  const settleMs = data.settleMs;
  // The soft limit is counted back from this call's hard one, which started when the request came in.
  const started = run && run.startedAt ? run.startedAt : Date.now();
  const softDeadline = started + (run && run.ms ? run.ms : VIEWPORT_CAPTURE_MS) - VIEWPORT_SOFT_MARGIN_MS;
  const warnings = [];
  let reply = null;
  let failure = null;
  let firstError = null;
  let timedOut = false;
  const held = viewportHold(rec);
  try {
    try {
      await viewportEnsure(rec, run, warnings);
      await viewportMeasure(rec, 0);
    } catch (e) {
      if (e && e.code === 'NOT_A_VIEWPORT_TAB') viewportForget(rec);
      throw e;
    }
    const gen = rec.gen;
    if (rec.laid === false) {
      warnings.push('the viewport tab is not laid out (its window is minimized or has no size), so the picture may be blank');
    }
    const { jobs, errors } = VPORTS.captureJobs(layout, (index) => rec.frames.find((f) => f.index === index));
    const pieces = Object.assign({}, errors);
    const piece = (job) => pieces[job.key] || (pieces[job.key] = { parts: [], holes: [] });
    const hole = (job, error) => {
      if (!firstError && error !== 'ran out of time') firstError = error;
      piece(job).holes.push({ dx: 0, dy: job.slice.dy, dw: job.seg.dstW, dh: job.slice.dh, error });
    };

    // The harness has to be the active tab of its window while the pictures are taken.
    viewportCheck(run);
    const tab = await getTab(rec.harnessTabId);
    let restoreTabId = null;
    if (!tab.active) {
      const [prev] = await queryTabs({ active: true, windowId: tab.windowId });
      if (prev) restoreTabId = prev.id;
      await browser.tabs.update(rec.harnessTabId, { active: true });
    }
    const sizes = {};
    rec.frames.forEach((f) => { sizes[f.index] = { w: f.w, h: f.h }; });
    // A full-page shot is cut into slices, and a classic scrollbar would be drawn at the edge of
    // every one of them: hide it in the frames that are cut, for the length of the shot. A shot of
    // one viewport keeps its scrollbar, which a desktop frame legitimately shows.
    const bars = VPORTS.scrollbarFrames(jobs);
    const barsOn = async (on) => {
      if (!bars.length) return;
      try {
        await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.scrollbars, { on, indices: bars }), VIEWPORT_STEP_MS, 'hiding the scrollbars');
      } catch (e) { /* a frame keeps its scrollbar */ }
    };
    let taken = 0;
    await barsOn(true);
    try {
      // Hide everything once, only to learn the viewport the passes have to fit.
      const info = await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.stage, { gen, items: [] }), VIEWPORT_STEP_MS, 'preparing the viewport tab');
      if (info && info.stale) throw viewportError('VIEWPORT_STALLED', 'the viewport tab was rebuilt while its picture was being taken');
      const dpr = info.dpr > 0 ? info.dpr : 1;
      if (!(info.cw >= 16 && info.ch >= 16)) {
        throw viewportError('VIEWPORT_CAPTURE_FAILED', 'the viewport tab has no layout (its window is minimized or has no size), so nothing can be captured');
      }
      const maxW = Math.floor(info.cw * dpr), maxH = Math.floor(info.ch * dpr);
      const k = layout.scale / dpr;
      const blocks = [];
      for (const job of jobs) {
        for (const sub of VPORTS.splitRegion(job.seg.dstW, job.slice.dh, maxW, maxH)) {
          blocks.push({ key: job.frame.index, job, sub, w: sub.ow, h: sub.oh });
        }
      }
      const passes = VPORTS.planPasses(blocks, maxW, maxH);
      for (let p = 0; p < passes.length; p++) {
        viewportCheck(run);
        const pass = passes[p];
        if (Date.now() > softDeadline) {
          timedOut = true;
          for (const later of passes.slice(p)) for (const it of later) hole(it.block.job, 'ran out of time');
          warnings.push('stopped after ' + p + ' of ' + passes.length + ' passes of pictures (time limit); the rest of the picture is blank');
          break;
        }
        const placed = await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.scrollFrames,
          pass.map((it) => ({ index: it.block.job.frame.index, y: it.block.job.slice.srcY }))), VIEWPORT_STEP_MS, 'scrolling the frames');
        const items = pass.map((it) => {
          const b = it.block;
          const at = placed.find((q) => q.index === b.job.frame.index) || {};
          // The browser clamps a scroll past the end of the page; the slice starts that far down.
          const offset = at.scrollY == null ? 0 : Math.max(0, b.job.slice.srcY - at.scrollY);
          const region = { fx: b.sub.ox / layout.scale, fy: offset + b.sub.oy / layout.scale,
                           fw: b.sub.ow / layout.scale, fh: b.sub.oh / layout.scale };
          return { index: b.job.frame.index, css: VPORTS.stageStyle(b.job.frame, region, it.x, it.y, dpr, k) };
        });
        const staged = await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.stage, { gen, items }), VIEWPORT_STEP_MS, 'placing the frames');
        if (staged && staged.stale) throw viewportError('VIEWPORT_STALLED', 'the viewport tab was rebuilt while its picture was being taken');
        if (settleMs !== 0) {
          const cap = settleMs == null ? 1200 : settleMs;
          try {
            await VPORTS.within(viewportPage(rec.harnessTabId, VPORTS.page.settleFrames,
              { capMs: p === 0 ? cap : Math.min(cap, 350), mode: 'view' }), cap + 3000, 'settling the frames');
          } catch (e) { /* best effort */ }
        }
        await viewportSleep(120);
        viewportCheck(run);
        try {
          const dataUrl = await raceCapture(
            siteGuard(() => browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' }), 'captureVisibleTab'),
            'captureVisibleTab');
          const bmp = await loadImageEl(dataUrl);
          const ratio = bmp.naturalWidth / Math.max(1, info.cw * dpr);
          for (const it of pass) {
            const b = it.block;
            piece(b.job).parts.push({ image: bmp, sx: Math.round(it.x * ratio), sy: Math.round(it.y * ratio),
                                      sw: Math.round(b.sub.ow * ratio), sh: Math.round(b.sub.oh * ratio),
                                      dx: b.sub.ox, dy: b.job.slice.dy + b.sub.oy, dw: b.sub.ow, dh: b.sub.oh });
          }
          taken += pass.length;
        } catch (e) {
          if (e && e.code === 'WINDOW_NOT_PAINTED') throw e;
          for (const it of pass) hole(it.block.job, (e && e.message) || 'capture failed');
          warnings.push((e && e.message) || 'capture failed');
        }
      }
    } finally {
      // Put the shell back as it was, but only if it is still the one this call staged.
      if (rec.gen === gen) {
        await barsOn(false);
        try { await viewportPage(rec.harnessTabId, VPORTS.page.unstage, { gen, sizes }); } catch (e) { /* the pictures are taken */ }
        try {
          await viewportPage(rec.harnessTabId, VPORTS.page.scrollFrames, rec.frames.filter((f) => f.ok).map((f) => ({ index: f.index, y: 0 })));
        } catch (e) { /* the pictures are taken */ }
      }
      if (restoreTabId != null) {
        try { await browser.tabs.update(restoreTabId, { active: true }); } catch (e) { /* ignore */ }
      }
    }
    if (!taken) {
      throw viewportError('VIEWPORT_CAPTURE_FAILED', 'no viewport could be captured: ' +
        (firstError || viewportFirstFailure(errors) || (timedOut ? 'it ran out of time before the first picture' : 'unknown cause')));
    }
    viewportCheck(run);
    const dataUrl = await VPORTS.composeImage(layout, pieces, {
      create: (w, h) => {
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        return { canvas, ctx: canvas.getContext('2d') };
      },
      toDataUrl: async (canvas, mime, q) => canvas.toDataURL(mime, q)
    }, { format, quality });
    reply = { dataUrl, format, warnings, closed: false };
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    // Not keeping the tab means not keeping it after a failed shot either. It is closed only if this
    // call still holds it and it is still the tab we built (one the user took over is forgotten,
    // not closed), and a failure says that it was, since the caller will not see the tab again.
    if (!(await readKeepViewportTab())) {
      let closed = false;
      try { closed = await viewportCloseIfOurs(rec, held); } catch (e) { /* could not tell: it stays open */ }
      if (closed) {
        if (reply) reply.closed = true;
        else if (failure) failure.details = Object.assign({}, failure.details, { closed: true });
      }
    }
    viewportRelease(rec, held);
  }
  return reply;
}

// The first reason a segment could not be taken at all (a frame that failed to load).
function viewportFirstFailure(errors) {
  const key = Object.keys(errors)[0];
  return key ? errors[key].error : null;
}

// page_act on a harness tab with no frame_id runs the steps in every viewport frame in turn,
// each with an equal share of what is left of the batch's time, counted from the moment the
// request came in. A call that waited behind another one and found its time spent does not run:
// the caller has given up, and a late click would be one nobody asked for. If the share of each
// frame is under what one step needs (ACT_MIN_STEP_MS), nothing is run (MIRROR_BUDGET). Returns
// null for any other tab, and for a harness that is not ours any more, which then acts as usual;
// with expectHarness (the server believes the tab is a harness) the second is an error instead,
// so a step never lands on a page that is there now.
async function viewportMirrorAct(tabId, data) {
  const expect = data.expectHarness === true;
  const first = VIEWPORT_HARNESS.get(tabId);
  if (!first) {
    if (expect) throw viewportGone(tabId);
    return null;
  }
  const total = Number(data.budgetMs);
  const deadline = isFinite(total) && total > 0 ? Date.now() + total : null;
  return viewportSerial(first.sourceTabId, async () => {
    if (deadline !== null && Date.now() >= deadline) {
      throw viewportError('VIEWPORT_STALLED', 'this page_act waited behind another call for the viewport tab until its ' +
        'time was spent, so it was not run');
    }
    const rec = VIEWPORT_HARNESS.get(tabId);
    const lost = () => {
      if (rec) viewportForget(rec);
      if (expect) throw viewportGone(tabId);
      return null;
    };
    if (!rec) return lost();
    const held = viewportHold(rec);
    try {
      try {
        const state = await viewportOwnership(rec);
        if (state === 'foreign') return lost();
        if (state === 'revive') await viewportRevive(rec, null, []);
        await viewportMeasure(rec, 0);
      } catch (e) {
        if (e && e.code === 'NOT_A_VIEWPORT_TAB') return lost();
        throw e;
      }
      const plan = VPORTS.mirrorPlan(rec.frames);
      if (deadline !== null && plan.run.length) {
        const share = (deadline - Date.now()) / plan.run.length;
        if (share < ACT_MIN_STEP_MS) {
          const err = viewportError('MIRROR_BUDGET', 'page_act in ' + plan.run.length + ' viewport frames has only ' +
            Math.max(0, Math.floor(share / 100) / 10) + ' s for each, and one step takes at least ' + ACT_MIN_STEP_MS / 1000 +
            ' s, so nothing was run. Pass frame_id to act in one frame, or send fewer steps.');
          err.details = { frames: plan.run.length, frameRows: plan.run };
          throw err;
        }
      }
      const mirrored = [];
      for (let i = 0; i < plan.run.length; i++) {
        const row = plan.run[i];
        const share = deadline === null ? undefined : Math.max(0, (deadline - Date.now()) / (plan.run.length - i));
        const result = await runActSteps(tabId, Object.assign({}, data, share === undefined ? {} : { budgetMs: share }), row.frameId);
        mirrored.push(Object.assign({}, row, { result }));
      }
      return { mirrored, skipped: plan.skipped };
    } finally { viewportRelease(rec, held); }
  }, deadline === null ? VIEWPORT_CAPTURE_MS : total);
}

// The inner viewport of a window's active tab after a resize and that tab's id, {viewport, tabId},
// or null when it cannot be read (a privileged page, a window that is not laid out).
async function viewportOfWindow(windowId) {
  try {
    const [tab] = await queryTabs({ active: true, windowId });
    if (!tab) return null;
    await viewportSleep(250);
    const res = await VPORTS.within(execInTab(tab.id, { code: VPORTS.pageCode(VPORTS.page.measureViewport) }), 3000, 'measuring the window');
    const v = res && res[0];
    return v && v.w > 0 && v.h > 0 ? { viewport: v, tabId: tab.id } : null;
  } catch (e) { return null; }
}

// Calls for one source tab queue up behind each other.
async function viewportQueueKey(data) {
  if (data.harnessTabId != null) {
    const rec = VIEWPORT_HARNESS.get(data.harnessTabId);
    return rec ? rec.sourceTabId : 'harness ' + data.harnessTabId;
  }
  const tabId = await resolveTabId(data);
  const rec = VIEWPORT_HARNESS.get(tabId);
  return rec ? rec.sourceTabId : tabId;
}

async function handleViewportsAction(id, action, data) {
  try {
    switch (action) {
      case 'viewports.prepare': {
        const key = await viewportQueueKey(data);
        sendResponse(id, action, await viewportBounded((run) => viewportSerial(key, () => {
          viewportCheck(run);
          return viewportPrepare(data, run);
        }, VIEWPORT_PREPARE_MS), VIEWPORT_PREPARE_MS, 'the multi-size screenshot setup'));
        break;
      }
      case 'viewports.capture': {
        const key = await viewportQueueKey(data);
        sendResponse(id, action, await viewportBounded((run) => viewportSerial(key, () => {
          viewportCheck(run);
          return viewportCapture(data, run);
        }, VIEWPORT_CAPTURE_MS), VIEWPORT_CAPTURE_MS, 'the multi-size capture'));
        break;
      }
      default:
        sendError(id, 'UNKNOWN_ACTION', `Unknown viewports action: ${action}`);
    }
  } catch (error) {
    // A coded error carries its own full sentence (STALE_TAB included, which the server words).
    // `details` carries what the server reads beyond the code (a failed capture that closed the tab).
    if (error.code) sendError(id, error.code, error.message, error.details || {});
    else sendError(id, 'VIEWPORT_ERROR', 'Multi-size screenshot failed: ' + error.message);
  }
}
// ---- end viewports ----
