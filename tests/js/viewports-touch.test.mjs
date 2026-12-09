/*
 * extension-gecko/viewports-touch.js, the content script that makes a "375x812@touch" frame of a
 * multi-size screenshot look like a touch device to the page's scripts.
 *
 * It runs before the page does, in every frame of the harness origin, and must do nothing unless
 * the frame carries the marker the harness put on its iframe. The tests run the real file twice
 * over: the Chromium way (main world, the window is the page's window) and the Gecko way (the
 * extension's world, the page's window behind wrappedJSObject, every function the page will call
 * passed through exportFunction). What a real Firefox does with the Gecko path was measured in a
 * live browser; here the shape is pinned so a change cannot lose it quietly.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../../extension-gecko/viewports-touch.js', import.meta.url), 'utf8');
const MARK = 'browserplug-vp:0:touch';

// A page window, with the media-query method jsdom lacks. `queries` records what the real engine was asked.
function pageWindow(nativeName, opts = {}) {
  const dom = new JSDOM('<!DOCTYPE html><body><p id="p">x</p></body>', { runScripts: 'outside-only' });
  const w = dom.window;
  // Real browsers keep window.name behind an accessor; jsdom has a plain property.
  let name = nativeName;
  Object.defineProperty(w, 'name', { get: () => name, set: (v) => { name = String(v); }, configurable: true, enumerable: true });
  // jsdom has a TouchEvent; Firefox desktop has none.
  delete w.TouchEvent;
  delete w.Touch;
  // ... and none of the touch handler attributes, which jsdom has on window, Document and elements.
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    for (const target of [w, w.Document.prototype, w.HTMLElement.prototype]) delete target['on' + type];
  }
  w.queries = [];
  w.matchMedia = function (q) {
    w.queries.push(q);
    return { media: q, matches: !/width < 0px/.test(q), addEventListener() {} };
  };
  if (opts.native) {
    w.Touch = function Touch() { this.native = true; };
    w.TouchEvent = function TouchEvent() { this.native = true; };
  }
  return w;
}

// Chromium: the script is a MAIN-world content script; `window` is the page's window.
function runMain(w) {
  w.eval(SRC);
  return w;
}

// Gecko: the script sees an extension-world window whose wrappedJSObject is the page's.
function runGecko(w) {
  const exported = [];
  const sandbox = {
    name: w.name, wrappedJSObject: w,
    // writes through the Xray window hit the native name, as in Firefox
    set nameSetter(v) { w.name = v; },
  };
  Object.defineProperty(sandbox, 'name', { get: () => w.name, set: (v) => { w.name = v; }, configurable: true });
  const context = vm.createContext({
    window: sandbox, Object, String, WeakMap, RegExp,
    exportFunction: (fn) => { exported.push(fn); return fn; },
  });
  vm.runInContext(SRC, context);
  return { w, exported };
}

const touchEvent = (w, type, init) => new w.TouchEvent(type, init);

test('a frame without the marker is left exactly as it was', () => {
  for (const name of ['', 'main', 'browserplug-vp:0', 'browserplug-vp:x:touch', 'xbrowserplug-vp:0:touch', 'browserplug-vp:0:touchy']) {
    const w = pageWindow(name);
    const before = [w.navigator.maxTouchPoints, 'ontouchstart' in w, typeof w.Touch, w.matchMedia];
    runMain(w);
    assert.deepEqual([w.navigator.maxTouchPoints, 'ontouchstart' in w, typeof w.Touch, w.matchMedia], before, JSON.stringify(name));
    assert.equal(w.name, name, 'and the name is untouched');
  }
});

for (const [label, run] of [['Chromium (main world)', (w) => { runMain(w); return {}; }], ['Gecko (extension world)', (w) => runGecko(w)]]) {
  test(`${label}: a marked frame reports five touch points and has the touch handlers`, () => {
    const w = pageWindow(MARK);
    run(w);
    assert.equal(w.navigator.maxTouchPoints, 5);
    assert.equal('ontouchstart' in w, true);
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      assert.equal('on' + type in w, true, type + ' on window');
      assert.equal('on' + type in w.document, true, type + ' on document');
      assert.equal('on' + type in w.document.body, true, type + ' on an element');
      assert.equal(w['on' + type], null, 'a handler attribute starts out null');
    }
  });

  test(`${label}: assigning ontouchstart behaves like an event-handler attribute`, () => {
    const w = pageWindow(MARK);
    run(w);
    const p = w.document.getElementById('p');
    let got = 0;
    const handler = function (e) { got++; assert.equal(this, p); };
    p.ontouchstart = handler;
    assert.equal(p.ontouchstart, handler);
    p.dispatchEvent(new w.Event('touchstart'));
    p.dispatchEvent(new w.Event('touchmove'));
    assert.equal(got, 1, 'only its own event type');
    const other = w.document.createElement('div');
    assert.equal(other.ontouchstart, null, 'another element has its own handler');
    p.ontouchstart = null;
    p.dispatchEvent(new w.Event('touchstart'));
    assert.equal(got, 1, 'null removes it');
    p.ontouchstart = handler;
    p.ontouchstart = handler;
    p.dispatchEvent(new w.Event('touchstart'));
    assert.equal(got, 2, 'setting it again does not add a second listener');
  });

  test(`${label}: Touch and TouchEvent exist, marked as fakes, and build the plain-Event shape`, () => {
    const w = pageWindow(MARK);
    run(w);
    assert.equal(typeof w.Touch, 'function');
    assert.equal(typeof w.TouchEvent, 'function');
    assert.equal(w.Touch.__browserplugFake, true, 'automation.js must see these as stand-ins');
    assert.equal(w.TouchEvent.__browserplugFake, true);
    const p = w.document.getElementById('p');
    const t = new w.Touch({ identifier: 3, target: p, clientX: 10, clientY: 20 });
    assert.equal(t.identifier, 3);
    assert.equal(t.target, p);
    assert.equal(t.clientX, 10);
    assert.equal(t.force, 0, 'a field not given has its default');
    const ev = touchEvent(w, 'touchstart', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] });
    assert.equal(ev.type, 'touchstart');
    assert.equal(ev.bubbles, true);
    assert.equal(ev.touches.length, 1);
    assert.equal(ev.touches[0].clientX, 10);
    assert.equal(ev.changedTouches[0].target, p);
    assert.ok(ev instanceof w.Event);
    let seen = null;
    p.addEventListener('touchstart', (e) => { seen = e.touches[0].clientY; });
    p.dispatchEvent(ev);
    assert.equal(seen, 20, 'a handler reads e.touches[0].clientY');
    assert.equal(touchEvent(w, 'touchend', {}).touches.length, 0, 'no init, no touches');
  });

  test(`${label}: a browser that already has Touch and TouchEvent keeps its own`, () => {
    const w = pageWindow(MARK, { native: true });
    const Native = w.TouchEvent;
    run(w);
    assert.equal(w.TouchEvent, Native);
    assert.equal(w.TouchEvent.__browserplugFake, undefined);
    assert.equal(w.Touch.__browserplugFake, undefined);
    assert.equal(w.navigator.maxTouchPoints, 5, 'the rest is still faked');
  });

  test(`${label}: the marker is hidden from the page and survives for the next document`, () => {
    const w = pageWindow(MARK);
    run(w);
    assert.equal(w.name, '', 'the page sees the name it had before, empty');
    // the page sets a name of its own and reads it back
    w.name = 'my window';
    assert.equal(w.name, 'my window');
    // the next document of the frame starts from the browsing context's real name
    const next = pageWindow(MARK + '\nmy window');
    run(next);
    assert.equal(next.name, 'my window', 'its own value, not the marker');
    assert.equal(next.navigator.maxTouchPoints, 5, 'and the next document is faked too');
    const blank = pageWindow(MARK);
    run(blank);
    blank.name = '';
    assert.equal(blank.name, '');
  });

  test(`${label}: pointer and hover queries answer like a phone, whatever they are mixed with`, () => {
    const w = pageWindow(MARK);
    run(w);
    const ask = (q) => { const m = w.matchMedia(q); return { matches: m.matches, media: m.media, sent: w.queries.at(-1) }; };
    // the page is told what it asked for
    for (const q of ['(pointer: coarse)', '(hover: none)', '(pointer: fine)', '(any-hover: hover)', 'not (pointer: fine)']) {
      assert.equal(ask(q).media, q, q);
    }
    // and the engine is asked a query that says it
    assert.equal(ask('(pointer: coarse)').matches, true);
    assert.equal(ask('(any-pointer: coarse)').matches, true);
    assert.equal(ask('(hover: none)').matches, true);
    assert.equal(ask('(any-hover: none)').matches, true);
    assert.equal(ask('(pointer: fine)').matches, false);
    assert.equal(ask('(any-pointer: fine)').matches, false);
    assert.equal(ask('(hover: hover)').matches, false);
    assert.equal(ask('(any-hover: hover)').matches, false);
    assert.equal(ask('(pointer: none)').matches, false, 'there is a pointer: a finger');
    assert.equal(ask('(POINTER:  Coarse )').matches, true, 'case and spaces do not matter');
    // compound queries, negation and lists keep their structure
    assert.equal(ask('(pointer: coarse) and (min-width: 100px)').sent, '(min-width: 0px) and (min-width: 100px)');
    assert.equal(ask('(pointer: fine) and (min-width: 100px)').sent, '(width < 0px) and (min-width: 100px)');
    assert.equal(ask('not (pointer: fine)').sent, 'not (width < 0px)');
    assert.equal(ask('(pointer: fine), (hover: none)').sent, '(width < 0px), (min-width: 0px)');
    assert.equal(ask('screen and (any-pointer: coarse) and (any-hover: none)').sent, 'screen and (min-width: 0px) and (min-width: 0px)');
    // anything else goes through untouched
    for (const q of ['(min-width: 600px)', '(prefers-color-scheme: dark)', '(pointer)', '(hover)', '(pointer: unknown)']) {
      assert.equal(ask(q).sent, q, q);
    }
  });
}

test('Gecko: everything the page will call is exported into the page, and the flag is set through the waiver', () => {
  const w = pageWindow(MARK);
  const { exported } = runGecko(w);
  assert.ok(exported.length >= 28, 'getters, setters, the constructors and matchMedia go through exportFunction, got ' + exported.length);
  assert.ok(exported.some((fn) => fn.name === 'matchMedia'));
  assert.ok(exported.some((fn) => fn.name === 'Touch') && exported.some((fn) => fn.name === 'TouchEvent'));
});

test('Gecko: the objects the fakes return belong to the page\'s realm', () => {
  const w = pageWindow(MARK);
  runGecko(w);
  const t = new w.Touch({ identifier: 1 });
  assert.equal(Object.getPrototypeOf(t), w.Object.prototype, 'built with the page\'s own Object');
  const ev = touchEvent(w, 'touchstart', { touches: [t] });
  assert.equal(Object.getPrototypeOf(ev.touches), w.Array.prototype, 'and its own Array');
});

test('one fake that fails does not stop the others', () => {
  const w = pageWindow(MARK);
  Object.preventExtensions(w.navigator);      // maxTouchPoints cannot be defined now
  runMain(w);
  assert.notEqual(w.navigator.maxTouchPoints, 5);
  assert.equal('ontouchstart' in w, true, 'the handlers still were');
  assert.equal(typeof w.TouchEvent, 'function');
  assert.equal(w.name, '', 'and the name is still hidden');
  assert.equal(w.matchMedia('(pointer: coarse)').matches, true);
});

test('the script leaves nothing behind on the page but the fakes', () => {
  const w = pageWindow(MARK);
  const before = new Set(Object.getOwnPropertyNames(w));
  runMain(w);
  const added = Object.getOwnPropertyNames(w).filter((k) => !before.has(k)).sort();
  assert.deepEqual(added, ['ontouchcancel', 'ontouchend', 'ontouchmove', 'ontouchstart', 'Touch', 'TouchEvent'].sort(),
    'no helper globals, no marker');
});
