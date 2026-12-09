/*
 * viewports-touch.js: makes a frame of a multi-size screenshot look like a touch device to the
 * page's scripts, for "375x812@touch" (.tmp/dev-docs/viewports.md, "Touch frames").
 *
 * A content script registered for the harness origin (all frames, document_start), only while a
 * harness with a touch frame exists. It does nothing unless window.name carries the marker the
 * harness put on the iframe, `browserplug-vp:<index>:touch`, so the same registration is inert
 * in every other frame of that origin. Gecko runs it in the extension's content-script world
 * and writes into the page through window.wrappedJSObject, exportFunction and the page's own
 * constructors; Chromium registers it with world MAIN and writes directly. One file serves both.
 *
 * What it changes, before any page script runs: navigator.maxTouchPoints is 5; `ontouchstart`,
 * `ontouchmove`, `ontouchend` and `ontouchcancel` exist on window, Document and HTMLElement;
 * window.Touch and window.TouchEvent exist (Firefox desktop has neither, and the fakes build the
 * plain-Event shape automation.js uses, flagged with __browserplugFake so the toolkit does not
 * mistake them for native ones); matchMedia answers (pointer: coarse), (any-pointer: coarse),
 * (hover: none) and (any-hover: none) as matching and their fine/hover forms as not matching.
 * CSS media queries themselves are NOT changed: no extension can do that without the debugger.
 *
 * The marker has to survive a navigation inside the frame (a tap on a link), so it stays in the
 * browsing context's name. The page is told its name is what it set (empty to begin with): the
 * script replaces the `name` accessor on the window. A page that assigns window.name keeps its
 * value, stored after the marker (marker, newline, value), and reads it back unchanged.
 */
(function () {
    'use strict';

    var native;
    try { native = window.name; } catch (e) { return; }
    var m = typeof native === 'string' ? /^(browserplug-vp:\d+:touch)(?:\n([\s\S]*))?$/.exec(native) : null;
    if (!m) return;
    var MARK = m[1];
    var pageName = m[2] || '';

    var W = window.wrappedJSObject || window;
    var gecko = W !== window && typeof exportFunction === 'function';
    var ex = function (fn) { return gecko ? exportFunction(fn, W) : fn; };
    // One fake failing must not stop the others.
    var guard = function (step) { try { step(); } catch (e) { /* leave this one unfaked */ } };
    var accessor = function (target, prop, get, set) {
        var d = { configurable: true, enumerable: true, get: ex(get) };
        if (set) d.set = ex(set);
        Object.defineProperty(target, prop, d);
    };

    // The page's window.name: what it set, and the marker underneath for the next document.
    guard(function () {
        var orig = Object.getOwnPropertyDescriptor(W, 'name') ||
                   Object.getOwnPropertyDescriptor(Object.getPrototypeOf(W), 'name');
        // Without the browser's own setter there is no safe way to keep the marker: leave the name be.
        if (!orig || typeof orig.set !== 'function') return;
        var setNative = function (v) { orig.set.call(W, v); };
        accessor(W, 'name', function () { return pageName; }, function (v) {
            pageName = String(v);
            setNative(MARK + '\n' + pageName);
        });
    });

    guard(function () { accessor(W.navigator, 'maxTouchPoints', function () { return 5; }); });

    // ontouchstart and friends: an accessor that keeps the handler per object and listens for
    // the event once, the way a real event-handler attribute behaves.
    var TYPES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'];
    var handlers = typeof WeakMap === 'function' ? new WeakMap() : null;
    var defineHandler = function (target, type) {
        var prop = 'on' + type;
        if (prop in target) return;
        accessor(target, prop,
            function () {
                var h = handlers && handlers.get(this);
                return h && h[type] ? h[type].fn : null;
            },
            function (fn) {
                if (!handlers) return;
                var h = handlers.get(this);
                if (!h) { h = {}; handlers.set(this, h); }
                var rec = h[type];
                if (!rec) {
                    rec = h[type] = { fn: null, listener: null };
                    rec.listener = ex(function (ev) { var cur = rec.fn; if (cur) cur.call(this, ev); });
                    this.addEventListener(type, rec.listener);
                }
                rec.fn = typeof fn === 'function' ? fn : null;
            });
    };
    TYPES.forEach(function (type) {
        guard(function () { defineHandler(W, type); });
        guard(function () { defineHandler(W.Document.prototype, type); });
        guard(function () { defineHandler(W.HTMLElement.prototype, type); });
    });

    // Constructors, only where the browser has none. They build page-realm objects (new
    // W.Object, new W.Event) so page code can use what they return. The flag has to be set
    // through the Xray waiver: a property set on the wrapper stays on the extension's side.
    var flag = function (fn) { (fn.wrappedJSObject || fn).__browserplugFake = true; };
    var FIELDS = { identifier: 0, target: null, clientX: 0, clientY: 0, pageX: 0, pageY: 0, screenX: 0,
                   screenY: 0, radiusX: 0, radiusY: 0, rotationAngle: 0, force: 0 };
    guard(function () {
        if (typeof W.Touch === 'function') return;
        var fake = ex(function Touch(init) {
            var t = new W.Object();
            for (var k in FIELDS) t[k] = init && init[k] !== undefined ? init[k] : FIELDS[k];
            return t;
        });
        flag(fake);
        W.Touch = fake;
    });
    guard(function () {
        if (typeof W.TouchEvent === 'function') return;
        var list = function (v) {
            var a = new W.Array();
            if (v) for (var i = 0; i < v.length; i++) a.push(v[i]);
            return a;
        };
        var fake = ex(function TouchEvent(type, init) {
            var ev = new W.Event(type, init);
            ['touches', 'targetTouches', 'changedTouches'].forEach(function (k) {
                Object.defineProperty(ev, k, { value: list(init && init[k]), enumerable: true });
            });
            return ev;
        });
        flag(fake);
        W.TouchEvent = fake;
    });

    // matchMedia: rewrite the pointer and hover features into always-true or always-false ones,
    // so compound queries, `not (...)` and comma lists keep working, then ask the real engine.
    // The answer reports the query the page asked.
    var TRUE_Q = '(min-width: 0px)', FALSE_Q = '(width < 0px)';
    var rewrite = function (q) {
        return String(q).replace(/\(\s*(?:any-)?(pointer|hover)\s*:\s*([a-z-]+)\s*\)/gi, function (all, kind, value) {
            kind = kind.toLowerCase();
            value = value.toLowerCase();
            if (kind === 'pointer') return value === 'coarse' ? TRUE_Q : (value === 'fine' || value === 'none' ? FALSE_Q : all);
            return value === 'none' ? TRUE_Q : (value === 'hover' ? FALSE_Q : all);
        });
    };
    guard(function () {
        var orig = W.matchMedia;
        W.matchMedia = ex(function matchMedia(q) {
            var text = String(q);
            var mql = orig.call(W, rewrite(text));
            try { accessor(mql, 'media', function () { return text; }); } catch (e) { /* keep the rewritten text */ }
            return mql;
        });
    });
})();
