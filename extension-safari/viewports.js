/*
 * viewports.js: the pieces of a multi-size screenshot that do not depend on the browser engine
 * (page_screenshot(viewports=[...]); .tmp/dev-docs/viewports.md).
 *
 * The agent asks for the same page at several viewport sizes. The extension opens a HARNESS tab
 * on the page's origin, replaces its document with a shell that holds one iframe per size, lets
 * the server plan the one image, and draws it. This file holds what both engines share: the
 * shell and the in-page probes (functions that are injected into the harness tab, so each one is
 * self-contained and is sent as source text or as a func), the composition of captured pieces
 * into the one image, the packing of capture passes for Chromium, the failure wording, and the
 * "Keep the viewport tab open" setting (Options > Advanced). The glue that opens tabs and takes
 * the captures is in each background.js ("---- viewports"), because the two engines capture
 * differently (gecko `tabs.captureTab({rect, scale})`, chromium `captureVisibleTab`).
 *
 * Setting. `keepViewportTab` is in storage.sync, a preference and not machine-specific, and
 * defaults to true. Only a real `false` turns it off; a missing or damaged value is the default.
 * `createReader` is for the background (read once, kept current by storage.onChanged); `init`,
 * `load` and `reset` are for options.js and touch the card.
 *
 * The touch faking of "@touch" frames is in viewports-touch.js, a content script of its own.
 * It registers `globalThis.BrowserplugViewports`.
 */
(() => {
    'use strict';

    const KEEP_KEY = 'keepViewportTab';
    const BOX = 'keepViewportTab';

    // A frame that wants touch gets this name on its iframe element. The content script of
    // viewports-touch.js reads it at document_start and hides it from the page. Frames without
    // touch get no name at all, so a page can never see the harness through window.name.
    const NAME_PREFIX = 'browserplug-vp:';
    const TOUCH_SUFFIX = ':touch';
    const TOUCH_FILE = 'viewports-touch.js';
    const FRAME_ATTR = 'data-browserplug-vp';
    const LABELS = 'ABCDEFGH';
    // The path of the document the harness tab is opened on. It must be on the page's origin
    // (so the frames share the user's first-party cookies) and should serve no script: a path
    // with a file extension is the one most dev servers leave out of their single-page
    // fallback, and a 404 or a plain-text file runs nothing.
    const SEED_PATH = '/robots.txt';

    // The same numbers as server/tools/viewport_tiling.py: the seam between the columns of a
    // split full-page tile, in output px.
    const SEAM = 2;
    const SEAM_COLOR = '#e11d48';
    const PASS_GAP = 2;

    const MIN_W = 200, MAX_W = 3840, MIN_H = 200, MAX_H = 2400, MAX_FRAMES = 8;

    const extensionApi = () => globalThis.browser ?? globalThis.chrome;

    // ---- the setting ---------------------------------------------------------------------------

    // Only a real false is off. Anything else (nothing stored, a damaged value) is the default.
    const normalizeKeep = (value) => value !== false;

    // The background's reader over `api`. get() answers a promise of true or false; a read that
    // fails answers the default and is tried again next time.
    function createReader(api) {
        let current = null;
        api.storage.onChanged.addListener((changes, area) => {
            if (area === 'sync' && changes && changes[KEEP_KEY]) {
                current = Promise.resolve(normalizeKeep(changes[KEEP_KEY].newValue));
            }
        });
        function get() {
            if (current) return current;
            const read = Promise.resolve()
                .then(() => api.storage.sync.get({ [KEEP_KEY]: true }))
                .then((stored) => normalizeKeep(stored && stored[KEEP_KEY]));
            current = read;
            return read.catch(() => {
                if (current === read) current = null;
                return true;
            });
        }
        return Object.freeze({ get });
    }

    let showStatus = () => {};

    async function save() {
        const box = document.getElementById(BOX);
        const on = !!(box && box.checked);
        try {
            await extensionApi().storage.sync.set({ [KEEP_KEY]: on });
            showStatus(on ? 'The viewport tab stays open after a multi-size screenshot'
                : 'The viewport tab closes after a multi-size screenshot', 'success');
        } catch (error) {
            console.error('Error saving the viewport tab setting:', error);
            if (box) box.checked = !on;
            showStatus(`Viewport tab setting not saved: ${(error && error.message) || error}`, 'error');
        }
    }

    async function load() {
        const box = document.getElementById(BOX);
        if (!box) return;
        let stored = {};
        try {
            stored = await extensionApi().storage.sync.get({ [KEEP_KEY]: true });
        } catch (error) {
            console.error('Error loading the viewport tab setting:', error);
        }
        box.checked = normalizeKeep(stored[KEEP_KEY]);
    }

    // Reset to defaults clears storage.sync, which is where this key lives, so the key is
    // already gone. Removing it again keeps the card correct if that ever changes.
    async function reset() {
        try {
            await extensionApi().storage.sync.remove(KEEP_KEY);
        } catch (error) {
            console.error('Error resetting the viewport tab setting:', error);
        }
    }

    function init(opts) {
        if (opts && typeof opts.showStatus === 'function') showStatus = opts.showStatus;
        const box = document.getElementById(BOX);
        if (box) box.addEventListener('change', save);
    }

    // ---- requests, URLs and names --------------------------------------------------------------

    function labelFor(index) {
        return index >= 0 && index < LABELS.length ? LABELS[index] : String(index + 1);
    }

    function frameName(index, touch) {
        return touch ? NAME_PREFIX + index + TOUCH_SUFFIX : '';
    }

    // The sizes a prepare request asks for, as frames. The server has checked them already; this
    // is the same check one hop later, so a hand-sent request cannot make a 1 px frame.
    function normalizeViewports(list) {
        if (!Array.isArray(list)) throw rangeError('viewports must be a list');
        if (list.length > MAX_FRAMES) throw rangeError(`at most ${MAX_FRAMES} viewports`);
        return list.map((v, index) => {
            const w = Math.round(Number(v && v.w)), h = Math.round(Number(v && v.h));
            if (!(w >= MIN_W && w <= MAX_W && h >= MIN_H && h <= MAX_H)) {
                throw rangeError(`viewport ${index} is ${v && v.w}x${v && v.h}; width ${MIN_W} to ${MAX_W}, ` +
                    `height ${MIN_H} to ${MAX_H}`);
            }
            const touch = !!(v && v.touch);
            return { index, label: labelFor(index), w, h, touch, name: frameName(index, touch) };
        });
    }

    function rangeError(message) {
        const err = new Error(message);
        err.code = 'INVALID_PARAMETER';
        return err;
    }

    // The harness has to be an http(s) page: the frames are loaded from the page's own origin,
    // and an extension cannot put a file:, about:, chrome: or moz-extension: page in a frame.
    function sourceRefusal(url) {
        if (/^https?:\/\//i.test(String(url || ''))) return null;
        const shown = String(url || 'a blank tab').split(/[?#]/)[0];
        return `Multi-size screenshots need an http(s) page; ${shown} is not one. The viewport frames are ` +
            'loaded from the page\'s own origin, which an extension can open only for http and https.';
    }

    function originOf(url) {
        try { return new URL(url).origin; } catch (e) { return null; }
    }

    // The documents the harness tab can start on, best first. The first is a script-free file
    // on the origin; the second is the page itself, whose own scripts the shell then has to
    // outlive (the installer stops their timers).
    function seedUrls(sourceUrl) {
        const origin = originOf(sourceUrl);
        if (!origin || origin === 'null') return [];
        return [origin + SEED_PATH, String(sourceUrl).split('#')[0]];
    }

    // A match pattern for the touch content script. Patterns carry no port: left out, any port
    // matches, which is how the manifests reach a local server on any port.
    function touchPattern(origin) {
        const u = new URL(origin);
        return `${u.protocol}//${u.hostname}/*`;
    }

    // Why a frame is not usable, in words for the agent. `state` is what the probe saw:
    // "unreachable" (its document cannot be read from the shell) or "loading" (never finished).
    function frameFailure(info) {
        const url = info && info.url ? ` (${info.url})` : '';
        const raw = info && info.error ? String(info.error) : '';
        if (info && info.state === 'loading') {
            const secs = info.waitedMs ? Math.round(info.waitedMs / 100) / 10 : null;
            return `the page did not finish loading${secs ? ` within ${secs} s` : ''}${url}`;
        }
        if (/BLOCKED_BY_CSP|CSP_FRAME_SRC|FRAME_SRC/i.test(raw)) {
            // The policy of the document that holds the frames (the harness seed, or the page
            // itself as the seed), not of the page being framed.
            return 'a Content-Security-Policy of the document that holds the frames (frame-src or ' +
                `default-src) forbids loading them [${raw}]`;
        }
        // `guard` is the header the background saw on the frame's response (X-Frame-Options or a
        // frame-ancestors rule), so the reply names it. A frame that failed with no request error
        // at all but whose response carried one is refused by it as well.
        const guard = info && info.guard ? String(info.guard) : '';
        if (/XFO|X-FRAME|FRAME_ANCESTOR|BLOCKED_BY_RESPONSE/i.test(raw) || (guard && !raw)) {
            const what = guard || 'an X-Frame-Options header or a Content-Security-Policy frame-ancestors rule';
            return `the server refuses to be shown in a frame (${what})${raw ? ` [${raw}]` : ''}`;
        }
        if (raw) return `the frame failed to load: ${raw}${url}`;
        if (info && info.url && info.origin && originOf(info.url) && originOf(info.url) !== info.origin) {
            return `the frame navigated to another origin (${info.url}), which the harness cannot read`;
        }
        return 'the frame\'s document cannot be read from the harness: the server refused to be shown in a ' +
            `frame (X-Frame-Options or Content-Security-Policy frame-ancestors), or the page moved to another origin${url}`;
    }

    // The header of a frame's response that forbids framing it, as the reply words it: the
    // X-Frame-Options value, else the frame-ancestors directive of a Content-Security-Policy; ''
    // when it has none. `headers` is webRequest's responseHeaders, [{name, value}].
    function framingGuard(headers) {
        let xfo = '', csp = '';
        for (const h of headers || []) {
            const name = String((h && h.name) || '').toLowerCase();
            const value = String((h && h.value) || '').trim();
            if (!value) continue;
            if (name === 'x-frame-options') xfo = 'X-Frame-Options: ' + value;
            else if (name === 'content-security-policy') {
                const m = /(?:^|;)\s*(frame-ancestors[^;]*)/i.exec(value);
                if (m) csp = 'Content-Security-Policy: ' + m[1].trim();
            }
        }
        return xfo || csp;
    }

    // One requested frame as the prepare reply reports it, from what the probe saw. `seen` is the
    // probe's row (or undefined when the iframe is missing), `extra` what the background knows
    // that the page cannot say: {url (from webNavigation), error (the request error of the
    // frame), guard (the framing header its response carried), origin, waitedMs}. A frame that stopped at readyState "interactive" is usable:
    // it is painted, and a page whose load event never comes should not cost the whole shot.
    function frameReport(want, seen, extra) {
        const ex = extra || {};
        const out = { index: want.index, label: want.label, w: want.w, h: want.h, touch: want.touch };
        if (seen && typeof seen.frameId === 'number') out.frameId = seen.frameId;
        const url = (seen && seen.url) || ex.url || '';
        out.url = url;
        const state = seen ? seen.state : 'unreachable';
        const late = state === 'loading' && seen.readyState === 'interactive' && url && url !== 'about:blank';
        if (state === 'ready' || late) {
            out.ok = true;
            out.viewport = seen.viewport;
            out.contentHeight = seen.contentHeight || want.h;
            if (late) out.warning = 'the page had not fired its load event after ' +
                `${Math.round((ex.waitedMs || 0) / 100) / 10} s; shot as it stood`;
        } else {
            out.ok = false;
            out.error = frameFailure({ state, url, error: ex.error, guard: ex.guard, origin: ex.origin, waitedMs: ex.waitedMs });
            out.viewport = { w: want.w, h: want.h, dpr: (ex.dpr) || 1 };
            out.contentHeight = 0;
        }
        return out;
    }

    // Wait for `promise`, but not longer than `ms` on the background's own clock. The pages in a
    // hidden tab have throttled timers, so the page's own setTimeout bounds nothing.
    function within(promise, ms, label) {
        let timer;
        const stalled = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`${label} did not answer within ${Math.round(ms / 100) / 10} s`);
                err.code = 'VIEWPORT_STALLED';
                reject(err);
            }, ms);
        });
        return Promise.race([promise, stalled]).finally(() => clearTimeout(timer));
    }

    // ---- what the background asks the harness page to do ---------------------------------------
    //
    // Each function below runs INSIDE the harness tab, so it may use nothing from this file:
    // gecko sends its source text through tabs.executeScript, chromium hands the function to
    // scripting.executeScript. They run in the extension's isolated world on gecko (the page's
    // own objects come through window.wrappedJSObject) and in the page's main world on chromium
    // for the installer, in the isolated world for the rest. `window.wrappedJSObject || window`
    // is therefore the page's window in both.

    // Replace the harness tab's document with the shell and start the frames loading.
    // cfg: {origin, frames: [{index, label, w, h, touch, name}], sourceUrl, gen, token}. The token
    // is a random string the background keeps; the shell carries it so the tab can be told from
    // any other page at the same address.
    function pageInstallShell(cfg) {
        var W = window.wrappedJSObject || window;
        var D = W.document;
        if (window.location.origin !== cfg.origin) {
            return { ok: false, reason: 'the tab is at ' + window.location.origin + ', not ' + cfg.origin };
        }
        // A seed page that runs scripts keeps running them inside the shell: document.open()
        // does not stop timers. Stop the page's timers and animation callbacks before it goes.
        // A plain-text or 404 document has no script, so it is left alone.
        var swept = false;
        try {
            if (D.scripts && D.scripts.length) {
                var top = window.setTimeout(function () {}, 0);
                for (var i = top; i > 0 && i > top - 200000; i--) { window.clearTimeout(i); window.clearInterval(i); }
                if (window.requestAnimationFrame && window.cancelAnimationFrame) {
                    var raf = window.requestAnimationFrame(function () {});
                    for (var j = raf; j > 0 && j > raf - 20000; j--) window.cancelAnimationFrame(j);
                }
                swept = true;
            }
        } catch (e) { /* best effort */ }
        var esc = function (s) {
            return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        };
        var cells = '';
        for (var k = 0; k < cfg.frames.length; k++) {
            var f = cfg.frames[k];
            cells += '<div class="bp-cell"><div class="bp-label">' +
                esc(f.label + ' ' + f.w + 'x' + f.h + (f.touch ? ' touch' : '')) + '</div>' +
                '<iframe data-browserplug-vp="' + f.index + '"' +
                (f.name ? ' name="' + esc(f.name) + '"' : '') +
                ' style="width:' + f.w + 'px;height:' + f.h + 'px" src="' + esc(cfg.sourceUrl) + '"></iframe></div>';
        }
        // The label has a whole-pixel height, so every frame sits on a whole CSS pixel and a
        // captured region matches its frame without a sliver of the shell.
        var html = '<!doctype html><html><head><meta charset="utf-8"><title>BrowserPlug viewports</title>' +
            '<style>html,body{margin:0;background:#e8e8ee;font:12px/1.3 system-ui,sans-serif;color:#333}' +
            '#bp-stage{display:flex;flex-wrap:wrap;gap:16px;padding:16px;align-items:flex-start}' +
            '.bp-cell{flex:none}.bp-label{height:16px;line-height:16px;margin:0 0 4px;font-weight:600;overflow:hidden;white-space:nowrap}' +
            '.bp-cell iframe{display:block;border:0;background:#fff}</style></head>' +
            '<body><div id="bp-stage" data-bp-gen="' + esc(cfg.gen == null ? '' : cfg.gen) + '" data-bp-token="' +
            esc(cfg.token == null ? '' : cfg.token) + '">' + cells + '</div></body></html>';
        try {
            D.open();
            D.write(html);
            D.close();
        } catch (e) {
            return { ok: false, reason: 'document.open failed: ' + ((e && e.message) || e) };
        }
        return { ok: true, count: cfg.frames.length, swept: swept, compat: document.compatMode };
    }

    // What each frame looks like now. state: "ready" (its document is complete), "loading"
    // (initial or incomplete), "unreachable" (its document cannot be read from here: the server
    // refused framing, or the frame left the origin). `shell` is false when the harness
    // document is gone (the tab was navigated); `token` is the one the shell was built with.
    function pageProbeFrames() {
        // The runtime that can name a frame: chrome.runtime first, and only one that has getFrameId.
        // Chrome Canary defines a global `browser` whose runtime lacks it, so taking the first
        // runtime that exists found no ids at all. Chromium's background fills in what is missing
        // (pageFrameIndex), so a browser with neither still works.
        var rt = null, cands = [typeof chrome !== 'undefined' ? chrome.runtime : null,
                                typeof browser !== 'undefined' ? browser.runtime : null];
        for (var c = 0; c < cands.length; c++) {
            if (cands[c] && typeof cands[c].getFrameId === 'function') { rt = cands[c]; break; }
        }
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        var frames = [];
        for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var rec = { index: Number(el.getAttribute('data-browserplug-vp')), state: 'unreachable' };
            try {
                if (rt && typeof rt.getFrameId === 'function') {
                    var id = rt.getFrameId(el);
                    if (typeof id === 'number' && id >= 0) rec.frameId = id;
                }
            } catch (e) { /* the id stays unknown */ }
            var w = null, d = null;
            try { w = el.contentWindow; d = el.contentDocument; } catch (e) { /* cross-origin */ }
            if (w && d) {
                try {
                    var href = w.location.href;
                    rec.url = href;
                    rec.readyState = d.readyState;
                    rec.state = (d.readyState === 'complete' && href !== 'about:blank') ? 'ready' : 'loading';
                    rec.viewport = { w: w.innerWidth, h: w.innerHeight, dpr: w.devicePixelRatio || 1 };
                    var de = d.documentElement, b = d.body;
                    rec.contentHeight = Math.max(de ? de.scrollHeight : 0, b ? b.scrollHeight : 0);
                } catch (e) { rec.state = 'unreachable'; }
            }
            frames.push(rec);
        }
        var body = document.body;
        var laid = !!(body && body.getBoundingClientRect().height > 0);
        var stage = document.getElementById('bp-stage');
        return { shell: !!stage, token: stage ? stage.getAttribute('data-bp-token') : null, laid: laid, frames: frames };
    }

    // Wait (bounded) until the fonts are ready and the images of each frame have decoded, after
    // switching pending lazy images to eager (a hidden tab never loads a native lazy image).
    // cfg: {capMs, mode}. mode "all" covers the whole document (a full-page shot), "view" only
    // what the frame is showing now.
    function pageSettleFrames(cfg) {
        var t0 = Date.now();
        var deadline = t0 + Math.max(0, cfg.capMs);
        var remain = function () { return Math.max(0, deadline - Date.now()); };
        // A timer can fire a millisecond early, so "did it run out" is a flag the timer sets, not a
        // comparison of clocks.
        var capped = false;
        var timeout = function (ms) { return new Promise(function (r) { setTimeout(function () { capped = true; r(); }, ms); }); };
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        var jobs = [];
        for (var i = 0; i < els.length; i++) {
            var w = null, d = null;
            try { w = els[i].contentWindow; d = els[i].contentDocument; } catch (e) { continue; }
            if (!w || !d) continue;
            try {
                var vh = w.innerHeight, all = cfg.mode === 'all';
                var lazy = d.querySelectorAll('img[loading="lazy" i]');
                for (var a = 0; a < lazy.length; a++) {
                    if (lazy[a].complete && lazy[a].naturalWidth > 0) continue;
                    var lr = lazy[a].getBoundingClientRect();
                    if (all || (lr.bottom > 0 && lr.top < vh)) lazy[a].loading = 'eager';
                }
                if (d.fonts && d.fonts.ready) jobs.push(Promise.race([d.fonts.ready, timeout(remain())]));
                var imgs = d.images ? Array.prototype.slice.call(d.images) : [];
                for (var b = 0; b < imgs.length; b++) {
                    var im = imgs[b], r = im.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) continue;
                    if (!all && !(r.bottom > 0 && r.top < vh && r.right > 0 && r.left < w.innerWidth)) continue;
                    if (im.complete && im.naturalWidth > 0) {
                        if (im.decode) jobs.push(im.decode().catch(function () {}));
                    } else if (!im.complete) {
                        jobs.push(new Promise(function (res) {
                            im.addEventListener('load', function () { res(); }, { once: true });
                            im.addEventListener('error', function () { res(); }, { once: true });
                        }));
                    }
                }
            } catch (e) { /* a frame that cannot be read is skipped */ }
        }
        return Promise.race([Promise.all(jobs), timeout(remain())]).then(function () {
            return { settled: !capped, waitedMs: Date.now() - t0 };
        });
    }

    // Scroll frames and say where they ended up and where they sit in the shell document.
    // items: [{index, y}]. The browser clamps a scroll past the end, so the answer carries the
    // position it really reached.
    function pageScrollFrames(items) {
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        var byIndex = {};
        for (var i = 0; i < els.length; i++) byIndex[els[i].getAttribute('data-browserplug-vp')] = els[i];
        var out = [];
        for (var k = 0; k < items.length; k++) {
            var el = byIndex[items[k].index];
            if (!el) { out.push({ index: items[k].index, missing: true }); continue; }
            var w = null;
            try { w = el.contentWindow; } catch (e) { /* cross-origin */ }
            var y = null;
            if (w) {
                try {
                    try { w.scrollTo({ top: items[k].y, left: 0, behavior: 'instant' }); } catch (e1) { w.scrollTo(0, items[k].y); }
                    y = w.scrollY;
                } catch (e2) { y = null; }
            }
            var r = el.getBoundingClientRect();
            out.push({ index: items[k].index, scrollY: y,
                       rect: { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height } });
        }
        return out;
    }

    // Put frames where a capture pass wants them (chromium: captureVisibleTab sees only the
    // viewport), and hide everything else. cfg: {gen, items: [{index, css}]}, css being the frame's
    // inline style for the pass. `gen` names the shell the caller built; a shell built since (a
    // rebuild while a late call was still on its way) is left alone and the answer says so.
    // pageUnstage puts the shell back.
    function pageStage(cfg) {
        var stage = document.getElementById('bp-stage');
        if (cfg.gen != null && (!stage || stage.getAttribute('data-bp-gen') !== String(cfg.gen))) return { stale: true };
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        var wanted = {};
        for (var i = 0; i < cfg.items.length; i++) wanted[cfg.items[i].index] = cfg.items[i].css;
        document.documentElement.style.overflow = 'hidden';
        window.scrollTo(0, 0);
        if (stage) stage.style.visibility = 'hidden';
        for (var k = 0; k < els.length; k++) {
            var idx = els[k].getAttribute('data-browserplug-vp');
            if (Object.prototype.hasOwnProperty.call(wanted, idx)) els[k].style.cssText = wanted[idx];
            else els[k].style.visibility = 'hidden';
        }
        return { cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight,
                 dpr: window.devicePixelRatio || 1 };
    }

    // cfg: {gen, sizes: {index: {w, h}}}.
    function pageUnstage(cfg) {
        var stage = document.getElementById('bp-stage');
        if (cfg.gen != null && (!stage || stage.getAttribute('data-bp-gen') !== String(cfg.gen))) return false;
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        document.documentElement.style.overflow = '';
        if (stage) stage.style.visibility = '';
        for (var k = 0; k < els.length; k++) {
            var sz = cfg.sizes && cfg.sizes[els[k].getAttribute('data-browserplug-vp')];
            els[k].style.cssText = sz ? 'width:' + sz.w + 'px;height:' + sz.h + 'px' : '';
        }
        return true;
    }

    // Did the touch faking reach each frame? Reads the frame's own navigator the way the page
    // does: through the Xray waiver on gecko, directly in the main world on chromium.
    function pageCheckTouch(indices) {
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        var out = [];
        for (var i = 0; i < els.length; i++) {
            var idx = Number(els[i].getAttribute('data-browserplug-vp'));
            if (indices.indexOf(idx) < 0) continue;
            var ok = false;
            try {
                var w = els[i].contentWindow;
                var P = w.wrappedJSObject || w;
                ok = P.navigator.maxTouchPoints > 0 && ('ontouchstart' in P);
            } catch (e) { ok = false; }
            out.push({ index: idx, ok: ok });
        }
        return out;
    }

    // Load the given frames again (the touch script was not in place the first time).
    function pageReloadFrames(indices) {
        var els = document.querySelectorAll('iframe[data-browserplug-vp]');
        for (var i = 0; i < els.length; i++) {
            if (indices.indexOf(Number(els[i].getAttribute('data-browserplug-vp'))) < 0) continue;
            els[i].setAttribute('src', els[i].getAttribute('src'));
        }
        return true;
    }

    // The layout viewport of the page this runs in: what a media query sees, plus the device
    // pixel ratio. Used for a window resize report and for an ordinary screenshot.
    function pageMeasureViewport() {
        return { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 };
    }

    // Does this page get animation frames? A hidden tab on Gecko does not, and a page that waits
    // for one (a scroll-triggered animation, a lazy loader) shows its starting state. The page's
    // own timer is throttled in such a tab, so the caller races this against its own clock.
    function pageMeasureRaf() {
        return new Promise(function (resolve) {
            if (typeof window.requestAnimationFrame !== 'function') { resolve({ raf: false }); return; }
            window.requestAnimationFrame(function () { resolve({ raf: true }); });
        });
    }

    // Run in EVERY frame of the harness tab (scripting.executeScript with allFrames, which says
    // which frame each answer came from): the frame answers with its own index, read from the
    // iframe element that holds it. Chromium uses it for frame ids, since a script cannot ask the
    // runtime for them on every Chrome. A frame that is not one of ours, or that cannot reach its
    // holder (another origin), answers null.
    function pageFrameIndex() {
        try {
            var el = window.frameElement;
            var v = el ? el.getAttribute('data-browserplug-vp') : null;
            return v === null || v === undefined ? null : Number(v);
        } catch (e) { return null; }
    }

    // Hide (or show again) the scrollbar of the named frames' documents. A full-page shot is cut
    // into slices, and a classic scrollbar would be drawn at the edge of every one. cfg: {on,
    // indices}. Returns the indices it changed. Frames that cannot be read are skipped.
    function pageScrollbars(cfg) {
        var done = [];
        for (var k = 0; k < cfg.indices.length; k++) {
            try {
                var el = document.querySelector('iframe[data-browserplug-vp="' + cfg.indices[k] + '"]');
                var d = el ? el.contentDocument : null;
                if (!d || !d.documentElement) continue;
                var old = d.getElementById('bp-noscroll');
                if (cfg.on) {
                    if (!old) {
                        var st = d.createElement('style');
                        st.id = 'bp-noscroll';
                        st.textContent = 'html{scrollbar-width:none!important}' +
                            'html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
                        (d.head || d.documentElement).appendChild(st);
                    }
                    done.push(cfg.indices[k]);
                } else if (old) {
                    old.parentNode.removeChild(old);
                    done.push(cfg.indices[k]);
                }
            } catch (e) { /* a frame we cannot read keeps its scrollbar */ }
        }
        return done;
    }

    // The code string gecko hands to tabs.executeScript for one of the functions above.
    function pageCode(fn, arg) {
        return '(' + fn.toString() + ')(' + JSON.stringify(arg === undefined ? null : arg) + ')';
    }

    // ---- composing the one image ---------------------------------------------------------------

    // Cut a segment's output rectangle into blocks no bigger than the capture can hold.
    function splitRegion(w, h, maxW, maxH) {
        const cols = Math.max(1, Math.ceil(w / maxW)), rows = Math.max(1, Math.ceil(h / maxH));
        const out = [];
        for (let r = 0; r < rows; r++) {
            const y0 = Math.floor(r * h / rows), y1 = Math.floor((r + 1) * h / rows);
            for (let c = 0; c < cols; c++) {
                const x0 = Math.floor(c * w / cols), x1 = Math.floor((c + 1) * w / cols);
                out.push({ ox: x0, oy: y0, ow: x1 - x0, oh: y1 - y0 });
            }
        }
        return out;
    }

    // Pack blocks ({key, w, h}) into capture passes of `width` x `height` device px, first fit on
    // shelves. A pass holds at most one block per key (one frame cannot be in two places in the
    // same shot). Deterministic. Every block must fit a pass alone (splitRegion makes sure).
    function planPasses(blocks, width, height) {
        for (const b of blocks) {
            if (b.w > width || b.h > height) {
                throw new Error(`block ${b.w}x${b.h} does not fit a ${width}x${height} pass`);
            }
        }
        // Tallest first, so a shelf takes its height from the block that needs the most.
        let remaining = blocks.slice().sort((a, b) => b.h - a.h);
        const passes = [];
        while (remaining.length) {
            const keys = new Set();
            const shelves = [];                       // {y, h, x}
            const items = [];
            const left = [];
            for (const b of remaining) {
                if (keys.has(b.key)) { left.push(b); continue; }
                const bw = b.w + PASS_GAP, bh = b.h + PASS_GAP;
                let shelf = shelves.find((s) => s.h >= bh && s.x + bw <= width + PASS_GAP);
                if (!shelf) {
                    const y = shelves.length ? shelves[shelves.length - 1].y + shelves[shelves.length - 1].h : 0;
                    if (y + bh <= height + PASS_GAP) {
                        shelf = { y, h: bh, x: 0 };
                        shelves.push(shelf);
                    }
                }
                if (!shelf) { left.push(b); continue; }
                items.push({ block: b, x: shelf.x, y: shelf.y });
                shelf.x += bw;
                keys.add(b.key);
            }
            passes.push(items);
            remaining = left;
        }
        return passes;
    }

    // The inline style that puts one block of a frame at (px, py) device px of the next capture.
    // `block` {fx, fy, fw, fh}: the part of the frame to show, in the frame's own CSS px;
    // `k`: the CSS scale to draw it at (output scale / device pixel ratio, so that one device
    // pixel of the capture is one output pixel). The iframe keeps its layout width, so media
    // queries still evaluate at the requested size; only its painting is scaled and clipped.
    function stageStyle(frame, block, px, py, dpr, k) {
        const left = px / dpr - block.fx * k;
        const top = py / dpr - block.fy * k;
        const inset = (v) => Math.max(0, Math.round(v * 1000) / 1000);
        return `position:fixed;left:${left}px;top:${top}px;width:${frame.w}px;height:${frame.h}px;margin:0;` +
            'border:0;transform-origin:0 0;transform:scale(' + k + ');' +
            `clip-path:inset(${inset(block.fy)}px ${inset(frame.w - block.fx - block.fw)}px ` +
            `${inset(frame.h - block.fy - block.fh)}px ${inset(block.fx)}px);` +
            'visibility:visible;z-index:2147483000;background:#fff';
    }

    function fitText(ctx, text, maxWidth) {
        if (ctx.measureText(text).width <= maxWidth) return text;
        let t = text;
        while (t.length > 1 && ctx.measureText(t + '\u2026').width > maxWidth) t = t.slice(0, -1);
        return t + '\u2026';
    }

    // Draw the layout. `pieces` maps "tile:segment" (tile = the layout tile's index, segment =
    // its position in the tile's list) to {parts: [{image, sx, sy, sw, sh, dx, dy, dw, dh}]} (dx,
    // dy relative to the segment's own corner) or {error}. A segment with no pieces, or an error,
    // is drawn as a grey block with the reason, so a frame that could not be captured is visible
    // in the picture and not a silent hole. `api`: {create(w, h) -> {canvas, ctx}, toDataUrl(
    // canvas, mime, quality) -> Promise<string>}, which each engine supplies (a canvas element on
    // gecko, an OffscreenCanvas on chromium).
    async function composeImage(layout, pieces, api, opts) {
        const options = opts || {};
        const w = Math.max(1, Math.round(layout.width)), h = Math.max(1, Math.round(layout.height));
        const { canvas, ctx } = api.create(w, h);
        ctx.fillStyle = '#f4f4f6';
        ctx.fillRect(0, 0, w, h);
        ctx.font = '11px sans-serif';
        ctx.textBaseline = 'middle';
        for (const tile of layout.tiles) {
            const c = tile.caption;
            ctx.fillStyle = '#dfe1e8';
            ctx.fillRect(c.x, c.y, c.w, c.h);
            // The text is the server's, already shortened to fit; it is drawn as given and
            // clipped to the strip so it can never run into its neighbour.
            ctx.save();
            ctx.beginPath();
            ctx.rect(c.x, c.y, c.w, c.h);
            ctx.clip();
            ctx.fillStyle = '#1a1d23';
            ctx.fillText(c.text, c.x + 4, c.y + c.h / 2);
            ctx.restore();
            let tallest = 0;
            tile.segments.forEach((seg) => { tallest = Math.max(tallest, seg.dstH); });
            tile.segments.forEach((seg, i) => {
                const piece = pieces[`${tile.index}:${i}`];
                const holes = (piece && piece.holes) || [];
                if (!piece || piece.error || ((!piece.parts || !piece.parts.length) && !holes.length)) {
                    ctx.fillStyle = '#e9d5d5';
                    ctx.fillRect(seg.dstX, seg.dstY, seg.dstW, seg.dstH);
                    ctx.fillStyle = '#5b2121';
                    const why = (piece && piece.error) || 'not captured';
                    ctx.fillText(fitText(ctx, why, Math.max(8, seg.dstW - 8)), seg.dstX + 4, seg.dstY + 10);
                    return;
                }
                for (const p of piece.parts || []) {
                    ctx.drawImage(p.image, p.sx, p.sy, p.sw, p.sh,
                        seg.dstX + p.dx, seg.dstY + p.dy, p.dw, p.dh);
                }
                // A slice that could not be taken: a grey block with the reason, in its own place.
                for (const hole of holes) {
                    ctx.fillStyle = '#e9d5d5';
                    ctx.fillRect(seg.dstX + hole.dx, seg.dstY + hole.dy, hole.dw, hole.dh);
                    ctx.fillStyle = '#5b2121';
                    ctx.fillText(fitText(ctx, hole.error || 'not captured', Math.max(8, hole.dw - 8)),
                        seg.dstX + hole.dx + 4, seg.dstY + hole.dy + 10);
                }
                if (i > 0) {
                    ctx.fillStyle = SEAM_COLOR;
                    ctx.fillRect(seg.dstX - SEAM, seg.dstY, SEAM, tallest);
                }
            });
        }
        const mime = options.format === 'jpeg' ? 'image/jpeg' : 'image/png';
        return api.toDataUrl(canvas, mime, options.format === 'jpeg' ? (options.quality || 90) / 100 : undefined);
    }

    // The checks the capture handler makes before it moves anything: the layout names real
    // frames, and its numbers are sane. Throws a coded error; returns the layout.
    function checkLayout(layout) {
        const bad = (why) => {
            const err = new Error('the layout is not usable: ' + why);
            err.code = 'INVALID_PARAMETER';
            return err;
        };
        if (!layout || !Array.isArray(layout.tiles) || !layout.tiles.length) throw bad('no tiles');
        if (!(layout.scale > 0 && layout.scale <= 1)) throw bad('the scale must be above 0 and at most 1');
        if (!(layout.width >= 1 && layout.height >= 1 && layout.width <= 8192 && layout.height <= 8192)) {
            throw bad('the image size is outside 1 to 8192 px');
        }
        for (const t of layout.tiles) {
            if (!t.caption || !Array.isArray(t.segments) || !t.segments.length) throw bad('a tile has no segments');
            for (const s of t.segments) {
                for (const key of ['srcY', 'srcH', 'dstX', 'dstY', 'dstW', 'dstH']) {
                    if (!Number.isFinite(s[key]) || s[key] < 0) throw bad(`segment field ${key} is ${s[key]}`);
                }
                if (s.srcH < 1 || s.dstW < 1 || s.dstH < 1) throw bad('a segment is empty');
            }
        }
        return layout;
    }

    // A segment of the layout can be much taller than its frame: a full-page tile is cut into
    // columns of equal source height, each often several screens long. A frame shows one screen,
    // so a segment is taken as slices of at most `frameH` source rows, each scrolled to in turn.
    // Slice k covers source rows srcY + k*frameH on, and is drawn `dy` rows down the segment's
    // destination rectangle: the cumulative rounding of one uniform ratio, so the slices tile
    // the rectangle exactly and none is stretched more than a pixel.
    function sliceSegment(seg, frameH) {
        const n = Math.max(1, Math.ceil(seg.srcH / frameH));
        const ratio = seg.dstH / seg.srcH;
        const out = [];
        for (let k = 0; k < n; k++) {
            const top = k * frameH, bottom = Math.min(seg.srcH, top + frameH);
            const dyTop = k === 0 ? 0 : Math.round(top * ratio);
            const dyBottom = k === n - 1 ? seg.dstH : Math.round(bottom * ratio);
            // A slice under one output pixel tall (the short end of a page at a small scale) is left out:
            // forcing it to a pixel would draw past the end of the segment's rectangle.
            if (dyBottom - dyTop >= 1) out.push({ srcY: seg.srcY + top, srcH: bottom - top, dy: dyTop, dh: dyBottom - dyTop });
        }
        return out;
    }

    // Everything a layout asks the harness to take, as slices, and the segments that cannot be
    // taken at all (a frame that failed to load, or no such viewport). `frameOf(index)` is the
    // frame's report.
    function captureJobs(layout, frameOf) {
        const jobs = [], errors = {};
        for (const tile of layout.tiles) {
            const frame = frameOf(tile.index);
            tile.segments.forEach((seg, j) => {
                const key = `${tile.index}:${j}`;
                if (!frame || !frame.ok) { errors[key] = { error: frame ? frame.error : 'no such viewport' }; return; }
                sliceSegment(seg, frame.h).forEach((slice, k) => jobs.push({ key, tile: tile.index, j, k, seg, frame, slice }));
            });
        }
        return { jobs, errors };
    }

    // Jobs in rounds of one per frame: a frame has one scroll position at a time, so one round is
    // one scroll call for every frame that has a slice left.
    function groupRounds(jobs) {
        const queues = new Map();
        for (const job of jobs) {
            const q = queues.get(job.frame.index) || [];
            q.push(job);
            queues.set(job.frame.index, q);
        }
        const rounds = [];
        const n = Math.max(0, ...[...queues.values()].map((q) => q.length));
        for (let r = 0; r < n; r++) rounds.push([...queues.values()].map((q) => q[r]).filter(Boolean));
        return rounds;
    }

    // What mirroring a page_act on a harness tab does: the steps run in each usable frame, in
    // list order, and a frame that failed to load is reported and skipped.
    function mirrorPlan(frames) {
        const run = [], skipped = [];
        for (const f of frames || []) {
            const row = { index: f.index, label: f.label, w: f.w, h: f.h, touch: !!f.touch,
                          touchApplied: !!(f.touch && f.touchApplied), frameId: f.frameId };
            if (f.ok && typeof f.frameId === 'number') run.push(row);
            else skipped.push(Object.assign(row, { error: f.error || 'the frame is not available' }));
        }
        return { run, skipped };
    }

    // The frames whose scrollbar is hidden while a full-page shot is taken: those with a segment
    // taller than the frame, which is cut into slices. A segment of one frame height (a viewport
    // shot, or a page no taller than its frame) has no slices to repeat it in.
    function scrollbarFrames(jobs) {
        const out = [];
        for (const job of jobs || []) {
            if (job.seg.srcH > job.frame.h && out.indexOf(job.frame.index) < 0) out.push(job.frame.index);
        }
        return out.sort(function (a, b) { return a - b; });
    }

    // One line for page_read / page_snapshot / page_eval on a harness tab, so the agent learns
    // the frame ids it can pass. Empty unless the tab is a harness.
    function frameHint(frames) {
        const usable = (frames || []).filter((f) => f.ok && typeof f.frameId === 'number');
        if (!usable.length) return '';
        return 'viewport frames: ' + usable.map((f) => `${f.label} ${f.w}x${f.h} frame_id ${f.frameId}`).join(', ');
    }

    globalThis.BrowserplugViewports = Object.freeze({
        KEEP_KEY, NAME_PREFIX, TOUCH_SUFFIX, TOUCH_FILE, FRAME_ATTR, SEED_PATH, SEAM, PASS_GAP,
        normalizeKeep, createReader, init, load, reset,
        labelFor, frameName, normalizeViewports, sourceRefusal, originOf, seedUrls, touchPattern,
        frameFailure, frameReport, framingGuard, within,
        page: Object.freeze({
            installShell: pageInstallShell, probeFrames: pageProbeFrames, settleFrames: pageSettleFrames,
            scrollFrames: pageScrollFrames, stage: pageStage, unstage: pageUnstage,
            checkTouch: pageCheckTouch, reloadFrames: pageReloadFrames, measureViewport: pageMeasureViewport,
            measureRaf: pageMeasureRaf, frameIndex: pageFrameIndex, scrollbars: pageScrollbars,
        }),
        pageCode, splitRegion, planPasses, stageStyle, composeImage, checkLayout, mirrorPlan, frameHint,
        sliceSegment, captureJobs, groupRounds, scrollbarFrames,
    });
})();
