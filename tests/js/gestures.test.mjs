/*
 * page_act gestures (tap, drag, swipe, pinch) in the SHARED automation.js, under jsdom.
 *
 * jsdom has TouchEvent but no Touch, which is the Firefox desktop situation: the touch
 * events go out as plain Events carrying array-likes. The constructor path is tested by
 * installing stand-in Touch and TouchEvent classes. jsdom has no layout, so element boxes
 * come from data-rect="x,y,w,h" and nothing answers elementFromPoint (the toolkit then
 * aims at the target itself, as it does in an unpainted page).
 *
 * automation.js is a [shared] file, so this suite is scope="shared" in parity.toml.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const AUTOMATION_SRC = fs.readFileSync(
  new URL('../../extension-gecko/automation.js', import.meta.url), 'utf-8');

const PLAIN_NOTE = 'touch events sent as plain Events (no TouchEvent in this browser)';
const NO_EFFECT = 'synthetic gestures reach page scripts only; they do not scroll or zoom the page natively';

const ALL_TYPES = [
  'pointerover', 'pointerenter', 'pointerdown', 'pointermove', 'pointerup', 'pointerout', 'pointerleave',
  'touchstart', 'touchmove', 'touchend',
  'mouseover', 'mousemove', 'mousedown', 'mouseup', 'click',
  'dragstart', 'drag', 'dragenter', 'dragover', 'dragleave', 'drop', 'dragend'
];

function makeAuto(html, { setup } = {}) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><head></head><body>${html}</body></html>`,
    { runScripts: 'outside-only', url: 'https://app.example/board' });
  const win = dom.window;
  function box(el) {
    const raw = el.getAttribute && el.getAttribute('data-rect');
    const [x, y, w, h] = (raw || '0,0,200,100').split(',').map(Number);
    return { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  }
  win.Element.prototype.getClientRects = function () { return [box(this)]; };
  win.Element.prototype.getBoundingClientRect = function () { return box(this); };
  win.HTMLElement.prototype.scrollIntoView = function () {};
  if (setup) setup(win);
  win.eval(AUTOMATION_SRC);
  return { auto: win.__browserplugAuto, win, doc: win.document };
}

// Records every gesture-related event that reaches the document, in order.
function record(win, types = ALL_TYPES) {
  const log = [];
  for (const type of types) {
    win.document.addEventListener(type, (e) => {
      log.push({
        type,
        target: e.target.id || e.target.nodeName,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        isPrimary: e.isPrimary,
        clientX: e.clientX,
        clientY: e.clientY,
        touches: e.touches ? Array.from(e.touches) : undefined,
        changed: e.changedTouches ? Array.from(e.changedTouches) : undefined,
        targetTouches: e.targetTouches ? Array.from(e.targetTouches) : undefined,
        dataTransfer: e.dataTransfer,
        event: e
      });
    }, true);
  }
  return log;
}
// jsdom objects come from another realm: compare through JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));
const types = (log) => log.map((e) => e.type);
const only = (log, type) => log.filter((e) => e.type === type);
const near = (a, b, eps = 0.5) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

// A stand-in for the constructors Chromium has and Firefox desktop lacks.
function installTouchClasses(win) {
  win.Touch = class Touch {
    constructor(init) { Object.assign(this, init); }
  };
  win.TouchEvent = class TouchEvent extends win.UIEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.touches = init.touches;
      this.targetTouches = init.targetTouches;
      this.changedTouches = init.changedTouches;
    }
  };
}

// ---- tap ---------------------------------------------------------------------

test('tap: event order, on a browser with no touch constructors', async () => {
  const { auto, win } = makeAuto('<button id="b" data-rect="100,200,80,40">Go</button>');
  const log = record(win);
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.tapped, true);
  assert.deepEqual(types(log), [
    'pointerover', 'pointerenter', 'pointerdown', 'touchstart',
    'pointerup', 'touchend', 'pointerout', 'pointerleave',
    'mousemove', 'mousedown', 'mouseup', 'click'
  ]);
  const down = only(log, 'pointerdown')[0];
  assert.equal(down.pointerType, 'touch');
  assert.equal(down.isPrimary, true);
  assert.equal(down.event.width, 1);
  assert.equal(down.event.height, 1);
  assert.equal(down.event.pressure, 0.5);
  assert.equal(down.event.isTrusted, false);
  // one pointer id for the whole gesture
  assert.equal(new Set(log.filter((e) => e.type.startsWith('pointer')).map((e) => e.pointerId)).size, 1);
  // aimed at the centre of the box
  near(down.clientX, 140);
  near(down.clientY, 220);
  // handlers can read the touch lists as arrays
  const start = only(log, 'touchstart')[0];
  assert.equal(start.touches.length, 1);
  near(start.touches[0].clientX, 140);
  near(start.touches[0].clientY, 220);
  assert.equal(start.touches[0].target.id, 'b');
  assert.equal(start.changed.length, 1);
  assert.equal(only(log, 'touchend')[0].touches.length, 0);
  assert.equal(only(log, 'touchend')[0].changed.length, 1);
  assert.equal(r.touchEvents, 'plain');
  assert.ok(r.notes.includes(PLAIN_NOTE));
});

test('tap: a page that cancels touchend gets no mouse events and no click', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>');
  const log = record(win);
  win.document.addEventListener('touchend', (e) => e.preventDefault());
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true);
  assert.deepEqual(types(log).filter((t) => /^mouse|click/.test(t)), []);
  assert.ok(r.notes.some((n) => n.includes('cancelled touchend') && n.includes('no mouse events or click')), JSON.stringify(r.notes));
});

test('tap: a cancelled touchstart does the same', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>');
  const log = record(win);
  // on the element: touchstart listeners on window, document and body are passive by default
  win.document.getElementById('b').addEventListener('touchstart', (e) => e.preventDefault());
  await auto.invoke('tap', { target: '#b' });
  assert.deepEqual(types(log).filter((t) => /^mouse|click/.test(t)), []);
  assert.ok(types(log).includes('touchend'));
});

test('tap: a cancelled pointerdown drops the mouse events but keeps the click', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>');
  const log = record(win);
  win.document.addEventListener('pointerdown', (e) => e.preventDefault());
  await auto.invoke('tap', { target: '#b' });
  assert.deepEqual(types(log).slice(-1), ['click']);
  assert.ok(!types(log).includes('mousedown'));
});

test('tap: a click handler runs, and a step that changed the page carries no no-effect note', async () => {
  const { auto, win, doc } = makeAuto('<button id="b">Go</button><div id="out"></div>');
  doc.getElementById('b').addEventListener('click', () => {
    doc.getElementById('out').appendChild(doc.createElement('p'));
  });
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.domChanged, true);
  assert.ok(!(r.notes || []).includes(NO_EFFECT));
  assert.equal(r.nodesAdded, 1);
  assert.equal(typeof r.nodesAtStart, 'number');
  void win;
});

test('tap: a step that changed nothing says gestures reach page scripts only', async () => {
  const { auto } = makeAuto('<button id="b">Go</button>');
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true);
  assert.ok(r.notes.includes(NO_EFFECT), JSON.stringify(r.notes));
});

test('tap: a checkbox that toggled counts as an effect', async () => {
  const { auto } = makeAuto('<label><input id="c" type="checkbox"> Agree</label>');
  const r = await auto.invoke('tap', { target: '#c' });
  assert.equal(r.control.checkedChanged, true);
  assert.equal(r.control.checked, true);
  assert.ok(!(r.notes || []).includes(NO_EFFECT));
});

test('tap: a disabled button is refused, like click', async () => {
  const { auto } = makeAuto('<button id="b" disabled>Go</button>');
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, false);
  assert.match(r.error, /disabled/);
});

test('tap: events go to the element under the centre when it is inside the target', async () => {
  const { auto, win } = makeAuto('<button id="b" data-rect="0,0,100,40"><span id="s">Go</span></button>');
  win.document.elementFromPoint = (x, y) => (x === 0 && y === 0 ? win.document.body : win.document.getElementById('s'));
  const log = record(win);
  await auto.invoke('tap', { target: '#b' });
  assert.equal(only(log, 'pointerdown')[0].target, 's');
  assert.equal(only(log, 'click')[0].target, 's');
});

test('tap: an element painted on top is reported and does not block the tap', async () => {
  const { auto, win } = makeAuto('<button id="b" data-rect="0,0,100,40">Go</button><div id="veil" role="dialog" aria-label="Cookies"></div>');
  win.document.elementFromPoint = (x, y) => (x === 0 && y === 0 ? win.document.body : win.document.getElementById('veil'));
  const log = record(win);
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true);
  assert.equal(only(log, 'click')[0].target, 'b');
  assert.ok(r.notes.some((n) => n.includes('painted over the centre of the target')), JSON.stringify(r.notes));
});

// ---- the touch constructors -----------------------------------------------------

test('tap: with Touch and TouchEvent present, real touch objects and events are built', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>', { setup: installTouchClasses });
  const log = record(win);
  const r = await auto.invoke('tap', { target: '#b' });
  const start = only(log, 'touchstart')[0];
  assert.ok(start.event instanceof win.TouchEvent);
  assert.ok(start.touches[0] instanceof win.Touch);
  assert.equal(start.touches[0].rotationAngle, 0);
  assert.equal(r.touchEvents, 'native');
  assert.ok(!(r.notes || []).includes(PLAIN_NOTE));
});

test('tap: constructors marked as BrowserPlug\'s own fake are treated as missing', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>', {
    setup(w) { installTouchClasses(w); w.TouchEvent.__browserplugFake = true; w.Touch.__browserplugFake = true; }
  });
  const log = record(win);
  const r = await auto.invoke('tap', { target: '#b' });
  const start = only(log, 'touchstart')[0];
  assert.ok(!(start.event instanceof win.TouchEvent));
  assert.ok(!(start.touches[0] instanceof win.Touch));
  assert.equal(r.touchEvents, 'plain');
});

test('tap: constructors that throw fall back to plain events', async () => {
  const { auto, win } = makeAuto('<button id="b">Go</button>', {
    setup(w) {
      installTouchClasses(w);
      w.Touch = class { constructor() { throw new TypeError('Illegal constructor'); } };
    }
  });
  const log = record(win);
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true, r.error);
  assert.equal(only(log, 'touchstart')[0].touches.length, 1);
  assert.equal(r.touchEvents, 'plain');
});

test('plain touch lists reach the page through wrappedJSObject and cloneInto when the browser has them', async () => {
  const holders = new WeakMap();
  const cloned = [];
  const { auto, win } = makeAuto('<button id="b">Go</button>', {
    setup(w) {
      Object.defineProperty(w.Event.prototype, 'wrappedJSObject', {
        configurable: true,
        get() { if (!holders.has(this)) holders.set(this, {}); return holders.get(this); }
      });
      w.cloneInto = (value, scope, options) => { cloned.push(options); return value; };
    }
  });
  const seen = [];
  win.document.addEventListener('touchstart', (e) => seen.push(holders.get(e)));
  await auto.invoke('tap', { target: '#b' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].touches.length, 1);
  assert.equal(seen[0].changedTouches.length, 1);
  assert.equal(seen[0].targetTouches.length, 1);
  assert.ok(cloned.length >= 3 && cloned.every((o) => o.wrapReflectors === true));
});

// ---- swipe ---------------------------------------------------------------------

// jsdom reports document.hidden as true. A visible tab paces a gesture with timers.
const visible = (w) => Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });

test('swipe by offset: touch drag, ten moves, no mouse events', async () => {
  const { auto, win } = makeAuto('<div id="card" data-rect="100,100,200,100"></div>', { setup: visible });
  const log = record(win);
  const t0 = Date.now();
  const r = await auto.invoke('swipe', { target: '#card', value: '-80,+0' });
  const elapsed = Date.now() - t0;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.swiped, true);
  assert.deepEqual(types(log), [
    'pointerover', 'pointerenter', 'pointerdown', 'touchstart',
    ...Array(10).fill(['pointermove', 'touchmove']).flat(),
    'pointerup', 'touchend', 'pointerout', 'pointerleave'
  ]);
  assert.ok(elapsed >= 200, `a swipe takes about 250 ms, took ${elapsed}`);
  const moves = only(log, 'touchmove');
  near(only(log, 'touchstart')[0].touches[0].clientX, 200);
  near(moves[0].touches[0].clientX, 192);
  near(moves[9].touches[0].clientX, 120);
  near(moves[9].touches[0].clientY, 150);
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i].touches[0].clientX < moves[i - 1].touches[0].clientX);
  assert.equal(new Set(log.filter((e) => e.type.startsWith('pointer')).map((e) => e.pointerId)).size, 1);
  assert.ok(log.filter((e) => e.type.startsWith('pointer')).every((e) => e.pointerType === 'touch'));
  assert.deepEqual(plain(r.moved), { dx: -80, dy: 0 });
  assert.ok(r.notes.includes(PLAIN_NOTE));
  assert.ok(r.notes.includes(NO_EFFECT));
});

test('swipe to a target: ends at the centre of that element', async () => {
  const { auto, win } = makeAuto(
    '<div id="a" data-rect="0,0,100,100"></div><div id="b" data-rect="300,400,100,100"></div>');
  const log = record(win);
  const r = await auto.invoke('swipe', { target: '#a', value: '#b' });
  assert.equal(r.ok, true, r.error);
  const last = only(log, 'touchmove').pop();
  near(last.touches[0].clientX, 350);
  near(last.touches[0].clientY, 450);
  assert.equal(r.to.role !== undefined, true);
});

test('swipe: the touch events are real Touch events where the constructors exist', async () => {
  const { auto, win } = makeAuto('<div id="a"></div>', { setup: installTouchClasses });
  const log = record(win);
  const r = await auto.invoke('swipe', { target: '#a', value: '+0,+120' });
  assert.equal(r.touchEvents, 'native');
  assert.ok(only(log, 'touchmove')[0].touches[0] instanceof win.Touch);
  assert.ok(!(r.notes || []).includes(PLAIN_NOTE));
});

// ---- drag ----------------------------------------------------------------------

test('drag a plain element by offset: pointer and mouse events only', async () => {
  const { auto, win } = makeAuto('<div id="h" data-rect="50,60,40,40"></div>');
  const log = record(win);
  const r = await auto.invoke('drag', { target: '#h', value: '+0,+300' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.dragged, true);
  assert.deepEqual(types(log), [
    'pointerdown', 'mousedown',
    ...Array(10).fill(['pointermove', 'mousemove']).flat(),
    'pointerup', 'mouseup'
  ]);
  assert.ok(log.filter((e) => e.type.startsWith('pointer')).every((e) => e.pointerType === 'mouse'));
  assert.equal(only(log, 'pointerdown')[0].event.buttons, 1);
  assert.equal(only(log, 'pointerup')[0].event.buttons, 0);
  const last = only(log, 'mousemove').pop();
  near(last.clientX, 70);
  near(last.clientY, 380);
  assert.ok(!r.dnd);
  assert.equal(r.touchEvents, undefined);
});

function dndPage() {
  return makeAuto(
    '<div id="card" draggable="true" data-rect="0,0,100,50">Card</div>' +
    '<div id="zone" data-rect="400,300,200,200">Zone</div>');
}

test('drag a draggable element onto a drop zone: dragstart, drag, dragenter, dragover, drop, dragend', async () => {
  const { auto, win } = dndPage();
  const log = record(win);
  let carried = null;
  win.document.getElementById('card').addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', 'card-1'); });
  win.document.getElementById('zone').addEventListener('dragover', (e) => e.preventDefault());
  win.document.getElementById('zone').addEventListener('drop', (e) => { carried = e.dataTransfer.getData('text/plain'); });
  const r = await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(plain(r.dnd), { dropped: true });
  const t = types(log);
  assert.equal(t.filter((x) => x === 'dragstart').length, 1);
  assert.equal(t.filter((x) => x === 'drop').length, 1);
  assert.equal(t.filter((x) => x === 'dragend').length, 1);
  assert.ok(t.indexOf('dragstart') < t.indexOf('drag'));
  assert.ok(t.indexOf('dragenter') < t.indexOf('dragover'));
  assert.ok(t.indexOf('dragover') < t.indexOf('drop'));
  assert.equal(t.lastIndexOf('dragend'), t.length - 1);
  assert.equal(only(log, 'dragstart')[0].target, 'card');
  assert.equal(only(log, 'dragend')[0].target, 'card');
  assert.equal(only(log, 'drop')[0].target, 'zone');
  assert.equal(carried, 'card-1');
  // the mouse side still ran
  assert.equal(only(log, 'mousedown').length, 1);
  assert.equal(only(log, 'mouseup').length, 1);
  assert.equal(r.to.name !== undefined, true);
});

test('drag a draggable element onto a zone that never cancels dragover: no drop is sent, and the step says why', async () => {
  const { auto, win } = dndPage();
  const log = record(win);
  const r = await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(plain(r.dnd), { dropped: false });
  assert.ok(types(log).includes('dragover'));
  assert.ok(!types(log).includes('drop'));
  assert.ok(types(log).includes('dragend'));
  assert.ok(r.notes.some((n) => n.includes('did not cancel dragover') && n.includes('no drop event')), JSON.stringify(r.notes));
});

test('drag: a drop needs the LAST dragover to be cancelled', async () => {
  const { auto, win } = dndPage();
  win.document.elementFromPoint = (x, y) =>
    (x === 0 && y === 0 ? win.document.body : win.document.getElementById(x < 150 ? 'card' : 'zone'));
  const log = record(win);
  let overs = 0;
  win.document.getElementById('zone').addEventListener('dragover', (e) => { overs++; if (overs === 1) e.preventDefault(); });
  const r = await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.ok(overs > 1);
  assert.equal(r.dnd.dropped, false);
  assert.ok(!types(log).includes('drop'));
});

test('drag: a cancelled dragstart ends the drag', async () => {
  const { auto, win } = dndPage();
  const log = record(win);
  win.document.getElementById('card').addEventListener('dragstart', (e) => e.preventDefault());
  const r = await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.ok(!types(log).some((t) => t === 'drag' || t === 'dragover' || t === 'drop' || t === 'dragend'));
  assert.ok(r.notes.some((n) => n.includes('cancelled dragstart')));
});

test('drag: a child of a draggable element drags the draggable', async () => {
  const { auto, win } = makeAuto(
    '<div id="card" draggable="true"><span id="label" data-rect="0,0,50,20">Card</span></div><div id="zone" data-rect="300,300,100,100"></div>');
  const log = record(win);
  win.document.getElementById('zone').addEventListener('dragover', (e) => e.preventDefault());
  const r = await auto.invoke('drag', { target: '#label', value: '#zone' });
  assert.equal(r.dnd.dropped, true);
  assert.equal(only(log, 'dragstart')[0].target, 'card');
});

test('drag: where DataTransfer and DragEvent exist they are used', async () => {
  const made = [];
  const { auto, win } = makeAuto(
    '<div id="card" draggable="true"></div><div id="zone" data-rect="300,300,100,100"></div>', {
      setup(w) {
        w.DataTransfer = class DataTransfer { constructor() { made.push(this); this.effectAllowed = 'uninitialized'; this.dropEffect = 'none'; } };
        w.DragEvent = class DragEvent extends w.MouseEvent {
          constructor(type, init = {}) { super(type, init); this.dataTransfer = init.dataTransfer; }
        };
      }
    });
  const log = record(win);
  win.document.getElementById('zone').addEventListener('dragover', (e) => e.preventDefault());
  await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.equal(made.length, 1);
  assert.ok(only(log, 'dragstart')[0].event instanceof win.DragEvent);
  assert.equal(only(log, 'drop')[0].dataTransfer, made[0]);
});

test('drag: events under the path go to the element at each point when the page has layout', async () => {
  const { auto, win, doc } = makeAuto(
    '<div id="card" draggable="true" data-rect="0,0,100,100"></div>' +
    '<div id="mid" data-rect="200,0,100,100"></div><div id="zone" data-rect="400,0,100,100"></div>');
  win.document.elementFromPoint = (x, y) => {
    if (x === 0 && y === 0) return doc.body;
    if (x < 150) return doc.getElementById('card');
    if (x < 350) return doc.getElementById('mid');
    return doc.getElementById('zone');
  };
  const log = record(win);
  doc.addEventListener('dragover', (e) => e.preventDefault());
  const r = await auto.invoke('drag', { target: '#card', value: '#zone' });
  assert.equal(r.dnd.dropped, true);
  const entered = only(log, 'dragenter').map((e) => e.target);
  assert.deepEqual(entered.filter((x, i) => entered.indexOf(x) === i), ['card', 'mid', 'zone']);
  assert.ok(only(log, 'dragleave').length >= 2);
  assert.equal(only(log, 'drop')[0].target, 'zone');
});

// ---- pinch ---------------------------------------------------------------------

const dist = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);

test('pinch out: two fingers, ten touchmoves, distance ends at start * value', async () => {
  const { auto, win } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>');
  const log = record(win);
  const r = await auto.invoke('pinch', { target: '#map', value: 2 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.pinched, true);
  const starts = only(log, 'touchstart');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].touches.length, 2);
  assert.equal(starts[0].changed.length, 2);
  near(dist(starts[0].touches), 100);
  const moves = only(log, 'touchmove');
  assert.equal(moves.length, 10);
  near(dist(moves[9].touches), 200);
  for (let i = 1; i < moves.length; i++) assert.ok(dist(moves[i].touches) > dist(moves[i - 1].touches));
  // centred on the element
  near((starts[0].touches[0].clientX + starts[0].touches[1].clientX) / 2, 550);
  near(starts[0].touches[0].clientY, 400);
  const end = only(log, 'touchend')[0];
  assert.equal(end.touches.length, 0);
  assert.equal(end.changed.length, 2);
  assert.deepEqual(plain(r.pinch), { from: 100, to: 200, scale: 2 });
  assert.ok(!types(log).includes('mousedown'));
  assert.ok(!types(log).includes('click'));
});

test('pinch in: value 0.5 as a string halves the distance', async () => {
  const { auto, win } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>');
  const log = record(win);
  const r = await auto.invoke('pinch', { target: '#map', value: '0.5' });
  assert.equal(r.ok, true, r.error);
  near(dist(only(log, 'touchmove').pop().touches), 50);
  assert.equal(r.pinch.scale, 0.5);
});

test('pinch: two pointer ids, one primary, pointer events for both fingers', async () => {
  const { auto, win } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>');
  const log = record(win);
  await auto.invoke('pinch', { target: '#map', value: 2 });
  const downs = only(log, 'pointerdown');
  assert.equal(downs.length, 2);
  assert.notEqual(downs[0].pointerId, downs[1].pointerId);
  assert.deepEqual(downs.map((d) => d.isPrimary), [true, false]);
  assert.equal(only(log, 'pointermove').length, 20);
  assert.equal(only(log, 'pointerup').length, 2);
  const ids = new Set(only(log, 'touchstart')[0].touches.map((t) => t.identifier));
  assert.deepEqual(ids, new Set(downs.map((d) => d.pointerId)));
  assert.equal(downs[0].pointerType, 'touch');
});

test('pinch: the starting distance is clamped to a small element', async () => {
  const { auto, win } = makeAuto('<div id="dot" data-rect="500,300,40,40"></div>');
  const log = record(win);
  const r = await auto.invoke('pinch', { target: '#dot', value: 2 });
  near(dist(only(log, 'touchstart')[0].touches), 40);
  near(dist(only(log, 'touchmove').pop().touches), 80);
  assert.equal(r.pinch.from, 40);
});

test('pinch: fingers stop at the viewport edge and the step says so', async () => {
  const { auto, win } = makeAuto('<div id="map" data-rect="0,300,200,200"></div>');
  const log = record(win);
  const r = await auto.invoke('pinch', { target: '#map', value: 20 });
  assert.equal(r.ok, true, r.error);
  const last = only(log, 'touchmove').pop();
  assert.ok(last.touches.every((t) => t.clientX >= 0));
  assert.ok(r.notes.some((n) => n.includes('stopped at the viewport edge')), JSON.stringify(r.notes));
});

test('pinch: Touch objects when the constructors exist', async () => {
  const { auto, win } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>', { setup: installTouchClasses });
  const log = record(win);
  const r = await auto.invoke('pinch', { target: '#map', value: 3 });
  assert.equal(r.touchEvents, 'native');
  assert.ok(only(log, 'touchstart')[0].touches.every((t) => t instanceof win.Touch));
  near(dist(only(log, 'touchmove').pop().touches), 300);
});

// ---- value parsing and errors ----------------------------------------------------

test('tap without a target shows a complete call', async () => {
  const { auto } = makeAuto('<button>Go</button>');
  const r = await auto.invoke('tap', {});
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('page_act(tab_id=5, steps=[{"action": "tap", "target": "e12"}])'), r.error);
});

test('drag and swipe without a value or a target show a complete call', async () => {
  const { auto } = makeAuto('<div id="a"></div>');
  const noValue = await auto.invoke('drag', { target: '#a' });
  assert.equal(noValue.ok, false);
  assert.ok(noValue.error.includes('page_act(tab_id=5, steps=[{"action": "drag", "target": "e12", "value": "e30"}])'), noValue.error);
  const noTarget = await auto.invoke('swipe', { value: '+0,+100' });
  assert.equal(noTarget.ok, false);
  assert.ok(noTarget.error.includes('page_act(tab_id=5, steps=[{"action": "swipe", "target": "e12", "value": "-300,+0"}])'), noTarget.error);
});

test('offset values: signs, spaces and the zero offset', async () => {
  const { auto, win } = makeAuto('<div id="a" data-rect="100,100,50,50"></div>');
  const log = record(win, ['pointerdown', 'pointermove']);
  for (const [value, dx, dy] of [['+40,+300', 40, 300], ['-40,+300', -40, 300], ['  -40,   +300 ', -40, 300], ['15,-20', 15, -20], ['0,+50', 0, 50]]) {
    log.length = 0;
    const r = await auto.invoke('swipe', { target: '#a', value });
    assert.equal(r.ok, true, `${value}: ${r.error}`);
    assert.deepEqual(plain(r.moved), { dx, dy }, value);
  }
  const zero = await auto.invoke('swipe', { target: '#a', value: '0,0' });
  assert.equal(zero.ok, false);
  assert.match(zero.error, /moves nothing/);
});

test('a value that is not an offset is a destination target, and one that matches nothing is named', async () => {
  const { auto } = makeAuto('<div id="a"></div>');
  const r = await auto.invoke('drag', { target: '#a', value: '#nowhere' });
  assert.equal(r.ok, false);
  assert.match(r.error, /destination "#nowhere" matched no element/);
  const stale = await auto.invoke('drag', { target: '#a', value: 'e99' });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /stale ref "e99"/);
});

test('a destination may be a snapshot ref or visible text', async () => {
  const { auto, win } = makeAuto(
    '<div id="a" data-rect="0,0,50,50"></div><button id="drop" data-rect="300,300,100,50">Done column</button>');
  const snap = await auto.invoke('snapshot', { mode: 'interactive' });
  const ref = Object.keys(auto.refs).find((k) => auto.refs[k].id === 'drop');
  assert.ok(ref, JSON.stringify(snap).slice(0, 200));
  const log = record(win, ['pointermove']);
  const byRef = await auto.invoke('swipe', { target: '#a', value: ref });
  assert.equal(byRef.ok, true, byRef.error);
  near(log.pop().clientX, 350);
  const byText = await auto.invoke('swipe', { target: '#a', value: 'Done column' });
  assert.equal(byText.ok, true, byText.error);
});

test('pinch values: numbers and numeric strings pass, everything else is refused with a call to copy', async () => {
  const { auto } = makeAuto('<div id="m" data-rect="400,300,300,200"></div>');
  for (const value of [2, 0.5, '2', ' 1.5 ', '.5', 1]) {
    const r = await auto.invoke('pinch', { target: '#m', value });
    assert.equal(r.ok, true, `${JSON.stringify(value)}: ${r.error}`);
  }
  for (const value of [0, -1, '0', '-2', 'abc', '2x', '', undefined, null, NaN, Infinity, true, [2], '1e3']) {
    const r = await auto.invoke('pinch', { target: '#m', value });
    assert.equal(r.ok, false, `${JSON.stringify(value)} should be refused`);
    assert.ok(r.error.includes('page_act(tab_id=5, steps=[{"action": "pinch", "target": "e12", "value": 2}])'), r.error);
  }
  const bad = await auto.invoke('pinch', { target: '#m', value: 'abc' });
  assert.match(bad.error, /got "abc"/);
  const none = await auto.invoke('pinch', { target: '#m' });
  assert.match(none.error, /none was given/);
  const noTarget = await auto.invoke('pinch', { value: 2 });
  assert.match(noTarget.error, /pinch needs a target/);
});

// ---- resolution and the dispatcher -------------------------------------------------

test('a missing target is a normal not-found result', async () => {
  const { auto } = makeAuto('<div></div>');
  for (const kind of ['tap', 'swipe', 'drag', 'pinch']) {
    const r = await auto.invoke(kind, { target: '#nope', value: kind === 'pinch' ? 2 : '+0,+10' });
    assert.equal(r.ok, false, kind);
    assert.match(r.error, /No element matched/, kind);
  }
  const stale = await auto.invoke('tap', { target: 'e42' });
  assert.match(stale.error, /stale ref "e42"/);
});

test('ambiguity is reported like click does', async () => {
  const { auto } = makeAuto('<button class="x">A</button><button class="x">B</button>');
  const r = await auto.invoke('tap', { selector: '.x' });
  assert.equal(r.ok, true);
  assert.equal(r.ambiguous, true);
  assert.equal(r.candidates, 2);
});

test('the gesture methods are part of the toolkit and count nodes like click', async () => {
  const { auto, doc } = makeAuto('<button id="b">Go</button>');
  for (const m of ['tap', 'drag', 'swipe', 'pinch']) assert.equal(typeof auto[m], 'function', m);
  doc.getElementById('b').addEventListener('click', () => doc.body.appendChild(doc.createElement('i')));
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.nodesAtEnd - r.nodesAtStart, 1);
});

// ---- pacing in a background tab -----------------------------------------------------

// The viewport harness is a background tab, where Firefox clamps timers to about 1 s. A
// gesture paced by timers would take ten seconds there.
function throttledTabs(w) {
  w.MessageChannel = MessageChannel;
  const realSetTimeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.max(ms || 0, 1000), ...rest);
}

test('gestures in a background tab are not paced by clamped timers', async () => {
  const { auto, win } = makeAuto(
    '<button id="b" data-rect="100,100,80,40">Go</button>' +
    '<div id="card" draggable="true" data-rect="0,0,100,50"></div>' +
    '<div id="zone" data-rect="400,300,200,200"></div>' +
    '<div id="map" data-rect="400,300,300,200"></div>', { setup: throttledTabs });
  assert.equal(win.document.hidden, true);
  win.document.getElementById('zone').addEventListener('dragover', (e) => e.preventDefault());
  const log = record(win);
  const calls = [
    ['tap', { target: '#b' }],
    ['swipe', { target: '#map', value: '-80,+0' }],
    ['drag', { target: '#card', value: '#zone' }],
    ['pinch', { target: '#map', value: 2 }]
  ];
  for (const [kind, args] of calls) {
    const t0 = Date.now();
    const r = await auto.invoke(kind, args);
    const ms = Date.now() - t0;
    assert.equal(r.ok, true, `${kind}: ${r.error}`);
    assert.ok(ms < 400, `${kind} took ${ms} ms with timers clamped to 1000 ms`);
  }
  // pacing changed, the events did not
  assert.equal(only(log, 'touchmove').length, 20);
  assert.equal(only(log, 'drop').length, 1);
  assert.equal(only(log, 'click').length, 1);
});

test('the same gesture in a visible tab still waits between moves', async () => {
  const { auto } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>', { setup: (w) => { visible(w); w.MessageChannel = MessageChannel; } });
  const t0 = Date.now();
  await auto.invoke('swipe', { target: '#map', value: '-80,+0' });
  assert.ok(Date.now() - t0 >= 250, 'ten 25 ms gaps and a settle');
});

const FAST_NOTE = "the tab is in the background, so the gesture's events are milliseconds apart; a page that measures swipe speed sees a flick";

test('swipe, drag and pinch in a background tab say their events are milliseconds apart; a tap does not', async () => {
  const { auto, win } = makeAuto(
    '<button id="b" data-rect="100,100,80,40">Go</button>' +
    '<div id="card" draggable="true" data-rect="0,0,100,50"></div>' +
    '<div id="zone" data-rect="400,300,200,200"></div>' +
    '<div id="map" data-rect="400,300,300,200"></div>', { setup: throttledTabs });
  assert.equal(win.document.hidden, true);
  const calls = [
    ['tap', { target: '#b' }, false],
    ['swipe', { target: '#map', value: '-80,+0' }, true],
    ['drag', { target: '#card', value: '#zone' }, true],
    ['pinch', { target: '#map', value: 2 }, true]
  ];
  for (const [kind, args, noted] of calls) {
    const r = await auto.invoke(kind, args);
    assert.equal(r.ok, true, `${kind}: ${r.error}`);
    const mine = (r.notes || []).filter((n) => n === FAST_NOTE);
    assert.equal(mine.length, noted ? 1 : 0, `${kind}: ${JSON.stringify(r.notes)}`);
  }
});

test('the same gestures in a visible tab carry no such note, and a hidden gesture does not leak it into the next', async () => {
  const { auto } = makeAuto('<div id="map" data-rect="400,300,300,200"></div>', { setup: (w) => { visible(w); w.MessageChannel = MessageChannel; } });
  const r = await auto.invoke('swipe', { target: '#map', value: '-80,+0' });
  assert.equal((r.notes || []).includes(FAST_NOTE), false);
  const hidden = makeAuto('<div id="map" data-rect="400,300,300,200"></div>', { setup: throttledTabs });
  assert.ok((await hidden.auto.invoke('swipe', { target: '#map', value: '-80,+0' })).notes.includes(FAST_NOTE));
  // the tab comes to the front: the next gesture is paced by timers again and says nothing
  Object.defineProperty(hidden.win.document, 'hidden', { value: false, configurable: true });
  assert.equal((await hidden.auto.invoke('swipe', { target: '#map', value: '+80,+0' })).notes.includes(FAST_NOTE), false);
});

// ---- the element count around a gesture ----------------------------------------------------------------

// A live finding: a standalone tap on a page whose handlers only push to an array reported
// "-1 element nodes (17 -> 16)" once, and 0 on later taps. The gesture code creates no element (no
// overlay, probe or hit-test helper: it only dispatches events and calls elementFromPoint), so a
// count that moves means the page itself changed between the two readings: nodesAtStart is read
// before the gesture and nodesAtEnd after it, and the background reads the count once more after
// its settle window, which is where a loader that removes itself, or any late page mutation,
// lands. These tests pin the part that is ours.
const SEVENTEEN = '<main id="app" data-rect="0,0,400,300">' +
  '<button id="b" data-rect="100,100,80,40">Go</button><div id="card" draggable="true" data-rect="0,0,100,50"></div>' +
  '<div id="zone" data-rect="400,300,200,200"></div><div id="map" data-rect="400,300,300,200"></div>' +
  Array.from({ length: 9 }, (_, i) => `<p id="p${i}"></p>`).join('') + '</main>';        // html, head, body and 14 more

test('a gesture adds and removes no element: the count is the same before and after, on the first call and the next', async () => {
  const calls = [['tap', { target: '#b' }], ['drag', { target: '#card', value: '#zone' }],
                 ['swipe', { target: '#map', value: '-80,+0' }], ['pinch', { target: '#map', value: 2 }]];
  for (const hidden of [true, false]) {
    const { auto, win, doc } = makeAuto(SEVENTEEN, { setup: hidden ? throttledTabs : (w) => { visible(w); w.MessageChannel = MessageChannel; } });
    const handlerSaw = [];
    for (const type of ALL_TYPES) doc.addEventListener(type, () => handlerSaw.push(doc.getElementsByTagName('*').length), true);
    assert.equal(doc.getElementsByTagName('*').length, 17);
    for (const [kind, args] of calls) {
      const first = await auto.invoke(kind, args);
      assert.equal(first.ok, true, `${kind}: ${first.error}`);
      assert.equal(first.nodesAtStart, 17, `${kind} starts from the page as it is`);
      assert.equal(first.nodesAtEnd, 17, `${kind} leaves the page as it was`);
      const again = await auto.invoke(kind, args);
      assert.deepEqual([again.nodesAtStart, again.nodesAtEnd], [17, 17]);
    }
    assert.ok(handlerSaw.length > 0 && handlerSaw.every((n) => n === 17), 'and no event handler saw an element of ours in the page');
    assert.equal(doc.getElementsByTagName('*').length, 17);
    void win;
  }
});

test('an element the page itself removes while a gesture is dispatched shows in the count, so a delta is the page\'s', async () => {
  const { auto, doc } = makeAuto(SEVENTEEN, { setup: throttledTabs });
  doc.getElementById('b').addEventListener('click', () => doc.getElementById('p0').remove(), true);
  const r = await auto.invoke('tap', { target: '#b' });
  assert.equal(r.ok, true);
  assert.deepEqual([r.nodesAtStart, r.nodesAtEnd], [17, 16]);
});
