/*
 * BrowserPlug Safari Extension - Content Script (ISOLATED world)
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 */

// Safari injects `browser` and `chrome` as the same object. The API goes under a name of
// its own instead of a top-level `const browser`, which would redeclare an injected global
// (not measured in Safari; the other trees avoid it the same way).
const ext = globalThis.browser ?? chrome;

// ISOLATED-world content script, run at document_start on every page (top frame only, per
// the manifest). It is the private per-frame extension context; same DOM as the page, but
// its own JS realm. It does NOT wrap the page console or the page's fetch/XHR itself: those
// live in the page's MAIN world, handled by content-main.js (the same file as the
// chromium tree's). This script is the bridge:
//   * console capture: records the __browserplugConsole events content-main.js dispatches,
//     batched into the same TAB_CONSOLE sink (500/load cap, 20-entry or 300 ms flush), and
//     answers the background's flushConsole before it reads that sink; PLUS the CSP-immune
//     uncaught-error / unhandled-rejection listeners that run here.
//   * D5a body-capture relay: pulls the armed monitor state at startup and forwards background
//     arm/disarm broadcasts into the MAIN world, and relays captured __browserplugNetBody
//     bodies from the MAIN world up to the background.

// ---- Console capture (relay + error listeners) ------------------------------
// The MAIN-world hook (content-main.js) is what actually wraps console.*; here we only
// record the __browserplugConsole events it dispatches and batch them, plus own the error /
// unhandledrejection listeners (CSP-immune, no page-world code needed). The batch timer is
// not what a digest waits for: before the background reads its console buffer it sends
// 'flushConsole', answered by deliverEmitted below.
const consoleCapture = (function setupConsoleCapture() {
  if (window !== window.top) return null; // top frame only; bounds noise
  // Names this document. Each entry and each flush answer carries it, so the background can
  // keep a navigation's digest to the document the navigation landed on.
  const doc = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let pending = [];
  let flushTimer = null;
  let captured = 0;
  let numbered = 0;
  const MAX_PER_LOAD = 500;
  // Batches sent whose runtime.sendMessage promise has not settled yet. Until it settles
  // the background may not hold the batch, so a flush answer carries it again.
  const inFlight = new Set();

  function flush() {
    flushTimer = null;
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    let sent;
    try {
      sent = ext.runtime.sendMessage({ type: 'console_entries', entries: batch });
    } catch (e) { return; /* background gone; drop */ }
    inFlight.add(batch);
    Promise.resolve(sent).then(() => {}, () => {}).then(() => { inFlight.delete(batch); });
  }

  // doc and n identify an entry, so the background keeps one copy of an entry that reached
  // it both in a batch and in a flush answer.
  function push(level, text) {
    pending.push({ level: level, text: text, ts: Date.now(), url: location.href, doc: doc, n: ++numbered });
  }

  // Safari delivers a page's uncaught errors to BOTH worlds (measured: an ISOLATED
  // listener hears them, as on Firefox), so the same throw arrives once from the listeners
  // below and once as a '__browserplugConsole' event from content-main.js. The second
  // copy of an error entry within this window is dropped.
  const ERROR_TWIN_MS = 100;
  let lastError = { text: null, at: 0 };

  function record(level, text) {
    if (level === 'error') {
      const now = Date.now();
      if (lastError.text === text && now - lastError.at < ERROR_TWIN_MS) return;
      lastError = { text: text, at: now };
    }
    if (captured >= MAX_PER_LOAD) return;
    captured++;
    let safe;
    try { safe = String(text).slice(0, 2000); } catch (e) { safe = '[unserializable]'; }
    push(level, safe);
    if (captured === MAX_PER_LOAD) {
      push('warn', '[browserplug] console capture cap reached (' + MAX_PER_LOAD + ' entries this page load); further entries dropped');
    }
    if (pending.length >= 20) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 300);
  }

  // content-main.js hands each console call and page error over in a '__browserplugConsole'
  // event whose detail is "level:text". dispatchEvent runs this listener before it returns,
  // in either world, so the entry is recorded before the page's call returns. This file is
  // declared before content-main.js in the manifest, so the listener is on first.
  // (Order between the two worlds' document_start scripts is Safari's; not measured.)
  window.addEventListener('__browserplugConsole', function (ev) {
    const handed = ev.detail;
    const cut = typeof handed === 'string' ? handed.indexOf(':') : -1;
    if (cut > 0) record(handed.slice(0, cut), handed.slice(cut + 1));
  });

  // Answers 'flushConsole' in the task that receives it. Every capture path records
  // synchronously, so everything the page emitted before the request is pending here, in
  // a batch still in flight, or already in the background's buffer, and the answer carries the
  // first two. A busy page delays the answer only by the tasks queued ahead of the
  // request, and no timer is on the path (a background tab's timers wake about once a second).
  function deliverEmitted() {
    const entries = [];
    inFlight.forEach((batch) => { for (const e of batch) entries.push(e); });
    for (const e of pending) entries.push(e);
    pending = [];
    return { ok: true, doc: doc, entries: entries };
  }

  // (2) Uncaught-error / unhandled-rejection listeners. On Safari these DO fire for the
  // page's own throws (measured on 27.0.1), as does the MAIN-world copy in content-main.js
  // (section a2), so record() drops the second of a pair. Keeping both means a page error
  // is still captured if either world's hook fails to install.
  window.addEventListener('error', (e) => {
    try {
      if (e && e.message !== undefined) {
        const loc = e.filename ? ' (' + e.filename + ':' + e.lineno + ')' : '';
        record('error', 'Uncaught: ' + e.message + loc);
      }
    } catch (err) { /* ignore */ }
  }, true);

  // Unhandled promise rejections also dispatch on the shared window.
  window.addEventListener('unhandledrejection', (e) => {
    try {
      let reason = '';
      try { reason = (e.reason && e.reason.message) ? String(e.reason.message) : String(e.reason); }
      catch (er) { reason = '[unserializable]'; }
      record('error', 'Unhandled rejection: ' + reason);
    } catch (err) { /* ignore */ }
  });

  return { deliverEmitted: deliverEmitted };
})();


// ---- D5a: response-body monitor relay (background <-> MAIN-world wrapper) ------------
// content.js is the ISOLATED-world middleman between the background (chrome.* messaging) and the
// MAIN-world wrapper in content-main.js (window.postMessage only).
function browserplugForwardMonitorState(state) {
  try {
    window.postMessage({
      __browserplugMonitorState: true,
      armed: !!(state && state.armed),
      urlPatterns: (state && Array.isArray(state.urlPatterns)) ? state.urlPatterns : []
    }, '*');
  } catch (e) { /* ignore */ }
}

// Pull the current armed state once at document_start so a page loaded mid-session arms
// its MAIN-world wrapper without waiting for the next background arm broadcast.
try {
  ext.runtime.sendMessage({ type: 'get_monitor_state' })
    .then((state) => { if (state) browserplugForwardMonitorState(state); })
    .catch(() => {});
} catch (e) { /* background gone */ }

// Relay captured bodies from the MAIN-world wrapper up to the background. The background correlates each
// entry to its webRequest log record by (tabId via sender, url, method, nearest ts).
window.addEventListener('message', (ev) => {
  if (ev.source !== window || !ev.data || ev.data.__browserplugNetBody !== true) return;
  try {
    ext.runtime.sendMessage({
      type: 'net_body',
      entry: {
        url: ev.data.url,
        method: ev.data.method,
        status: ev.data.status,
        contentType: ev.data.contentType,
        body: ev.data.body,
        truncated: ev.data.truncated,
        ts: ev.data.ts
      }
    }).catch(() => {});
  } catch (e) { /* background gone; drop */ }
});


// Listen for messages from background script
ext.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const { action } = request;

  try {
    switch (action) {
      case 'browserplug_monitor_state':
        // background arm/disarm broadcast (D5a); forward into the MAIN-world wrapper.
        browserplugForwardMonitorState({ armed: request.armed, urlPatterns: request.urlPatterns });
        sendResponse({ ok: true });
        break;

      case 'flushConsole':
        // The background reads its console buffer only after this answers
        // (flushConsoleCapture in background.js). A subframe has no capture of its own.
        sendResponse(consoleCapture ? consoleCapture.deliverEmitted() : { ok: true, capture: false });
        break;

      // NB: page script evaluation deliberately does NOT live here. page_eval runs its
      // code via the background (chrome.userScripts.execute / scripting.executeScript); a
      // message-driven eval() in a content script is both redundant and a standing
      // web-store-review rejection.

      default:
        sendResponse({ error: `Unknown content action: ${action}` });
    }
  } catch (error) {
    sendResponse({ error: error.message });
  }

  return true; // Keep message channel open for async response
});
