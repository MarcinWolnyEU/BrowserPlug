/*
 * BrowserPlug Safari Extension - site access
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 */

// Safari grants nothing at install, whatever the manifest says about <all_urls>. Until
// the user picks "Always Allow on Every Website" (Settings > Extensions > BrowserPlug,
// or Safari's per-site prompt with "Remember for other websites" ticked), a call that
// touches a tab of an ungranted site does not settle: it raises Safari's prompt and waits
// for the answer, and while that prompt is open Safari holds every page load.
// (.tmp/dev-docs/safari-port.md, section 4.)
//
// Nothing here may touch a tab to find out where it stands. The state comes from
// permissions.contains/getAll, which answer at once. No API reports a pending prompt, so
// the only signal is a tab call that has not settled after PENDING_MS while the state is
// not 'all'. That call is abandoned and never repeated: a retry raises a second prompt.
//
// A per-site Deny outlives "Always Allow on Every Website" (measured): with the state at
// 'all' a call can still hang or be refused, so the state 'all' has a longer bound
// (ALL_BOUND_MS) that fails as a per-site denial and names the Websites settings.
//
// Self-registering on globalThis so background.js needs only a few hooks, and so the
// module loads (and its pure parts can be tested) without a browser.
(function () {
  const root = globalThis;
  const api = root.browser || root.chrome;

  const PENDING_MS = 3000;
  const ALL_BOUND_MS = 10000;
  // The ceiling on any one injection, probe and code together, counted from its start. The
  // server's page tools wait 30 s by default (tabs.list, content.frames and content.page_state
  // wait 10 s, content.read and screenshots 60 s), so 25 s is what lets the extension answer, with
  // its own words, before the server gives its generic timeout. Nothing is unbounded: the probe
  // may wait behind a busy page for most of it (PROVEN_MAX_MS), the real code for what is left.
  // Worst case of a call on a granted busy page: getTab (answers at once) + probe + code <= 25 s,
  // plus the 1 s look at the tab when the access bound runs out: 26 s, under 30.
  const REQUEST_CEILING_MS = 25000;
  // A call whose bound ran out but whose tab is shown to us (opts.proven) is a busy page, not a
  // refusal, and is left to run. It is not left for ever: counted from the start of the call, past
  // this it fails with a plain error that says the page is granted but did not answer.
  const PROVEN_MAX_MS = REQUEST_CEILING_MS;
  // How long the signature of a refused website (below) has to hold before it is believed.
  const DENIED_CONFIRM_MS = 1000;
  const ALL_SITES = '*://*/*';

  // 'all' | 'partial' | 'none' | 'unknown'. 'unknown' only until the first read settles.
  let state = 'unknown';
  let ready = null;
  const changeListeners = [];

  function perms() {
    return api && api.permissions && typeof api.permissions.contains === 'function'
      ? api.permissions : null;
  }

  async function compute() {
    const p = perms();
    if (!p) return 'unknown';
    try {
      // contains({origins: ['<all_urls>']}) answers false even after the all-sites
      // grant (measured); the match pattern below answers true.
      if (await p.contains({ origins: [ALL_SITES] })) return 'all';
    } catch (e) { return 'unknown'; }
    try {
      const granted = await p.getAll();
      const origins = (granted && Array.isArray(granted.origins)) ? granted.origins : [];
      if (origins.some((o) => o === '<all_urls>' || o === ALL_SITES)) return 'all';
      return origins.length ? 'partial' : 'none';
    } catch (e) { return 'unknown'; }
  }

  function refresh() {
    ready = compute().then((next) => {
      const changed = next !== state;
      state = next;
      if (changed) {
        for (const fn of changeListeners.slice()) {
          try { fn(state); } catch (e) { /* a listener must not stop the others */ }
        }
      }
      return state;
    });
    return ready;
  }

  function onChange(fn) {
    if (typeof fn === 'function') changeListeners.push(fn);
  }

  const FIX =
    'BrowserPlug has not been allowed on every website. In Safari choose Settings > ' +
    'Extensions > BrowserPlug and click "Always Allow on Every Website" (or answer ' +
    'Safari\'s permission prompt with "Always Allow" and "Remember for other websites" ' +
    'ticked), then repeat the call.';

  // The state is 'all' and the call is still refused: the user denied BrowserPlug for this one
  // website, and that answer outlives the all-sites grant. Only Settings > Websites shows it.
  const WEBSITE_FIX =
    'BrowserPlug is allowed on every website, but this website is set to Deny for it, and ' +
    'that per-website answer outlives "Always Allow on Every Website". In Safari open ' +
    'Settings > Websites > Extensions (the BrowserPlug row), find this website and switch it ' +
    'back to Allow, then repeat the call.';

  function pendingError(what, ms) {
    const e = new Error(
      (what ? what + ' did not answer within ' + Math.round(ms / 1000) + ' s. ' : '') +
      'Safari is probably waiting for permission to use this tab\'s website: if a prompt ' +
      'is showing, answer it. ' + FIX);
    e.code = 'SITE_ACCESS_PENDING';
    return e;
  }

  function deniedError(original) {
    const e = new Error(
      'Safari refused BrowserPlug access to this tab\'s website. ' + (state === 'all' ? WEBSITE_FIX : FIX) +
      (original ? ' (Safari said: ' + original + ')' : ''));
    e.code = 'SITE_ACCESS_DENIED';
    return e;
  }

  // A call on an allowed-everywhere browser that never answered: the website is denied.
  function stuckError(what, ms) {
    const e = new Error(
      (what ? what + ' did not answer within ' + Math.round(ms / 1000) + ' s. ' : '') +
      'Safari gave BrowserPlug no access to this tab\'s website. ' + WEBSITE_FIX);
    e.code = 'SITE_ACCESS_DENIED';
    return e;
  }

  // Safari's rejection after the user presses Deny, for a site that was denied earlier, and
  // (measured) for a tab whose navigation has not committed yet:
  // "Invalid call to tabs.executeScript(). This extension does not have access to this tab."
  // captureVisibleTab on such a tab rejects at once with its own wording (measured):
  // "... Either the 'activeTab' permission or granted host permissions for the current
  // website are required."
  const DENIED_RE = /does not have access to this tab|granted host permissions for the current website/i;

  function textOf(error) {
    return String((error && error.message) || error || '');
  }

  function mapRejection(error) {
    if (error && error.code) return error;
    return DENIED_RE.test(textOf(error)) ? deniedError(textOf(error)) : error;
  }

  // The refusal text is also what Safari says while a tab is still loading (url "" and status
  // "loading"), so it cannot be mapped to a denial on its own. `readTab` reads the tab (behind
  // the guard); only a tab that is not in that uncommitted state was denied. A loading tab's
  // error comes back as a plain Error flagged `transient`, with no code, which the retry loop
  // of the caller treats as it treats a navigation race.
  async function classifyDenial(error, readTab) {
    if (!error || error.code || !DENIED_RE.test(textOf(error))) return error;
    let tab = null;
    try {
      tab = await readTab();
    } catch (e) {
      if (e && e.code) return e;
    }
    // Measured: a refused tab reads url "" AND status "complete", and keeps doing so. Anything
    // else is a tab that is on its way: uncommitted (url "" and loading, for about a second), or
    // committed in the instant between the refusal and this read (it has an address now). Those
    // are retried by the caller; only the stable refused signature is a denial. A tab that cannot
    // be read at all is reported as the refusal that was seen.
    if (!tab || (!tab.url && tab.status === 'complete')) return deniedError(textOf(error));
    const e = new Error('the tab is not ready for a script yet (' + (tab.status || 'unknown state') + '), so Safari ' +
      'refused it for now (' + textOf(error) + ')');
    e.transient = true;
    return e;
  }

  // Runs one tab-touching browser call under the bounds. `call` is the promise or a function
  // returning it. Not 'all': a call that has not settled after `ms` (3 s) is abandoned with
  // SITE_ACCESS_PENDING. 'all': it gets ALL_BOUND_MS and then fails as a per-site denial.
  // opts.raw leaves a rejection as Safari worded it (the caller classifies it); opts.unbounded
  // sets no timer at all (a call on a tab that has already answered). opts.proven, asked when a
  // bound runs out, answers whether Safari shows this extension the tab's page after all; if
  // it does, the call is left to run unbounded. Measured on Safari 27: an executeScript on a
  // granted tab whose page is busy (a 15 MB document still being read) waits 20 s and more
  // while tabs.get answers at once with the page's address; a tab Safari withholds reads url ""
  // or does not answer. A busy page is not a missing permission.
  function guard(call, what, ms, opts) {
    const o = opts || {};
    const ceiling = typeof o.ceilingMs === 'number' ? o.ceilingMs : null;
    const wait = typeof ms === 'number' ? ms : PENDING_MS;
    const mapped = (e) => (o.raw ? e : mapRejection(e));
    let p;
    try {
      p = typeof call === 'function' ? call() : call;
    } catch (e) {
      return Promise.reject(mapped(e));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let capTimer = null;
      let ceilingTimer = null;
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(capTimer); clearTimeout(ceilingTimer); fn(v); } };
      // opts.ceilingMs: the call may run as long as it likes inside its bound, but not past this,
      // and a call with no access bound at all (a tab that has answered) still ends here.
      if (ceiling !== null) {
        ceilingTimer = setTimeout(() => {
          const e = new Error((what ? what + ' ' : '') + 'did not answer within ' + Math.round(ceiling / 1000) +
            ' s: the page is busy or stuck');
          // A busy page, not a refusal: no SITE_ACCESS code, and a retry would only run past the ceiling.
          e.busy = true;
          done(reject, e);
        }, ceiling);
      }
      const arm = (delay, onFire) => {
        timer = setTimeout(() => {
          if (settled) return;
          // Re-read: the user may have granted access while the call waited.
          Promise.resolve(ready || refresh()).then(() => { if (!settled) onFire(); }, () => {});
        }, delay);
      };
      // At a bound: give up with `fail`, unless opts.proven says the page is visible to us.
      const atBound = (fail, elapsed) => {
        if (typeof o.proven !== 'function') { fail(); return; }
        Promise.resolve().then(o.proven).then(
          (shown) => {
            if (settled) return;
            if (!shown) { fail(); return; }
            // Shown to us, so a busy page: keep waiting, but not for ever (counted from the
            // start of the call, so the stack of waits stays under the server's timeout).
            if (capTimer === null) {
              capTimer = setTimeout(() => {
                const e = new Error((what ? what + ' ' : '') + 'did not answer within ' + Math.round(PROVEN_MAX_MS / 1000) +
                  ' s although BrowserPlug may use this page: Safari shows it the page, so the page is busy or stuck, ' +
                  'not refused');
                e.busy = true;
                done(reject, e);
              }, Math.max(0, PROVEN_MAX_MS - elapsed));
            }
          },
          () => { if (!settled) fail(); });
      };
      if (!o.unbounded) {
        arm(wait, () => atBound(() => {
          if (state !== 'all') { done(reject, pendingError(what, wait)); return; }
          // Allowed everywhere and still silent: give it the longer bound, then call it a denial.
          arm(Math.max(0, ALL_BOUND_MS - wait), () => atBound(() => {
            done(reject, state === 'all' ? stuckError(what, ALL_BOUND_MS) : pendingError(what, wait));
          }, ALL_BOUND_MS));
        }, wait));
      }
      Promise.resolve(p).then(
        (v) => done(resolve, v),
        (e) => done(reject, mapped(e)));
    });
  }

  // Tabs that have answered an injection since their document committed. A call on such a tab
  // has proven access, so it is not timed (a slow script is not a missing permission). Cleared
  // when any permission is removed (here), and by background.js when the tab's document is
  // replaced or the tab closes (forget(tabId) from its commit and removal listeners: this
  // module registers nothing but the two permissions events, so a page that refused to start
  // has no listener from it on a tab or navigation event).
  // Keyed by tab AND frame: an answer for the top frame says nothing about a subframe of another
  // origin, which Safari may refuse on its own. frame is a frame id, or 'all' for an allFrames call
  // (the probe of such a call goes to every frame, so it proves them all). forget(tabId) clears a tab.
  const answeredTabs = new Set();
  const key = (tabId, frame) => tabId + ':' + (frame === undefined || frame === null ? 0 : frame);
  const noteAnswered = (tabId, frame) => { if (typeof tabId === 'number') answeredTabs.add(key(tabId, frame)); };
  const isAnswered = (tabId, frame) => answeredTabs.has(key(tabId, frame));
  const forget = (tabId) => {
    if (tabId === undefined) { answeredTabs.clear(); return; }
    for (const k of Array.from(answeredTabs)) if (k.indexOf(tabId + ':') === 0) answeredTabs.delete(k);
  };

  // What Safari shows for a website it refuses the extension on (measured on 27.0.1, a per-site
  // Deny, also an Escaped prompt): after a navigation was issued, tabs.get answers at once with
  // status "complete", url "" and title "" and keeps answering so, no webNavigation or webRequest
  // event arrives for the tab, and no script or capture is let in. A page that is merely slow to
  // commit reads status "loading" (url "" for about a second, then its address); a restricted
  // page (the Safari start page, an extension page) has an address of its own. So the signature
  // is "complete, no url, no title, nothing heard", and it is believed only after it has held for
  // DENIED_CONFIRM_MS. observe() takes the clock as an argument (a caller with a fake clock).
  // `heard` is true when any navigation or request event for the tab arrived since the
  // navigation began; a tab that was heard from is not refused.
  function deniedWatch() {
    let since = null;
    return {
      observe(tab, heard, nowMs) {
        const signature = !!tab && !heard && tab.status === 'complete' && !tab.url && !tab.title;
        if (!signature) { since = null; return false; }
        if (since === null) { since = nowMs; return false; }
        return nowMs - since >= DENIED_CONFIRM_MS;
      }
    };
  }

  function deniedPageError(target) {
    const e = new Error(
      'Safari shows BrowserPlug nothing of this tab' + (target ? ' after the navigation to ' + target : '') +
      ': it reads complete with no address and no title, and no navigation or request event arrived for ' +
      'it, which is how Safari reports a website it refuses the extension on. ' +
      (state === 'all' ? WEBSITE_FIX : FIX));
    e.code = 'SITE_ACCESS_DENIED';
    return e;
  }

  // The bound a call is under right now, for a deadline written into injected code.
  const boundMs = () => (state === 'all' ? ALL_BOUND_MS : PENDING_MS);

  // A pinned tab appears once per window in tabs.query({}), with the same id each time.
  function dedupeTabs(tabs) {
    if (!Array.isArray(tabs)) return tabs;
    const seen = new Set();
    const out = [];
    for (const t of tabs) {
      if (t && typeof t.id === 'number') {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
      }
      out.push(t);
    }
    return out;
  }

  // Whether the user has granted this origin. permissions.contains answers at once and raises
  // no prompt, so it is the check for a background fetch that is not a tab call. Anything but
  // a clear yes is a no, so an unreadable state never lets a fetch raise a prompt.
  // Safari's match patterns carry no port: contains({origins: ['http://localhost:47974/*']})
  // throws "is not a valid pattern" (measured), and a grant covers the host on every port.
  async function originAllowed(origin) {
    if (state === 'all') return true;
    const p = perms();
    if (!p || !origin) return false;
    let pattern;
    try {
      const u = new URL(String(origin));
      pattern = u.protocol + '//' + u.hostname + '/*';
    } catch (e) { return false; }
    try {
      return !!(await p.contains({ origins: [pattern] }));
    } catch (e) { return false; }
  }

  // A background fetch to another origin raises Safari's per-site prompt when the origin is not
  // allowed (the probe's first https fetch failed with "Load failed" while permissions.onAdded
  // fired for that origin), and nobody is there to answer it. The usage panels fetch from
  // claude.ai, chatgpt.com, github.com and the like on a timer; with this gate a fetch is made
  // only for an origin permissions.contains already says is allowed, and is otherwise refused at
  // once with the instruction. permissions.contains is not a tab call and raises no prompt.
  async function fetchGate(origins, run, label) {
    const list = [].concat(origins || []);
    for (const origin of list) {
      if (!(await originAllowed(origin))) {
        const e = new Error((label ? label + ': ' : '') + 'Safari has not allowed BrowserPlug on ' + origin +
          ', so it does not fetch from there (a fetch would raise a permission prompt nobody answers). ' + FIX);
        e.code = 'SITE_ACCESS_ORIGIN';
        throw e;
      }
    }
    return run();
  }

  const p0 = perms();
  if (p0) {
    for (const name of ['onAdded', 'onRemoved']) {
      const ev = api.permissions[name];
      if (ev && typeof ev.addListener === 'function') {
        ev.addListener(() => { if (name === 'onRemoved') forget(); refresh(); });
      }
    }
  }
  refresh();

  root.browserplugSiteAccess = {
    PENDING_MS,
    ALL_BOUND_MS,
    INSTRUCTION: FIX,
    state: () => state,
    ready: () => ready || refresh(),
    refresh,
    onChange,
    guard,
    mapRejection,
    classifyDenial,
    dedupeTabs,
    noteAnswered,
    isAnswered,
    forget,
    boundMs,
    originAllowed,
    fetchGate,
    deniedWatch,
    deniedPageError,
    DENIED_CONFIRM_MS,
    PROVEN_MAX_MS,
    REQUEST_CEILING_MS,
    // Exposed for the tests of this module.
    pendingError,
    deniedError
  };
})();
