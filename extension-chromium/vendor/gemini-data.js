/*
 * BrowserPlug: Google Gemini usage: DATA layer
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Fetch / parse / cache the 5-hour and weekly Gemini allowances of the Google account this
 * browser profile is signed in with. Loaded in the BACKGROUND page (needs the logged-in
 * cookies). Publishes `GeminiData`. The display half is gemini-view.js. This file is also a
 * Safari background script: ASCII only, `\u` escapes for anything else.
 *
 * A second source, chosen in Options (`geminiSource`: app | antigravity | both), is Antigravity,
 * Google's IDE: the BrowserPlug server reads it on its own machine and the store only asks the
 * server (see the Antigravity section below). With source `antigravity` this file sends nothing
 * to gemini.google.com.
 *
 * ONE request per read, no RPC and no XSRF token:
 *
 *   GET https://gemini.google.com/u/<N>/usage   (cookies, nothing else)
 *
 * The server renders the numbers into the HTML of that page, in `data-bg3-relay-preload`
 * scripts whose `chunk` events concatenate into one JSON array (viewer ->
 * if_can_see_usage_limits -> rpcs -> getUsageInfo). `WIZ_global_data` carries who the page
 * belongs to: `S06Grb` (numeric Google id), `oPEP7c` (e-mail), `QrtxK` (the N of /u/N/).
 * No DOMParser: an MV3 service worker has none.
 *
 * Which N? A browser can hold several Google accounts and only one may have a plan. The
 * account is FOUND, never configured: the last good `{accountId, index}` is the hint and costs
 * one request; when it no longer fits, /u/0, /u/1, ... are walked and the best plan wins.
 *
 * TRAPS, all measured (see .tmp/docs/gemini-usage-probe-2026-12-14.md):
 *   - Signed out is a 200 with an empty `S06Grb`, never an HTTP error.
 *   - An index that does not exist silently answers as account 0: `QrtxK` is checked.
 *   - A Workspace account is a 200 without `getUsageInfo` ("noUsage"), not an error.
 *   - `pools` come in any order; they are picked by `poolType`.
 *   - The e-mail and `SNlM0e` (the page's XSRF value) are never stored, logged or put in an
 *     error message. The e-mail lives on the in-memory reading only; `SNlM0e` is never read.
 */
(function () {
  'use strict';

  const ORIGIN = 'https://gemini.google.com';
  const SIGNED_OUT = 'not signed in to gemini.google.com';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  // Each request gives up after REQUEST_TIMEOUT_MS. One that never answers would keep the
  // store's single in-flight read pending for good: every later get() joins it, the popup
  // draws no usage, and Options stays on "Checking..." until the extension reloads.
  const REQUEST_TIMEOUT_MS = 15000;
  const timedFetch = (url, init) =>
    fetch(url, Object.assign({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }, init));
  // A body that cannot be read is "no body": the page then parses as unreadable. A body the
  // request's own timeout cut off is not: it says nothing about the sign-in, so it is passed on
  // to be read as the stall it is. Swallowed, it would read as signed out, wiping the cached
  // numbers and hiding the card.
  const textOrEmpty = (r) => r.text().catch((err) => {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err;
    return '';
  });

  // How many /u/<N> slots a discovery looks at, and how many identity-less slots in a row end it.
  const MAX_SLOTS = 10;
  const MAX_BLANK_RUN = 3;
  // A free account chosen while no paid one existed must not hide a plan bought later.
  const REDISCOVER_FREE_MS = 6 * 3600e3;

  const WINDOWS = {
    GXU_FIVE_HOURLY: { seconds: 18000, name: '5-hour' },
    GXU_WEEKLY: { seconds: 604800, name: 'weekly' },
  };

  const usageUrl = (index) => `${ORIGIN}/u/${Math.max(0, Math.floor(Number(index)) || 0)}/usage`;

  // ---- parsing ------------------------------------------------------------

  const WIZ_MARK = 'WIZ_global_data = ';
  const RELAY_MARK = 'data-bg3-relay-preload';

  // The text of every `<script ... data-bg3-relay-preload ...>` element, in document order. A
  // forward scan with indexOf, never a regex: a body full of unterminated `<script ` tags made
  // the old pattern backtrack quadratically and freeze the background page.
  function relayScripts(html) {
    const out = [];
    let from = 0;
    for (;;) {
      const open = html.indexOf('<script', from);
      if (open < 0) break;
      const tagEnd = html.indexOf('>', open);
      if (tagEnd < 0) break;
      if (!html.slice(open, tagEnd).includes(RELAY_MARK)) { from = tagEnd + 1; continue; }
      const close = html.indexOf('</script>', tagEnd + 1);
      if (close < 0) break;
      out.push(html.slice(tagEnd + 1, close));
      from = close + 9;
    }
    return out;
  }

  function readWiz(html) {
    const at = html.indexOf(WIZ_MARK);
    if (at < 0) return null;
    const from = at + WIZ_MARK.length;
    const end = html.indexOf('</script>', from);
    if (end < 0) return null;
    try {
      const wiz = JSON.parse(html.slice(from, end).trim().replace(/;$/, ''));
      return wiz && typeof wiz === 'object' ? wiz : null;
    } catch (e) { return null; }
  }

  // The `getUsageInfo` object, or null when the page has none (Workspace account, or relay
  // chunks missing or unreadable). The chunk events are grouped by the id of the relay query
  // they belong to (`usage:0`), each group is joined in document order and parsed on its own:
  // another query's chunks on the same page must not spoil the usage one. Events that carry
  // no id form one group of their own.
  function readUsageInfo(html) {
    const groups = new Map();
    for (const body of relayScripts(html)) {
      let j;
      try { j = JSON.parse(body); } catch (e) { continue; }
      for (const ev of (j && Array.isArray(j.events) ? j.events : [])) {
        if (!ev || ev.kind !== 'chunk' || typeof ev.chunk !== 'string') continue;
        const id = typeof ev.id === 'string' ? ev.id : '';
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(ev.chunk);
      }
    }
    for (const chunks of groups.values()) {
      try {
        const p = JSON.parse(chunks.join(''));
        const v = p && p[0] && p[0].data && p[0].data.viewer;
        const info = v && v.if_can_see_usage_limits && v.if_can_see_usage_limits.rpcs
          && v.if_can_see_usage_limits.rpcs.getUsageInfo;
        if (info && typeof info === 'object') return info;
      } catch (e) { /* not this query */ }
    }
    return null;
  }

  // The page as one of four kinds. Only `S06Grb`, `oPEP7c` and `QrtxK` are taken from the
  // WIZ block; the rest of it (the XSRF value above all) goes out of scope with this call.
  function parsePage(html) {
    const text = typeof html === 'string' ? html : '';
    const wiz = readWiz(text);
    if (!wiz) return { kind: 'unreadable' };
    const id = wiz.S06Grb;
    const email = wiz.oPEP7c;
    const hasId = (typeof id === 'string' && id !== '') || (typeof id === 'number' && isFinite(id));
    if (!hasId || typeof email !== 'string' || !email) return { kind: 'signedOut' };
    const rawIndex = wiz.QrtxK;
    const n = typeof rawIndex === 'number' ? rawIndex
      : (typeof rawIndex === 'string' && rawIndex.trim() !== '' ? Number(rawIndex) : NaN);
    const who = { accountId: String(id), email, index: Number.isInteger(n) && n >= 0 ? n : null };
    const info = readUsageInfo(text);
    if (!info) return Object.assign({ kind: 'noUsage' }, who);
    return Object.assign({
      kind: 'usage',
      tier: typeof info.subscriptionTier === 'string' && info.subscriptionTier ? info.subscriptionTier : null,
      pools: Array.isArray(info.pools) ? info.pools : [],
    }, who);
  }

  // "TIER2" -> "Tier 2", "SOME_PLAN" -> "Some plan". A code that is not known is made readable,
  // never guessed at (no "Ultra" for TIER2).
  function planName(tier) {
    if (typeof tier !== 'string' || !tier.trim()) return null;
    const code = tier.trim();
    if (code === 'TIER0') return 'Free';
    if (code === 'TIER1') return 'Pro';
    const t = /^tier[\s_]*(\d+)$/i.exec(code);
    if (t) return `Tier ${t[1]}`;
    const s = code.toLowerCase().replace(/[_\s]+/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // One pool as a window, or null when it is missing or its percentage is not a number.
  // `percentageUsed` is treated as a PERCENT (only 0 has been seen live, see the probe doc).
  function parseWindow(pool, spec) {
    if (!pool || typeof pool !== 'object') return null;
    const v = pool.percentageUsed;
    const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    if (!isFinite(n)) return null;
    const at = pool.gxu && typeof pool.gxu.windowRefreshesAt === 'string'
      ? Date.parse(pool.gxu.windowRefreshesAt) : NaN;
    return {
      percent: clamp(n, 0, 100),
      resetsAt: isFinite(at) ? new Date(at).toISOString() : null,
      windowSeconds: spec.seconds,
      windowName: spec.name,
    };
  }

  // The reading for a `usage` page. Pools are chosen by `poolType`; BOUNDED_CAP_DAILY has no
  // reset time, the page does not draw it, and it is ignored.
  function parseUsage(page, now) {
    const pools = (page && Array.isArray(page.pools)) ? page.pools : [];
    const pick = (type) => parseWindow(pools.find((p) => p && p.poolType === type), WINDOWS[type]);
    const session = pick('GXU_FIVE_HOURLY');
    const weekly = pick('GXU_WEEKLY');
    const fetchedAt = now == null ? Date.now() : now;
    if (!session && !weekly) return noLimits(fetchedAt);
    return {
      ok: true, fetchedAt,
      accountId: page.accountId, accountEmail: page.email, accountIndex: page.index,
      plan: planName(page.tier), tier: page.tier || null,
      session, weekly,
    };
  }

  function noLimits(fetchedAt) {
    return {
      ok: true, noLimits: true, fetchedAt,
      accountId: null, accountEmail: null, accountIndex: null, plan: null, tier: null,
      session: null, weekly: null,
    };
  }

  // ---- network ------------------------------------------------------------

  // One /u/<index>/usage page, parsed. Throws on an HTTP error and on a stall.
  async function fetchPage(index) {
    const r = await timedFetch(usageUrl(index), { credentials: 'include', redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return parsePage(await textOrEmpty(r));
  }

  // TIER<n> by n; a tier that is not of that form ranks below every numbered one.
  function tierRank(tier) {
    const m = /^TIER(\d+)$/.exec(tier || '');
    return m ? Number(m[1]) : -1;
  }

  const UNEXPECTED = 'unexpected response';
  const isStall = (err) => !!err && (err.name === 'TimeoutError' || err.name === 'AbortError');

  // Walk /u/0, /u/1, ... and return the readable pages in index order. A slot whose index
  // comes back different from the one asked for is Google wrapping to account 0: the walk
  // is over. A slot with no identity may be an expired session in the middle of the list, so
  // only MAX_BLANK_RUN of them in a row end it. `seen` maps an index to a page already fetched.
  // A slot that fails (an HTTP error, a dropped connection) AFTER an account was found ends the
  // walk with what is in hand: one bad slot must not throw away a reading that is already
  // there. A stall is not swallowed (the store reports it as one), and a failure before any
  // account was found is thrown.
  async function walk(seen) {
    const found = [];
    const unreadableAt = new Set();
    let blank = 0, signedOut = 0;
    for (let n = 0; n < MAX_SLOTS; n++) {
      let page;
      if (seen.has(n)) page = seen.get(n);
      else {
        try { page = await fetchPage(n); } catch (err) {
          if (found.length && !isStall(err)) break;
          throw err;
        }
      }
      if (typeof page.index === 'number' && page.index !== n) break;
      if (page.kind === 'signedOut' || page.kind === 'unreadable') {
        if (page.kind === 'signedOut') signedOut += 1; else unreadableAt.add(n);
        blank += 1;
        if (blank >= MAX_BLANK_RUN) break;
        continue;
      }
      blank = 0;
      found.push({ page, n });
    }
    return { found, signedOut, unreadableAt };
  }

  // The reading for a page read at slot `n`, with its index filled in when the page carried none.
  function readingFor(page, n) {
    const r = parseUsage(page, Date.now());
    if (r.accountIndex == null && !r.noLimits) r.accountIndex = n;
    return r;
  }

  // The reading a `usage` page read at slot `n` gives, or null when it gives no window at all.
  function windowsOf(page, n) {
    if (!page || page.kind !== 'usage') return null;
    const r = readingFor(page, n);
    return r.noLimits ? null : r;
  }

  // Discovery: walk the slots and choose among the accounts that have a readable window.
  //   - A `usage` page whose pools yield no window is NOT "no limits": either its pool names are
  //     not known yet (a tier above Pro) or the page format moved. It never ranks and never wins,
  //     and when nothing else can be read it makes the answer "unexpected response", so the
  //     store keeps the last good numbers. Only an identity with no usage (a Workspace account) or
  //     an explicitly empty `pools` array says "no limits".
  //   - The hinted account that is present but unusable, or whose slot did not answer as a page at
  //     all, is not "gone": picking another account then would switch the card for hours. That is
  //     "unexpected response" too, except that a rediscovery may still move to a higher tier.
  async function discover(hint, seen) {
    const { found, signedOut, unreadableAt } = await walk(seen);
    const candidates = [];
    let unrecognised = 0;
    for (const f of found) {
      const reading = windowsOf(f.page, f.n);
      if (reading) candidates.push({ page: f.page, n: f.n, reading });
      else if (f.page.kind === 'usage' && f.page.pools.length) unrecognised += 1;
    }
    const hintedId = hint ? String(hint.accountId) : null;
    const hinted = hint ? candidates.find((c) => c.page.accountId === hintedId) : null;
    let best = hint && hint.rediscover ? null : hinted;
    if (!best && candidates.length) {
      best = candidates[0];
      for (const c of candidates) if (tierRank(c.page.tier) > tierRank(best.page.tier)) best = c;
      if (hinted && tierRank(hinted.page.tier) === tierRank(best.page.tier)) best = hinted;
    }
    if (hint && !hinted) {
      const unusable = found.some((f) => f.page.accountId === hintedId) || unreadableAt.has(hint.index);
      const upgrade = best && hint.rediscover && tierRank(best.page.tier) > tierRank(hint.tier || 'TIER0');
      if (unusable && !upgrade) throw new Error(UNEXPECTED);
    }
    if (best) return best.reading;
    if (unrecognised) throw new Error(UNEXPECTED);
    if (found.length) return noLimits(Date.now());
    if (signedOut) throw new Error(SIGNED_OUT);
    throw new Error(UNEXPECTED);
  }

  // Fetch + parse. `hint` is {accountId, index} of the account read last time, or null. With
  // `hint.rediscover` the one-request shortcut is skipped and the best tier wins, the hinted
  // account only deciding a tie (so two free accounts do not swap places every few hours).
  // Throws on any failure; SIGNED_OUT is the one message the view special-cases, so keep its
  // spelling. A timeout propagates as the TimeoutError it is (the store reads it as a stall).
  async function fetchUsage(hint) {
    const h = hint && hint.accountId != null && Number.isInteger(hint.index) && hint.index >= 0 ? hint : null;
    if (h && h.rediscover) {
      // The 6-hourly look at the other accounts is a luxury: when it fails, the hinted account's
      // own page (the one-request path) still answers, and a failed walk must not take it down.
      try { return await discover(h, new Map()); } catch (err) {
        if (err && err.message === SIGNED_OUT) throw err;
        let page;
        try { page = await fetchPage(h.index); } catch (e) { throw err; }
        const r = page.accountId === String(h.accountId) ? windowsOf(page, h.index) : null;
        if (r) return r;
        throw err;
      }
    }
    const seen = new Map();
    if (h) {
      const page = await fetchPage(h.index);
      seen.set(h.index, page);
      // The hinted slot answered as the hinted account but not with a readable usage page (or
      // did not answer as a page at all): the account is there, its page is not. Throw, so the
      // store keeps the last numbers, instead of walking on and adopting someone else.
      if (page.kind === 'unreadable') throw new Error(UNEXPECTED);
      if (page.accountId === String(h.accountId)) {
        const r = windowsOf(page, h.index);
        if (r) return r;
        throw new Error(UNEXPECTED);
      }
    }
    return discover(h, seen);
  }

  // ---- Antigravity (read by the BrowserPlug server, never by this file) -----------------

  // The Google card has two sources: the Gemini web app (the fetches above) and Antigravity,
  // Google's IDE, which the SERVER reads on its own machine and answers over the existing
  // socket (`server.get_antigravity_usage`, payload `{ read: true }`; the server's answer is
  // snake_case, see server/usage_panels/antigravity_data.py). Nothing here touches
  // gemini.google.com for that source, and nothing here reads Antigravity.
  const SOURCES = ['app', 'antigravity', 'both'];
  // An unknown or missing value is the default, never an error.
  const normalizeSource = (v) => (SOURCES.includes(v) ? v : 'both');

  // What the server answers that this file passes on as it is; anything else is "unreadable".
  const SERVER_STATES = ['ok', 'not_installed', 'not_running', 'signed_out', 'unreadable', 'pending'];
  // The leg states in which the last good reading is kept on show (dimmed, "as of HH:MM"): the
  // app is there but cannot be read right now. Not `signed_out` (the old numbers may be another
  // account's) and not `not_installed` (nothing to read, quietly).
  const HOLD_STATES = ['not_running', 'unreadable', 'no_server', 'server_no_answer', 'pending'];
  // A held reading older than this is not shown any more.
  const HOLD_MAX_MS = 7 * 86400e3;
  // Two states only the extension can make, from what requestFromServer says. A server older than
  // this extension never answers the verb, so it is the timeout: the card names the likely skew.
  const NO_SERVER_TEXT = 'not connected to the BrowserPlug server';
  const NO_ANSWER_TEXT = 'the BrowserPlug server did not answer (it may be older than this extension)';
  const ASK_TIMEOUT_MS = 10000;
  const PENDING_RETRY_MS = 1200;
  // With two sources, a read that nobody forced (the popup's) waits for the slower leg only this
  // long after the faster one has answered; the slower one then shows as "reading" and finishes
  // into its cache for the next ask.
  const SOFT_DEADLINE_MS = 1500;
  // The sampler backs off a signed-out provider, but only when EVERY selected leg is signed out.
  // With Both and Antigravity readable, a signed-out Gemini app would be read at full rate (three
  // requests per tick), so the store paces the app leg itself, the way the sampler would.
  const APP_BACKOFF_CAP_MINUTES = 60;
  const ACCOUNT_SHAPE = /^[0-9a-f]{16}$/;

  const errorText = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);

  // The server's window {percent, resets_at, window_seconds} in the store's window shape, or
  // null when it is missing or its percentage is not a number (unknown, never 0 or 100).
  function serverWindow(w, spec) {
    if (!w || typeof w !== 'object') return null;
    const v = w.percent;
    const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    if (!isFinite(n)) return null;
    const at = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    const secs = Number(w.window_seconds);
    return {
      percent: clamp(n, 0, 100),
      resetsAt: isFinite(at) ? new Date(at).toISOString() : null,
      windowSeconds: isFinite(secs) && secs > 0 ? secs : spec.seconds,
      windowName: spec.name,
    };
  }

  // The server's answer as one leg reading (no history yet): { state, numbers, stale, error,
  // plan, accountId, label, models: {session, weekly}, other: {session, weekly} }. `numbers` is
  // true when any window has a percentage. An `ok` answer without a single number is unreadable:
  // it would draw an empty card that claims to be fine.
  function parseAntigravity(answer) {
    const a = answer && typeof answer === 'object' ? answer : null;
    const pair = (g) => ({
      session: serverWindow(g && g.session, WINDOWS.GXU_FIVE_HOURLY),
      weekly: serverWindow(g && g.weekly, WINDOWS.GXU_WEEKLY),
    });
    const out = {
      state: 'unreadable', numbers: false, stale: false, error: null, at: null,
      plan: null, accountId: null, label: null,
      models: { session: null, weekly: null }, other: { session: null, weekly: null },
    };
    if (!a) { out.error = UNEXPECTED; return out; }
    const state = typeof a.state === 'string' ? a.state : '';
    out.error = errorText(a.error);
    if (!SERVER_STATES.includes(state)) {
      // `not_selected` lands here too: the extension always asks with read:true.
      out.error = out.error || UNEXPECTED;
      return out;
    }
    out.state = state;
    out.plan = typeof a.plan === 'string' && a.plan.trim() ? a.plan.trim() : null;
    out.accountId = typeof a.account === 'string' && ACCOUNT_SHAPE.test(a.account) ? a.account : null;
    out.label = typeof a.label === 'string' && a.label ? a.label : null;
    out.stale = a.stale === true;
    out.at = typeof a.at === 'number' && isFinite(a.at) && a.at > 0 ? a.at : null;
    out.models = pair(a.models);
    out.other = pair(a.other);
    out.numbers = !!(out.models.session || out.models.weekly || out.other.session || out.other.weekly);
    if (state === 'ok' && !out.numbers) { out.state = 'unreadable'; out.error = out.error || UNEXPECTED; }
    return out;
  }

  // A rejection of requestFromServer as a leg reading. Its texts are 'Not connected to server',
  // 'Request to server timed out' and whatever message the server's error frame carried.
  function parseAskFailure(err) {
    const msg = String((err && err.message) || err || '');
    const out = parseAntigravity(null);
    if (/not connected/i.test(msg)) { out.state = 'no_server'; out.error = NO_SERVER_TEXT; }
    else if (/timed out/i.test(msg)) { out.state = 'server_no_answer'; out.error = NO_ANSWER_TEXT; }
    else out.error = errorText(msg) || UNEXPECTED;
    return out;
  }

  // ---- the held reading ---------------------------------------------------

  // What is stored of a good read: { fetchedAt, accountId, plan, models, other } with each window
  // as { percent, resetsAt, windowSeconds } (the name comes back from the slot). No label.
  const lastWindow = (w) => (w ? { percent: w.percent, resetsAt: w.resetsAt, windowSeconds: w.windowSeconds } : null);
  const lastPool = (g) => ({ session: lastWindow(g && g.session), weekly: lastWindow(g && g.weekly) });
  function lastOf(leg) {
    return {
      fetchedAt: leg.fetchedAt, accountId: leg.accountId, plan: leg.plan,
      models: lastPool(leg.models), other: lastPool(leg.other),
    };
  }

  // A stored reading back in the leg's shape, or null when it is not one. Storage is not trusted.
  function loadLast(v) {
    if (!v || typeof v !== 'object') return null;
    const at = v.fetchedAt;
    if (typeof at !== 'number' || !isFinite(at) || at <= 0) return null;
    const win = (w, spec) => {
      if (!w || typeof w !== 'object') return null;
      const percent = typeof w.percent === 'number' && isFinite(w.percent) ? clamp(w.percent, 0, 100) : NaN;
      if (isNaN(percent)) return null;
      const end = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN;
      const secs = Number(w.windowSeconds);
      return {
        percent, resetsAt: isFinite(end) ? new Date(end).toISOString() : null,
        windowSeconds: isFinite(secs) && secs > 0 ? secs : spec.seconds, windowName: spec.name,
      };
    };
    const pool = (g) => ({
      session: win(g && g.session, WINDOWS.GXU_FIVE_HOURLY), weekly: win(g && g.weekly, WINDOWS.GXU_WEEKLY),
    });
    const models = pool(v.models);
    const other = pool(v.other);
    if (!(models.session || models.weekly || other.session || other.weekly)) return null;
    return {
      fetchedAt: at,
      accountId: typeof v.accountId === 'string' && ACCOUNT_SHAPE.test(v.accountId) ? v.accountId : null,
      plan: typeof v.plan === 'string' && v.plan.trim() ? v.plan.trim() : null,
      models, other,
    };
  }

  // ---- store --------------------------------------------------------------

  // A failed fetch is not retried on every get(). The popup asks every 2 s while its
  // Usage tab is open, so a signed-out browser would otherwise send a request each time.
  // The failure's answer is replayed for RETRY_AFTER_FAILURE_MS, or the refresh interval
  // if that is shorter; get(true) skips the wait.
  const RETRY_AFTER_FAILURE_MS = 60000;

  // Session-window rollover test, as in openai-data.js (copied: the data files are loaded
  // separately). `windowRefreshesAt` jitters by a moment between calls; a real rollover moves
  // it by the window's length.
  //
  // WHILE A WINDOW IS UNUSED Google moves `windowRefreshesAt` forward with every read (read
  // time plus the full window), so both trackers see a "moved" deadline and restart on every
  // sample. That is correct, not a bug: the chart shows one point at 0 %. Do not special-case it.
  const WINDOW_ROLLOVER_MS = 2 * 60000;
  const SESSION_FALLBACK_MS = 5 * 3600e3;
  // Usage only climbs inside a window, so a fall of more than this many points is a reset
  // that kept the deadline.
  const RESET_DROP = 1;

  // Cache + refresh interval + in-flight de-duplication, plus the history behind the Usage
  // tab's chart: the session samples of the current 5-hour window and the weekly ones
  // (period-history.js). INSTANTIATE ONCE, in the background page.
  //   opts.local: a storage.local-like {get,set,remove}; omit -> no persistence.
  //   opts.fetchUsage: injectable fetch (for tests), called with the hint or null.
  //   opts.refreshMinutes: 1..60.
  //   opts.getSource: async, 'app' | 'antigravity' | 'both'. Awaited at the top of EVERY get(),
  //     before any request: with 'antigravity' nothing is sent to gemini.google.com. The default
  //     reads `geminiSource` from storage.sync itself, so a message that arrives before the
  //     background has applied its settings still obeys the user's choice.
  //   opts.readAntigravity: (body) => Promise of the server's answer to
  //     `server.get_antigravity_usage`. Without it the Antigravity leg is "no server".
  //   opts.gateApp: (run) => run(), wrapped around the Gemini-app fetch ONLY (Safari's site-access
  //     gate), so a refused gemini.google.com never blocks the Antigravity leg.
  //   opts.pendingRetryMs, opts.antigravityHistoryKey, opts.appBackoffKey, opts.softDeadlineMs: for tests.
  //   get(force, { background }): `background` marks the sampler's read. With source 'both' the
  //   app leg is then paced while it is signed out (see APP_BACKOFF_CAP_MINUTES); any other read
  //   ends the pacing, as it ends the sampler's own back-off.
  //
  // Two legs, each with its own cache and failure memory, run side by side and are combined:
  // one leg's failure never hides the other. Source 'app' answers exactly as before plus
  // `source`; with Antigravity on, the answer is
  //   { ok, fetchedAt, source, signedOut, stale, stalled, error,
  //     ...the app's fields at the top level when the app leg has numbers,
  //     app: { ok, signedOut, stalled, stale, error, noLimits } | null,
  //     antigravity: { state, ok, stale, stalled, error, fetchedAt, plan, accountId, label,
  //       models: { session, weekly, history, sessionWindow, weeklyHistory, weeklyWindow },
  //       other: { session, weekly } } | null }
  function createUsageStore(opts) {
    opts = opts || {};
    const local = opts.local || null;
    const HISTORY_KEY = opts.historyKey || 'geminiUsageHistory';
    const AG_HISTORY_KEY = opts.antigravityHistoryKey || 'antigravityUsageHistory';
    // The last good Antigravity reading, kept so the card can show it (dimmed) while Antigravity
    // cannot be read, also after a browser restart. Numbers, the opaque account id and the plan
    // name only: never the label (an e-mail).
    const AG_LAST_KEY = opts.antigravityLastKey || 'antigravityLastReading';
    const nowMs = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const APP_BACKOFF_KEY = opts.appBackoffKey || 'geminiAppBackoff';
    const softDeadlineMs = opts.softDeadlineMs == null ? SOFT_DEADLINE_MS : Math.max(0, Number(opts.softDeadlineMs) || 0);
    // The account to read first. A second key because PeriodHistory's entry has no room for it.
    // It holds the numeric id, the index, the tier and `at` (when the accounts were last looked
    // through, so the 6-hour rule counts wall time across worker and browser restarts: an MV3
    // service worker cold-starts for nearly every alarm tick): never the e-mail.
    const HINT_KEY = opts.hintKey || 'geminiUsageAccount';
    const HISTORY_MAX = opts.historyMax || 600;
    const doFetch = opts.fetchUsage || fetchUsage;
    const getSource = opts.getSource || defaultGetSource;
    const readAntigravity = typeof opts.readAntigravity === 'function' ? opts.readAntigravity : null;
    const gateApp = typeof opts.gateApp === 'function' ? opts.gateApp : (run) => run();
    const pendingRetryMs = opts.pendingRetryMs == null ? PENDING_RETRY_MS : Math.max(0, Number(opts.pendingRetryMs) || 0);
    // Samples per account, so signing in as another account neither clears them nor shows them.
    // The Gemini app's accounts are Google ids (res.accountId); Antigravity's are the server's
    // opaque 16-hex id (else 'unknown'). Same shape, two keys.
    const makeAccountSet = (key) => globalThis.PeriodHistory.createAccountSet({
      local, key,
      create: () => ({ history: [], windowEnd: null, weekly: globalThis.PeriodHistory.create() }),
      save: (a) => Object.assign({ windowEnd: a.windowEnd, samples: a.history }, a.weekly.toJSON()),
      load: (a, saved) => {
        if (Array.isArray(saved.samples)) {
          a.history = saved.samples.slice(-HISTORY_MAX);
          a.windowEnd = saved.windowEnd || null;
        }
        a.weekly.restore(saved);
      },
    });
    const accounts = makeAccountSet(HISTORY_KEY);
    const agAccounts = makeAccountSet(AG_HISTORY_KEY);
    let refreshMs = clamp(Number(opts.refreshMinutes) || 30, 1, 60) * 60000;
    let cache = null, inflight = null;
    let failure = null;   // { at, answer } of the last failed fetch
    let hint = null;      // { accountId, index, tier, at } of the account read last
    let lastDiscovery = 0;

    const hintReady = (async () => {
      if (!local) return;
      try {
        const got = await local.get(HINT_KEY);
        const h = got && got[HINT_KEY];
        if (h && typeof h.accountId === 'string' && h.accountId && Number.isInteger(h.index) && h.index >= 0) {
          // An `at` in the future (the clock moved back) would postpone the rediscovery: ignore it.
          const at = typeof h.at === 'number' && isFinite(h.at) && h.at > 0 && h.at <= Date.now() ? h.at : 0;
          hint = { accountId: h.accountId, index: h.index, tier: typeof h.tier === 'string' ? h.tier : null, at };
          lastDiscovery = at;
        }
      } catch (e) { /* first run or unavailable: no hint */ }
    })();
    // { gap, until }: the app leg is signed out and is not read by the sampler before `until`. Only
    // numbers, never the e-mail; persisted because an MV3 worker is evicted between two ticks.
    let appBackoff = null;
    const appBackoffReady = (async () => {
      if (!local) return;
      try {
        const got = await local.get(APP_BACKOFF_KEY);
        const b = got && got[APP_BACKOFF_KEY];
        if (b && Number.isInteger(b.gap) && b.gap >= 1 && typeof b.until === 'number' && isFinite(b.until)) {
          appBackoff = { gap: b.gap, until: b.until };
        }
      } catch (e) { /* first run or unavailable: full rate */ }
    })();
    let agLast = null;    // { fetchedAt, accountId, plan, models, other } of the last good read
    const agLastReady = (async () => {
      if (!local) return;
      try {
        const got = await local.get(AG_LAST_KEY);
        agLast = loadLast(got && got[AG_LAST_KEY]);
      } catch (e) { /* first run or unavailable: nothing held */ }
    })();
    const ready = Promise.all([accounts.ready, agAccounts.ready, hintReady, appBackoffReady, agLastReady]);

    function setAgLast(v) {
      agLast = v ? loadLast(v) : null;   // the in-memory copy has the same shape as a loaded one
      if (!local) return;
      try {
        const p = v ? local.set({ [AG_LAST_KEY]: v }) : local.remove(AG_LAST_KEY);
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* best-effort */ }
    }

    function setAppBackoff(b) {
      if (!b && !appBackoff) return;
      appBackoff = b;
      if (!local) return;
      try {
        const p = b ? local.set({ [APP_BACKOFF_KEY]: b }) : local.remove(APP_BACKOFF_KEY);
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* best-effort */ }
    }

    function setHint(h) {
      const same = h
        ? !!hint && hint.accountId === h.accountId && hint.index === h.index && hint.tier === h.tier && hint.at === h.at
        : !hint;
      hint = h;
      if (same || !local) return;
      try {
        const p = h ? local.set({ [HINT_KEY]: h }) : local.remove(HINT_KEY);
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* best-effort */ }
    }

    // The session window's length comes from the payload; a reading without one is a 5-hour window.
    const sessionMs = (res) => (res.session && res.session.windowSeconds > 0
      ? res.session.windowSeconds * 1000 : SESSION_FALLBACK_MS);

    // `needReset`: Antigravity's idle windows may come without a reset time, and a window with
    // no end has no extent to plot, so such a reading records nothing.
    function recordSession(a, res, needReset) {
      const s = res.session;
      if (!s) return;
      const end = s.resetsAt ? new Date(s.resetsAt).getTime() : null;
      if (needReset && !end) return;
      const percent = Number(s.percent) || 0;
      const last = a.history[a.history.length - 1];
      const moved = !!end && !!a.windowEnd && Math.abs(end - a.windowEnd) > WINDOW_ROLLOVER_MS;
      const dropped = !!last && last.session - percent > RESET_DROP;
      if (moved || dropped) { a.history = []; a.windowEnd = end || a.windowEnd; }
      else if (end && !a.windowEnd) a.windowEnd = end;
      a.history.push({ t: res.fetchedAt || Date.now(), session: percent });
      if (a.history.length > HISTORY_MAX) a.history.splice(0, a.history.length - HISTORY_MAX);
    }

    // The cache holds the bare reading; what the popup gets also carries the samples. A reading
    // with no limits belongs to no account and touches no history.
    function attach(res) {
      const out = Object.assign({}, res);
      if (res.noLimits || !res.accountId) { out.history = []; out.weeklyHistory = []; return out; }
      const a = accounts.use(res.accountId);
      out.history = a.history.slice();
      if (res.session && a.windowEnd) out.sessionWindow = { start: a.windowEnd - sessionMs(res), end: a.windowEnd };
      return a.weekly.attach(out);
    }

    // ---- the Gemini app leg (round 1, unchanged except for the gate) ----------

    // The app leg as the sources combine it. `paced` is true with source 'both' only (alone, the
    // app's signed-out answer already reaches the sampler, which backs off by itself).
    async function getApp(force, background, paced) {
      if (!paced) return readApp(force);
      if (!background) { setAppBackoff(null); return readApp(force); }
      const now = Date.now();
      if (appBackoff && now < appBackoff.until) {
        return cache && cache.signedOut ? Object.assign({}, cache)
          : { ok: false, error: SIGNED_OUT, signedOut: true, stalled: false, fetchedAt: now };
      }
      const res = await readApp(force);
      if (res && res.signedOut) {
        // The sampler's own rule: skip 1, then 2, 4, ... ticks, up to about an hour of wall time.
        const room = Math.floor(APP_BACKOFF_CAP_MINUTES / (refreshMs / 60000)) - 1;
        const gap = Math.min(appBackoff ? appBackoff.gap * 2 : 1, room);
        setAppBackoff(gap >= 1 ? { gap, until: Date.now() + (gap + 0.5) * refreshMs } : null);
      } else setAppBackoff(null);
      return res;
    }

    async function readApp(force) {
      const now = Date.now();
      const fresh = cache && cache.ok && (now - cache.fetchedAt) < refreshMs;
      if (fresh && !force) return attach(cache);
      if (failure && !force && now - failure.at < Math.min(refreshMs, RETRY_AFTER_FAILURE_MS)) {
        return Object.assign({}, failure.answer);
      }
      if (inflight) return inflight;
      // A free account is not trusted for ever: look at the other accounts again now and then.
      const rediscover = !!hint && hint.tier === 'TIER0' && now - lastDiscovery >= REDISCOVER_FREE_MS;
      const used = hint ? { accountId: hint.accountId, index: hint.index, rediscover } : null;
      // `ran` tells a refusal by the gate (nothing was sent) from a failed request: only the
      // second is remembered, so allowing the site takes effect on the next read.
      let ran = false;
      inflight = new Promise((resolve) => resolve(gateApp(() => { ran = true; return doFetch(used); })))
        .then(res => {
          cache = res; failure = null;
          if (!used || used.rediscover || res.noLimits || !res.accountId
            || res.accountId !== used.accountId || res.accountIndex !== used.index) lastDiscovery = Date.now();
          if (res.ok && res.accountId && !res.noLimits) {
            setHint({ accountId: res.accountId, index: Number.isInteger(res.accountIndex) ? res.accountIndex : 0, tier: res.tier || null, at: lastDiscovery });
            if (res.session || res.weekly) {
              const a = accounts.use(res.accountId);
              recordSession(a, res);
              if (res.weekly) a.weekly.record(res.weekly, res.fetchedAt || Date.now());
              accounts.persist();
            }
          } else setHint(null);
          return attach(res);
        })
        .catch(err => {
          // A timeout is a request the browser sent and never heard back on: `stalled`,
          // which the views answer with "restart the browser" rather than "sign in".
          const stalled = !!err && (err.name === 'TimeoutError' || err.name === 'AbortError');
          const message = stalled ? `gemini.google.com did not answer in ${REQUEST_TIMEOUT_MS / 1000} s` : String((err && err.message) || err);
          // Keep showing the last good numbers when a refresh fails, flagged stale. A sign-out
          // is NOT that case: those numbers belong to an account this browser has left, and
          // so does the hint.
          let answer;
          if (cache && cache.ok && message !== SIGNED_OUT) {
            answer = attach(Object.assign({}, cache, { stale: true, error: message, stalled }));
          } else {
            cache = { ok: false, error: message, signedOut: message === SIGNED_OUT, stalled, fetchedAt: Date.now() };
            answer = cache;
            if (cache.signedOut) setHint(null);
          }
          if (ran) failure = { at: Date.now(), answer };
          return Object.assign({}, answer);
        })
        .finally(() => { inflight = null; });
      return inflight;
    }

    // ---- the Antigravity leg -------------------------------------------------

    let agCache = null, agInflight = null;
    let agFailure = null;   // { at, next } of the last failed read (not a `pending` one)

    // One request to the server, never rejecting: what came back (or why not) as a leg reading.
    async function askAntigravity() {
      if (!readAntigravity) return parseAskFailure(new Error('Not connected to server'));
      let timer;
      try {
        const answer = await Promise.race([
          Promise.resolve().then(() => readAntigravity({ read: true })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Request to server timed out')), ASK_TIMEOUT_MS); }),
        ]);
        return parseAntigravity(answer);
      } catch (err) {
        return parseAskFailure(err);
      } finally {
        clearTimeout(timer);
      }
    }

    // A reading the server has not got yet is asked for once more, shortly after.
    async function readAg() {
      let next = await askAntigravity();
      if (next.state === 'pending') {
        await new Promise((r) => setTimeout(r, pendingRetryMs));
        next = await askAntigravity();
      }
      return next;
    }

    // The leg as the popup gets it: the samples attached, the fixed shape filled in.
    function agView(leg) {
      // A held leg shows a window whose reset time has passed as reset, on every view.
      const held = !!leg.held;
      const pool = (g) => (held
        ? { session: resetIfPassed(g.session), weekly: resetIfPassed(g.weekly) }
        : { session: g.session, weekly: g.weekly });
      const shownModels = pool(leg.models);
      const models = {
        session: shownModels.session, weekly: shownModels.weekly,
        history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null,
      };
      if (models.session || models.weekly) {
        const a = agAccounts.use(leg.accountId);
        models.history = a.history.slice();
        if (models.session && a.windowEnd) {
          models.sessionWindow = { start: a.windowEnd - sessionMs(models), end: a.windowEnd };
        }
        const w = a.weekly.attach({});
        models.weeklyHistory = w.weeklyHistory || [];
        models.weeklyWindow = w.weeklyWindow || null;
      }
      return {
        state: leg.state, ok: !!leg.numbers, stale: !!leg.stale, stalled: leg.state === 'server_no_answer',
        error: leg.error || null, fetchedAt: leg.fetchedAt, plan: leg.plan, accountId: leg.accountId,
        label: leg.label, models, other: pool(leg.other),
        held, asOf: held ? leg.asOf : null,
      };
    }

    function resetIfPassed(w) {
      if (!w || !w.resetsAt) return w;
      const end = Date.parse(w.resetsAt);
      if (!isFinite(end) || end > nowMs()) return w;
      return Object.assign({}, w, { percent: 0, resetsAt: null, reset: true });
    }

    // The last good reading as a leg, wrapped around the live `next` (its state and error), or
    // null when there is none to show: nothing held, too old, from the future, or `next` is not
    // a state that holds (a sign-out never does).
    function heldLeg(next) {
      if (!HOLD_STATES.includes(next.state)) return null;
      if (agLast) {
        const age = nowMs() - agLast.fetchedAt;
        if (age <= HOLD_MAX_MS && age >= -60000) {
          return Object.assign({}, next, {
            numbers: true, held: true, stale: true, asOf: agLast.fetchedAt, fetchedAt: agLast.fetchedAt,
            plan: agLast.plan, accountId: agLast.accountId, label: next.label || (agCache && agCache.label) || null,
            models: agLast.models, other: agLast.other,
          });
        }
      }
      // A server-kept stale reading with a live failure state (e.g. a second browser that never
      // stored agLast) still holds those numbers until the server drops them.
      if (next.numbers) {
        const asOf = next.at && next.at <= nowMs() ? next.at : next.fetchedAt;
        return Object.assign({}, next, { held: true, stale: true, asOf });
      }
      return null;
    }

    // Only the Gemini-models pool has history, and a server-stale reading is not a new point.
    function recordAg(leg) {
      const m = leg.models;
      if (leg.stale || !((m.session && m.session.resetsAt) || (m.weekly && m.weekly.resetsAt))) return;
      const a = agAccounts.use(leg.accountId);
      recordSession(a, { session: m.session, fetchedAt: leg.fetchedAt }, true);
      if (m.weekly) a.weekly.record(m.weekly, leg.fetchedAt);
      agAccounts.persist();
    }

    // What a read that did not give numbers looks like: the held reading when there is one.
    function failedView(next) {
      const held = heldLeg(next);
      return agView(held || next);
    }

    async function getAg(force) {
      const now = Date.now();
      const fresh = agCache && agCache.numbers && agCache.state === 'ok' && !agCache.stale
        && (now - agCache.fetchedAt) < refreshMs;
      if (fresh && !force) return agView(agCache);
      if (agFailure && !force && now - agFailure.at < Math.min(refreshMs, RETRY_AFTER_FAILURE_MS)) {
        // Rebuilt, not replayed: a held window may have passed its reset since.
        return failedView(agFailure.next);
      }
      if (agInflight) return agInflight;
      agInflight = readAg()
        .then((next) => {
          next.fetchedAt = Date.now();
          if (next.state === 'ok') {
            agCache = next;
            if (next.stale) {
              // The server's own stale flag: shown held, from the time it read them. Not stored,
              // and retried after RETRY_AFTER_FAILURE_MS rather than cached fresh for refreshMs.
              next.held = true;
              next.asOf = next.at && next.at <= nowMs() ? next.at : next.fetchedAt;
              agFailure = { at: Date.now(), next };
            } else {
              agFailure = null;
              recordAg(next);
              setAgLast(lastOf(next));
            }
            return agView(next);
          }
          // Not an answer with numbers. A sign-out drops everything held: those numbers belong to
          // an account Antigravity has left.
          if (next.state === 'signed_out') { agCache = null; setAgLast(null); }
          else if (!agCache || !agCache.numbers) agCache = next;
          // `pending` is not remembered: the next read asks again, and the server answers at once.
          if (next.state !== 'pending') agFailure = { at: Date.now(), next };
          return failedView(next);
        })
        .finally(() => { agInflight = null; });
      return agInflight;
    }

    // ---- both legs, combined ---------------------------------------------------

    // The legs never reject; this keeps it true if one ever does, so the other still answers.
    const settle = (p, fallback) => p.then((v) => v, (err) => fallback(String((err && err.message) || err)));
    const appFallback = (message) => ({ ok: false, error: message, signedOut: false, stalled: false, fetchedAt: Date.now() });
    const agFallback = (message) => agView(Object.assign(parseAntigravity(null), { error: message, fetchedAt: Date.now() }));

    // The source the cache was read for. A reading of a leg that is no longer selected must not
    // come back when the user switches again, so switching drops the leg that is switched off.
    let cacheSource = null;
    function noteSource(source) {
      if (cacheSource === source) return;
      // The first call after a (re)start is no change: a persisted pacing must survive it.
      if (cacheSource !== null) setAppBackoff(null);
      cacheSource = source;
      if (source === 'antigravity') { cache = null; failure = null; }
      if (source === 'app') { agCache = null; agFailure = null; }
    }

    const hasNumbers = (a) => !!(a && a.ok && !a.noLimits && (a.session || a.weekly));

    function combine(source, a, g) {
      const appOn = !!a, agOn = !!g;
      const appNum = hasNumbers(a);
      const agNum = !!(g && g.ok);
      const out = appNum ? Object.assign({}, a) : {};
      const legs = [appOn ? a : null, agOn ? g : null].filter(Boolean);
      const signedOut = (!appOn || !!a.signedOut) && (!agOn || g.state === 'signed_out');
      const times = [appNum ? a.fetchedAt : 0, agNum ? g.fetchedAt : 0].filter((t) => t > 0);
      Object.assign(out, {
        ok: appNum || agNum,
        fetchedAt: times.length ? Math.max(...times) : Date.now(),
        source,
        signedOut,
        stale: (appNum && !!a.stale) || (agNum && !!g.stale),
        stalled: appOn && !!a.stalled,
        error: legs.map((l) => l.error).find((e) => typeof e === 'string' && e) || null,
        app: appOn ? {
          ok: a.ok === true, signedOut: !!a.signedOut, stalled: !!a.stalled, stale: !!a.stale,
          error: a.error || null, noLimits: !!a.noLimits,
        } : null,
        antigravity: agOn ? g : null,
      });
      // Only while the popup's read did not wait for the app leg (see readBoth).
      if (appOn && a.pending) out.app.pending = true;
      return out;
    }

    // The leg that has not answered yet when the other has and the soft deadline has passed.
    const appPending = () => {
      const fresh = cache && cache.ok && !cache.noLimits ? attach(cache) : null;
      return fresh || { ok: false, pending: true, error: null, signedOut: false, stalled: false, fetchedAt: Date.now() };
    };
    const agPending = () => {
      if (agCache && agCache.numbers && agCache.state === 'ok') return agView(agCache);
      return failedView(Object.assign(parseAntigravity(null), { state: 'pending', error: null, fetchedAt: Date.now() }));
    };

    // Both legs. A forced read (Options' Re-check, the sampler) waits for both. Any other read
    // (the popup's, every 2 s) waits for the first to answer and then gives the other
    // softDeadlineMs: one stalled leg (15 s for the app, 10 s for an older server) must not hold
    // back the other's numbers and the whole Usage tab with it.
    async function readBoth(force, background) {
      const pa = settle(getApp(force, background, true), appFallback);
      const pg = settle(getAg(force), agFallback);
      if (force) return Promise.all([pa, pg]);
      const got = {};
      pa.then((v) => { got.a = v; });
      pg.then((v) => { got.g = v; });
      await Promise.race([pa, pg]);
      if (!('a' in got && 'g' in got)) {
        let timer;
        await Promise.race([
          Promise.all([pa, pg]),
          new Promise((resolve) => { timer = setTimeout(resolve, softDeadlineMs); }),
        ]);
        clearTimeout(timer);
      }
      return [('a' in got) ? got.a : appPending(), ('g' in got) ? got.g : agPending()];
    }

    async function get(force, how) {
      await ready;
      const background = !!(how && how.background);
      let source;
      try { source = normalizeSource(await getSource()); } catch (e) {
        // The setting cannot be read, so nothing is sent anywhere: a request to
        // gemini.google.com against the user's choice is worse than an empty card.
        return { ok: false, source: 'app', error: 'could not read the Gemini source setting', signedOut: false, stalled: false, fetchedAt: Date.now() };
      }
      noteSource(source);
      if (source === 'app') return Object.assign({}, await getApp(force, background, false), { source });
      if (source === 'both') {
        const [a, g] = await readBoth(force, background);
        return combine(source, a, g);
      }
      return combine(source, null, await settle(getAg(force), agFallback));
    }

    function setRefreshMinutes(m) { refreshMs = clamp(Number(m) || 30, 1, 60) * 60000; }
    function clearCache() { cache = null; failure = null; agCache = null; agFailure = null; }
    // Full reset (used by "Reset to Defaults"): the samples and the hint too, every account's,
    // for both sources.
    function clearHistory() {
      clearCache(); accounts.clear(); agAccounts.clear(); hint = null; lastDiscovery = 0; appBackoff = null;
      agLast = null;
      if (local) {
        for (const key of [HINT_KEY, APP_BACKOFF_KEY, AG_LAST_KEY]) {
          try { const p = local.remove(key); if (p && p.catch) p.catch(() => {}); } catch (e) { /* best-effort */ }
        }
      }
    }

    return { get, setRefreshMinutes, clearCache, clearHistory };
  }

  // The user's choice, read from storage.sync when the background did not hand one in. No
  // storage at all (a test page) is the default; a storage that is there and fails is thrown, so
  // get() sends nothing rather than guess.
  async function defaultGetSource() {
    const api = globalThis.browser || globalThis.chrome;
    if (!api || !api.storage || !api.storage.sync) return 'both';
    const got = await api.storage.sync.get('geminiSource');
    return got && got.geminiSource;
  }

  globalThis.GeminiData = {
    ORIGIN, SIGNED_OUT, SOURCES,
    usageUrl, parsePage, parseUsage, planName, fetchPage, fetchUsage, createUsageStore,
    normalizeSource, parseAntigravity,
  };
})();
