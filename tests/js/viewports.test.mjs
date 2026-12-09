/*
 * extension-gecko/viewports.js, the shared module behind page_screenshot(viewports=[...]) and
 * Options > Advanced > "Multi-size screenshots".
 *
 * Three parts: the keep-the-viewport-tab setting (default true, only a real false turns it off,
 * the background reader and the options card), the engine-neutral logic (request checks, failure
 * wording, the packing of capture passes, the composition of the one image), and the functions
 * that run INSIDE the harness tab, which are tested against a jsdom window and against stand-in
 * frames, and shown to be self-contained by running their source text with nothing but the
 * page's own globals in scope (they are injected as text on gecko and as a func on chromium).
 *
 * The glue in each background.js is tested in viewports-glue.test.mjs (both trees), the touch
 * script in viewports-touch.test.mjs. Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import '../../extension-gecko/viewports.js';

const V = globalThis.BrowserplugViewports;
const KEY = 'keepViewportTab';
const read = (rel) => fs.readFileSync(new URL('../../' + rel, import.meta.url), 'utf8');

// ---- the setting ----------------------------------------------------------------------------

function fakeApi(initial = {}) {
  const sync = { ...initial };
  const listeners = [];
  const log = { gets: 0, sets: [], removes: [] };
  const state = { failGet: false, failSet: false };
  const api = {
    storage: {
      sync: {
        async get(defaults) {
          log.gets++;
          if (state.failGet) throw new Error('storage unavailable');
          return { ...defaults, ...sync };
        },
        async set(items) {
          if (state.failSet) throw new Error('quota');
          log.sets.push(items);
          for (const [k, v] of Object.entries(items)) {
            const oldValue = sync[k];
            sync[k] = v;
            listeners.forEach((fn) => fn({ [k]: { oldValue, newValue: v } }, 'sync'));
          }
        },
        async remove(key) {
          log.removes.push(key);
          const oldValue = sync[key];
          delete sync[key];
          listeners.forEach((fn) => fn({ [key]: { oldValue } }, 'sync'));
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };
  return { api, sync, listeners, log, state };
}

test('registers on globalThis, with the key in storage.sync', () => {
  assert.ok(V, 'BrowserplugViewports is not registered');
  assert.equal(V.KEEP_KEY, KEY);
  for (const fn of ['createReader', 'init', 'load', 'reset', 'normalizeKeep', 'composeImage', 'planPasses']) {
    assert.equal(typeof V[fn], 'function', fn);
  }
});

test('the viewport tab is kept unless a real false is stored', () => {
  assert.equal(V.normalizeKeep(true), true);
  for (const v of [undefined, null, 'false', 0, '', {}, [], NaN, 'no']) assert.equal(V.normalizeKeep(v), true, String(v));
  assert.equal(V.normalizeKeep(false), false);
});

test('the reader says keep when nothing is stored and reads storage once', async () => {
  const { api, log } = fakeApi();
  const reader = V.createReader(api);
  assert.equal(await reader.get(), true);
  assert.equal(await reader.get(), true);
  assert.equal(log.gets, 1, 'a call does not pay for a storage read each time');
});

test('a change in Options reaches the next call with no reload, in both directions', async () => {
  const { api } = fakeApi();
  const reader = V.createReader(api);
  assert.equal(await reader.get(), true);
  await api.storage.sync.set({ [KEY]: false });
  assert.equal(await reader.get(), false);
  await api.storage.sync.set({ [KEY]: true });
  assert.equal(await reader.get(), true);
  await api.storage.sync.set({ [KEY]: false });
  await api.storage.sync.remove(KEY);          // Reset to defaults
  assert.equal(await reader.get(), true, 'removing the key is the default, keep');
});

test('another key, or another storage area, changes nothing', async () => {
  const { api, listeners } = fakeApi({ [KEY]: false });
  const reader = V.createReader(api);
  assert.equal(await reader.get(), false);
  listeners.forEach((fn) => fn({ [KEY]: { newValue: true } }, 'local'));
  listeners.forEach((fn) => fn({ somethingElse: { newValue: true } }, 'sync'));
  assert.equal(await reader.get(), false, 'a local value of the same name is not this setting');
});

test('a failed read answers the default and is tried again, never cached', async () => {
  const { api, state, log } = fakeApi({ [KEY]: false });
  const reader = V.createReader(api);
  state.failGet = true;
  assert.equal(await reader.get(), true, 'unreadable is the default');
  state.failGet = false;
  assert.equal(await reader.get(), false, 'and the next call reads again');
  assert.equal(log.gets, 2);
});

function card(initial) {
  const dom = new JSDOM('<!DOCTYPE html><body><input type="checkbox" id="keepViewportTab"></body>');
  const f = fakeApi(initial);
  globalThis.document = dom.window.document;
  globalThis.browser = f.api;
  const statuses = [];
  V.init({ showStatus: (message, type) => statuses.push([message, type]) });
  return { ...f, box: dom.window.document.getElementById('keepViewportTab'), statuses };
}
const flip = (box, checked) => { box.checked = checked; box.dispatchEvent(new box.ownerDocument.defaultView.Event('change')); };
const settle = () => new Promise((r) => setTimeout(r, 0));

test('the card is ticked by default, shows what is stored, and saves a change to storage.sync', async () => {
  const c = card();
  await V.load();
  assert.equal(c.box.checked, true, 'on by default');
  flip(c.box, false);
  await settle();
  assert.deepEqual(c.log.sets, [{ [KEY]: false }]);
  assert.match(c.statuses[0][0], /closes after/);
  flip(c.box, true);
  await settle();
  assert.deepEqual(c.log.sets.at(-1), { [KEY]: true });
  assert.match(c.statuses.at(-1)[0], /stays open/);

  const stored = card({ [KEY]: false });
  await V.load();
  assert.equal(stored.box.checked, false);
});

test('a save that fails is reported and puts the box back', async () => {
  const c = card();
  await V.load();
  c.state.failSet = true;
  flip(c.box, false);
  await settle();
  assert.equal(c.box.checked, true, 'the box shows what is stored');
  assert.equal(c.statuses.at(-1)[1], 'error');
  assert.match(c.statuses.at(-1)[0], /not saved: quota/);
});

test('Reset to defaults removes the key, so a fresh read says keep', async () => {
  const c = card({ [KEY]: false });
  await V.reset();
  assert.deepEqual(c.log.removes, [KEY]);
  assert.equal(KEY in c.sync, false);
  assert.equal(await V.createReader(c.api).get(), true);
});

test('the card is wired into the options page and the backgrounds', () => {
  const html = read('extension-gecko/options.html');
  assert.match(html, /id="keepViewportTab"/);
  assert.ok(html.indexOf('src="viewports.js"') > 0 && html.indexOf('src="viewports.js"') < html.indexOf('src="options.js"'),
    'viewports.js must load before options.js');
  const options = read('extension-gecko/options.js');
  for (const call of ['BrowserplugViewports.init({ showStatus })', 'BrowserplugViewports.load()', 'BrowserplugViewports.reset()']) {
    assert.ok(options.includes(call), call);
  }
  assert.ok(JSON.parse(read('extension-gecko/manifest.json')).background.scripts.includes('viewports.js'));
  assert.match(read('extension-chromium/background.js'), /importScripts\([^)]*'viewports\.js'/);
});

// ---- requests, URLs and names ---------------------------------------------------------------

test('viewports become labelled frames, and only touch frames carry a name', () => {
  const frames = V.normalizeViewports([{ w: 375, h: 812, touch: true }, { w: 1280, h: 800 }, { w: '768', h: 1024.4 }]);
  assert.deepEqual(frames.map((f) => [f.index, f.label, f.w, f.h, f.touch, f.name]), [
    [0, 'A', 375, 812, true, 'browserplug-vp:0:touch'],
    [1, 'B', 1280, 800, false, ''],
    [2, 'C', 768, 1024, false, ''],
  ]);
  assert.equal(V.labelFor(9), '10', 'past H the label is a number');
});

test('a size outside the server\'s limits is refused with INVALID_PARAMETER', () => {
  for (const bad of [{ w: 199, h: 800 }, { w: 3841, h: 800 }, { w: 800, h: 199 }, { w: 800, h: 2401 }, { w: 'x', h: 800 }, null]) {
    assert.throws(() => V.normalizeViewports([bad]), (e) => e.code === 'INVALID_PARAMETER', JSON.stringify(bad));
  }
  assert.throws(() => V.normalizeViewports(new Array(9).fill({ w: 300, h: 300 })), (e) => e.code === 'INVALID_PARAMETER');
  assert.throws(() => V.normalizeViewports('375x812'), (e) => e.code === 'INVALID_PARAMETER');
});

test('only an http(s) page can be a source, and the refusal names what it got', () => {
  assert.equal(V.sourceRefusal('https://example.org/a?b#c'), null);
  assert.equal(V.sourceRefusal('http://127.0.0.1:8817/'), null);
  for (const url of ['file:///C:/x.html', 'about:blank', 'chrome://settings', 'moz-extension://abc/popup.html', '', undefined, 'view-source:https://a.b']) {
    const why = V.sourceRefusal(url);
    assert.match(why, /need an http\(s\) page/, String(url));
  }
  assert.match(V.sourceRefusal('file:///C:/x.html?q=1'), /file:\/\/\/C:\/x\.html is not one/);
});

test('the harness starts on a script-free file of the origin, then on the page itself', () => {
  assert.deepEqual(V.seedUrls('https://example.org:8443/app/page?x=1#top'),
    ['https://example.org:8443/robots.txt', 'https://example.org:8443/app/page?x=1']);
  assert.deepEqual(V.seedUrls('about:blank'), []);
  assert.equal(V.originOf('not a url'), null);
});

test('the touch script is matched by host, with no port', () => {
  assert.equal(V.touchPattern('http://127.0.0.1:8817'), 'http://127.0.0.1/*');
  assert.equal(V.touchPattern('https://shop.example.org'), 'https://shop.example.org/*');
});

test('a frame that cannot be shown says why: framing refused, off-origin, or too slow', () => {
  assert.match(V.frameFailure({ state: 'unreachable', error: 'NS_ERROR_XFO_VIOLATION' }), /refuses to be shown in a frame.*NS_ERROR_XFO_VIOLATION/);
  assert.match(V.frameFailure({ state: 'unreachable', error: 'NS_ERROR_CSP_FRAME_ANCESTOR_VIOLATION' }), /frame-ancestors/);
  assert.match(V.frameFailure({ state: 'unreachable', error: 'net::ERR_BLOCKED_BY_RESPONSE' }), /refuses to be shown/);
  // the holder's own policy is not the framed server's refusal
  const csp = V.frameFailure({ state: 'unreachable', error: 'net::ERR_BLOCKED_BY_CSP' });
  assert.match(csp, /Content-Security-Policy of the document that holds the frames \(frame-src or default-src\) forbids loading them \[net::ERR_BLOCKED_BY_CSP\]/);
  assert.doesNotMatch(csp, /refuses to be shown/);
  assert.match(V.frameFailure({ state: 'unreachable', url: 'http://localhost:8818/ok.html', origin: 'http://127.0.0.1:8818' }),
    /navigated to another origin \(http:\/\/localhost:8818\/ok\.html\)/);
  assert.match(V.frameFailure({ state: 'unreachable' }), /cannot be read from the harness/);
  assert.match(V.frameFailure({ state: 'unreachable', error: 'NS_ERROR_NET_RESET', url: 'http://a.b/' }), /failed to load: NS_ERROR_NET_RESET/);
  assert.match(V.frameFailure({ state: 'loading', waitedMs: 15000 }), /did not finish loading within 15 s/);
});

const WANT = { index: 1, label: 'B', w: 768, h: 1024, touch: false };

test('a ready frame reports its measured viewport and content height', () => {
  const r = V.frameReport(WANT, { state: 'ready', frameId: 7, url: 'http://a.b/', viewport: { w: 768, h: 1024, dpr: 1.25 }, contentHeight: 2442 });
  assert.deepEqual(r, { index: 1, label: 'B', w: 768, h: 1024, touch: false, frameId: 7, url: 'http://a.b/', ok: true,
    viewport: { w: 768, h: 1024, dpr: 1.25 }, contentHeight: 2442 });
});

test('a failed frame keeps its size, has no height, and carries the reason', () => {
  const r = V.frameReport(WANT, { state: 'unreachable', frameId: 9 }, { error: 'NS_ERROR_XFO_VIOLATION', url: 'http://a.b/x' });
  assert.equal(r.ok, false);
  assert.equal(r.frameId, 9);
  assert.equal(r.contentHeight, 0);
  assert.deepEqual(r.viewport, { w: 768, h: 1024, dpr: 1 });
  assert.match(r.error, /X-Frame-Options/);
  assert.equal(V.frameReport(WANT, undefined, {}).ok, false, 'a missing iframe is a failure');
});

test('a page whose load event never came is shot as it stands, with a warning, once it is painted', () => {
  const seen = { state: 'loading', readyState: 'interactive', url: 'http://a.b/', viewport: { w: 768, h: 1024, dpr: 1 }, contentHeight: 900 };
  const r = V.frameReport(WANT, seen, { waitedMs: 15000 });
  assert.equal(r.ok, true);
  assert.match(r.warning, /had not fired its load event after 15 s/);
  assert.equal(V.frameReport(WANT, { state: 'loading', readyState: 'interactive', url: 'about:blank' }, {}).ok, false,
    'a navigation that never committed is not a page');
  assert.equal(V.frameReport(WANT, { state: 'loading', readyState: 'loading', url: 'http://a.b/' }, {}).ok, false);
});

test('within answers with the promise, or a VIEWPORT_STALLED error on the background clock', async () => {
  assert.equal(await V.within(Promise.resolve(5), 1000, 'x'), 5);
  await assert.rejects(V.within(new Promise(() => {}), 20, 'the probe'),
    (e) => e.code === 'VIEWPORT_STALLED' && /the probe did not answer within 0 s/.test(e.message));
  await assert.rejects(V.within(Promise.reject(new Error('boom')), 1000, 'x'), /boom/);
});

// ---- packing and staging --------------------------------------------------------------------

test('splitRegion cuts a rectangle into blocks that tile it exactly', () => {
  for (const [w, h, mw, mh] of [[100, 100, 200, 200], [500, 300, 200, 200], [1459, 999, 700, 400], [1, 1, 5, 5]]) {
    const blocks = V.splitRegion(w, h, mw, mh);
    let area = 0;
    for (const b of blocks) {
      assert.ok(b.ow >= 1 && b.oh >= 1 && b.ow <= mw && b.oh <= mh, JSON.stringify(b));
      assert.ok(b.ox >= 0 && b.oy >= 0 && b.ox + b.ow <= w && b.oy + b.oh <= h);
      area += b.ow * b.oh;
    }
    assert.equal(area, w * h, 'the blocks cover the rectangle once');
  }
  assert.equal(V.splitRegion(100, 100, 200, 200).length, 1);
  assert.equal(V.splitRegion(500, 300, 200, 200).length, 6);
});

const block = (key, w, h) => ({ key, w, h });

test('planPasses puts blocks side by side in one pass while they fit', () => {
  const passes = V.planPasses([block(0, 225, 487), block(1, 460, 614), block(2, 768, 480)], 1459, 999);
  assert.equal(passes.length, 1);
  assert.deepEqual(passes[0].map((it) => it.block.key).sort(), [0, 1, 2]);
  for (const it of passes[0]) {
    assert.ok(it.x + it.block.w <= 1459 && it.y + it.block.h <= 999, 'inside the viewport');
  }
});

test('planPasses never puts one frame in two places of the same pass', () => {
  const passes = V.planPasses([block(0, 100, 100), block(0, 100, 100), block(1, 100, 100), block(0, 100, 100)], 1000, 1000);
  assert.equal(passes.length, 3, 'three blocks of frame 0 need three passes');
  for (const pass of passes) {
    const keys = pass.map((it) => it.block.key);
    assert.equal(new Set(keys).size, keys.length);
  }
  assert.equal(passes.flat().length, 4, 'every block is placed');
});

test('planPasses opens a new pass when the viewport is full, and does not overlap blocks', () => {
  const blocks = Array.from({ length: 8 }, (_, i) => block(i, 400, 300));
  const passes = V.planPasses(blocks, 1000, 700);
  assert.equal(passes.flat().length, 8);
  for (const pass of passes) {
    for (let i = 0; i < pass.length; i++) {
      for (let j = i + 1; j < pass.length; j++) {
        const a = pass[i], b = pass[j];
        const apart = a.x + a.block.w <= b.x || b.x + b.block.w <= a.x || a.y + a.block.h <= b.y || b.y + b.block.h <= a.y;
        assert.ok(apart, 'blocks overlap');
      }
      assert.ok(pass[i].x + pass[i].block.w <= 1000 && pass[i].y + pass[i].block.h <= 700);
    }
  }
  assert.deepEqual(V.planPasses(blocks, 1000, 700).map((p) => p.map((it) => [it.x, it.y])),
    passes.map((p) => p.map((it) => [it.x, it.y])), 'deterministic');
});

test('planPasses refuses a block bigger than the viewport instead of dropping it', () => {
  assert.throws(() => V.planPasses([block(0, 2000, 100)], 1000, 1000), /does not fit/);
  assert.throws(() => V.planPasses([block(0, 100, 2000)], 1000, 1000), /does not fit/);
});

test('a staged frame keeps its layout size, is scaled from its corner and clipped to the block', () => {
  const css = V.stageStyle({ w: 375, h: 812 }, { fx: 0, fy: 100, fw: 375, fh: 400 }, 50, 20, 2, 0.25);
  assert.match(css, /position:fixed/);
  assert.match(css, /width:375px;height:812px/, 'media queries still see the requested size');
  assert.match(css, /transform-origin:0 0;transform:scale\(0\.25\)/);
  // left = px/dpr - fx*k = 25; top = py/dpr - fy*k = 10 - 25 = -15
  assert.match(css, /left:25px;top:-15px/);
  assert.match(css, /clip-path:inset\(100px 0px 312px 0px\)/);
  assert.match(css, /visibility:visible/);
});

// ---- composing the one image ----------------------------------------------------------------

function fakeCanvasApi() {
  const calls = [];
  const ctx = {
    fillRect: (...a) => calls.push(['fillRect', ...a, ctx.fillStyle]),
    fillText: (...a) => calls.push(['fillText', ...a]),
    drawImage: (...a) => calls.push(['drawImage', ...a.slice(1)]),
    save: () => calls.push(['save']), restore: () => calls.push(['restore']), beginPath: () => {},
    rect: (...a) => calls.push(['rect', ...a]), clip: () => calls.push(['clip']),
    measureText: (t) => ({ width: t.length * 6 }),
    set font(v) {}, set textBaseline(v) {},
  };
  const out = { calls, ctx, made: null, encoded: null };
  out.api = {
    create: (w, h) => { out.made = [w, h]; return { canvas: { w, h }, ctx }; },
    toDataUrl: async (canvas, mime, quality) => { out.encoded = [mime, quality]; return 'data:' + mime + ';base64,AAA'; },
  };
  return out;
}

const LAYOUT = {
  scale: 0.5, width: 400, height: 300,
  tiles: [
    { index: 0, caption: { x: 0, y: 0, w: 188, h: 18, text: 'A 375x812' },
      segments: [{ srcY: 0, srcH: 600, dstX: 0, dstY: 18, dstW: 188, dstH: 300 }, { srcY: 600, srcH: 600, dstX: 190, dstY: 18, dstW: 188, dstH: 300 }] },
    { index: 1, caption: { x: 0, y: 330, w: 60, h: 18, text: 'B 768x1024 touch with a long caption' },
      segments: [{ srcY: 0, srcH: 100, dstX: 0, dstY: 348, dstW: 50, dstH: 50 }] },
  ],
};
const image = { id: 'bitmap' };
const part = (over = {}) => ({ image, sx: 0, sy: 0, sw: 188, sh: 300, dx: 0, dy: 0, dw: 188, dh: 300, ...over });

test('composeImage draws each captured piece into its segment and encodes png by default', async () => {
  const f = fakeCanvasApi();
  const url = await V.composeImage(LAYOUT, { '0:0': { parts: [part()] }, '0:1': { parts: [part()] }, '1:0': { parts: [part({ dw: 50, dh: 50 })] } }, f.api);
  assert.equal(url, 'data:image/png;base64,AAA');
  assert.deepEqual(f.made, [400, 300]);
  assert.deepEqual(f.encoded, ['image/png', undefined]);
  const draws = f.calls.filter((c) => c[0] === 'drawImage');
  assert.deepEqual(draws[0], ['drawImage', 0, 0, 188, 300, 0, 18, 188, 300]);
  assert.deepEqual(draws[1], ['drawImage', 0, 0, 188, 300, 190, 18, 188, 300], 'the second column sits at its own dstX');
  assert.equal(draws.length, 3);
});

test('a split tile gets a seam marker between its columns, and none before the first', async () => {
  const f = fakeCanvasApi();
  await V.composeImage(LAYOUT, { '0:0': { parts: [part()] }, '0:1': { parts: [part()] } }, f.api);
  const seams = f.calls.filter((c) => c[0] === 'fillRect' && c[5] === '#e11d48');
  assert.deepEqual(seams.map((c) => c.slice(1, 5)), [[188, 18, 2, 300]], 'one seam, in the 2 px gap before column two');
});

test('a segment that could not be captured shows the reason in the picture', async () => {
  const f = fakeCanvasApi();
  await V.composeImage(LAYOUT, { '0:0': { parts: [part()] }, '0:1': { error: 'the page did not finish loading' } }, f.api);
  const texts = f.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(texts.some((t) => /did not finish loading/.test(t) || t.endsWith('\u2026')), texts.join(' | '));
  const grey = f.calls.filter((c) => c[0] === 'fillRect' && c[5] === '#e9d5d5');
  assert.equal(grey.length, 2, 'one missing segment, one never captured (1:0 has no piece)');
});

test('a slice that could not be taken is a grey block with its reason, in its own place', async () => {
  const f = fakeCanvasApi();
  await V.composeImage(LAYOUT, {
    '0:0': { parts: [part({ dh: 100 })], holes: [{ dx: 0, dy: 100, dw: 188, dh: 200, error: 'capture failed' }] },
    '0:1': { parts: [], holes: [{ dx: 0, dy: 0, dw: 188, dh: 300, error: 'ran out of time' }] },
  }, f.api);
  const grey = f.calls.filter((c) => c[0] === 'fillRect' && c[5] === '#e9d5d5').map((c) => c.slice(1, 5));
  assert.deepEqual(grey, [[0, 118, 188, 200], [190, 18, 188, 300], [0, 348, 50, 50]], 'the two holes, then the segment nobody tried');
  const texts = f.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(texts.includes('capture failed') && texts.includes('ran out of time'));
  assert.equal(f.calls.filter((c) => c[0] === 'drawImage').length, 1, 'the slice that was taken is drawn');
});

test('a caption is drawn as the server gave it, and clipped to its strip', async () => {
  const f = fakeCanvasApi();
  await V.composeImage(LAYOUT, {}, f.api);
  const long = LAYOUT.tiles[1].caption;               // 60 px wide, with a caption far longer than that
  const at = f.calls.findIndex((c) => c[0] === 'fillText' && c[1] === long.text);
  assert.ok(at > 0, 'the text is there whole, not shortened by the extension');
  assert.deepEqual(f.calls[at], ['fillText', long.text, long.x + 4, long.y + long.h / 2]);
  // the clip to the strip is set before the text and undone after it
  const before = f.calls.slice(0, at);
  assert.deepEqual(before.filter((c) => c[0] === 'rect').at(-1), ['rect', long.x, long.y, long.w, long.h]);
  assert.deepEqual(before.filter((c) => ['save', 'clip', 'restore'].includes(c[0])).slice(-2).map((c) => c[0]), ['save', 'clip']);
  assert.equal(f.calls[at + 1][0], 'restore');
  assert.ok(f.calls.some((c) => c[0] === 'fillText' && c[1] === 'A 375x812'), 'a short caption is whole as well');
});

test('jpeg output passes the quality as a fraction', async () => {
  const f = fakeCanvasApi();
  await V.composeImage(LAYOUT, {}, f.api, { format: 'jpeg', quality: 80 });
  assert.deepEqual(f.encoded, ['image/jpeg', 0.8]);
});

test('checkLayout accepts the server\'s layout and names what is wrong with a bad one', () => {
  assert.equal(V.checkLayout(LAYOUT), LAYOUT);
  const bad = (mutate) => { const l = JSON.parse(JSON.stringify(LAYOUT)); mutate(l); return l; };
  const refused = [
    [null, /no tiles/], [{ tiles: [] }, /no tiles/],
    [bad((l) => { l.scale = 0; }), /scale/], [bad((l) => { l.scale = 1.5; }), /scale/],
    [bad((l) => { l.width = 0; }), /image size/], [bad((l) => { l.height = 9000; }), /image size/],
    [bad((l) => { l.tiles[0].segments = []; }), /no segments/],
    [bad((l) => { l.tiles[0].segments[0].srcY = -1; }), /srcY/],
    [bad((l) => { l.tiles[0].segments[0].dstW = 0; }), /empty/],
    [bad((l) => { l.tiles[0].segments[0].dstH = 'x'; }), /dstH/],
  ];
  for (const [layout, re] of refused) {
    assert.throws(() => V.checkLayout(layout), (e) => e.code === 'INVALID_PARAMETER' && re.test(e.message), String(re));
  }
});

// ---- slices of a segment ----------------------------------------------------------------------

const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/viewports-layouts.json', import.meta.url), 'utf8'));

test('a segment no taller than its frame is one slice, as before', () => {
  assert.deepEqual(V.sliceSegment({ srcY: 812, srcH: 812, dstX: 0, dstY: 18, dstW: 187, dstH: 406 }, 812),
    [{ srcY: 812, srcH: 812, dy: 0, dh: 406 }]);
  assert.equal(V.sliceSegment({ srcY: 0, srcH: 300, dstX: 0, dstY: 0, dstW: 10, dstH: 150 }, 812).length, 1, 'a short page too');
});

test('a segment of 2500 rows in a frame of 812 is four slices, the last one short', () => {
  const slices = V.sliceSegment({ srcY: 2500, srcH: 2500, dstX: 0, dstY: 18, dstW: 208, dstH: 1389 }, 812);
  assert.deepEqual(slices.map((s) => [s.srcY, s.srcH]), [[2500, 812], [3312, 812], [4124, 812], [4936, 64]]);
  assert.deepEqual(slices.map((s) => [s.dy, s.dh]), [[0, 451], [451, 451], [902, 451], [1353, 36]]);
  assert.equal(slices.at(-1).dy + slices.at(-1).dh, 1389, 'the last slice ends exactly at the end of the destination');
});

test('a slice under one output pixel tall is left out, so the slices never draw past the end of the segment', () => {
  // 813 rows at a tenth of the scale: the last slice is one source row, which is 0.1 of a pixel
  const seg = { srcY: 0, srcH: 813, dstX: 0, dstY: 0, dstW: 100, dstH: 81 };
  const slices = V.sliceSegment(seg, 812);
  assert.deepEqual(slices.map((s) => [s.srcY, s.srcH]), [[0, 812]], 'the invisible sliver is not taken');
  const drawn = slices.reduce((sum, s) => sum + s.dh, 0);
  assert.equal(drawn, 81, 'and the rest fills the rectangle exactly, not one pixel more');
  for (const s of slices) assert.ok(s.dh >= 1 && s.dy + s.dh <= seg.dstH);
});

for (const c of FIXTURE.cases) {
  test(`the planner's layout "${c.name}" is covered by slices: every source row once, every destination pixel once, one scale`, () => {
    const frameOf = (index) => ({ ok: true, ...c.frames.find((f) => f.index === index) });
    const { jobs, errors } = V.captureJobs(c.layout, frameOf);
    assert.deepEqual(errors, {});
    for (const tile of c.layout.tiles) {
      const frame = c.frames.find((f) => f.index === tile.index);
      tile.segments.forEach((seg, j) => {
        const mine = jobs.filter((job) => job.key === `${tile.index}:${j}`).map((job) => job.slice);
        assert.ok(mine.length >= 1);
        // source rows: contiguous from the segment's first to its last, no slice taller than a frame
        assert.equal(mine[0].srcY, seg.srcY);
        mine.forEach((s, i) => {
          if (i) assert.equal(s.srcY, mine[i - 1].srcY + mine[i - 1].srcH, 'no row missing or twice');
          assert.ok(s.srcH >= 1 && s.srcH <= frame.h);
        });
        assert.equal(mine.at(-1).srcY + mine.at(-1).srcH, seg.srcY + seg.srcH);
        // destination: contiguous down the segment's rectangle
        assert.equal(mine[0].dy, 0);
        mine.forEach((s, i) => { if (i) assert.equal(s.dy, mine[i - 1].dy + mine[i - 1].dh); });
        assert.equal(mine.at(-1).dy + mine.at(-1).dh, seg.dstH);
        // one scale: no slice is stretched by more than the rounding of a pixel
        for (const s of mine) assert.ok(Math.abs(s.dh - s.srcH * c.layout.scale) <= 1.5, `${s.srcH} rows drawn ${s.dh} px at ${c.layout.scale}`);
      });
    }
  });
}

test('rounds hold one slice per frame, in the order a frame is scrolled through', () => {
  const c = FIXTURE.cases[0];
  const { jobs } = V.captureJobs(c.layout, (index) => ({ ok: true, ...c.frames.find((f) => f.index === index) }));
  const rounds = V.groupRounds(jobs);
  assert.equal(rounds.flat().length, jobs.length, 'every slice is in some round');
  for (const round of rounds) {
    const frames = round.map((job) => job.frame.index);
    assert.equal(new Set(frames).size, frames.length, 'a frame has one scroll position per round');
  }
  const ofA = rounds.flatMap((round) => round.filter((job) => job.frame.index === 0)).map((job) => job.slice.srcY);
  assert.deepEqual(ofA, jobs.filter((j) => j.frame.index === 0).map((j) => j.slice.srcY), 'in the layout order');
  assert.deepEqual(V.groupRounds([]), []);
});

test('a frame that did not load, or does not exist, has its segments reported and no slices', () => {
  const layout = FIXTURE.cases[0].layout;
  const frameOf = (index) => (index === 0 ? { ok: false, error: 'refused', h: 812 } : undefined);
  const { jobs, errors } = V.captureJobs(layout, frameOf);
  assert.deepEqual(jobs, []);
  assert.deepEqual(errors, { '0:0': { error: 'refused' }, '0:1': { error: 'refused' }, '1:0': { error: 'no such viewport' } });
});

// ---- mirroring and hints --------------------------------------------------------------------

test('mirroring runs in the usable frames in list order and reports the others', () => {
  const frames = [
    { index: 0, label: 'A', w: 375, h: 812, touch: true, ok: true, frameId: 11 },
    { index: 1, label: 'B', w: 768, h: 1024, ok: false, frameId: 12, error: 'refused' },
    { index: 2, label: 'C', w: 1280, h: 800, ok: true, frameId: 13 },
    { index: 3, label: 'D', w: 300, h: 300, ok: true },
  ];
  const plan = V.mirrorPlan(frames);
  assert.deepEqual(plan.run.map((r) => r.label), ['A', 'C']);
  assert.deepEqual(plan.run.map((r) => r.touch), [true, false], 'a row says whether its frame is a touch frame');
  assert.deepEqual(plan.run.map((r) => r.touchApplied), [false, false], 'and whether the fake is verified: every row says, a plain frame false');
  const verified = V.mirrorPlan([{ index: 0, label: 'A', w: 375, h: 812, touch: true, touchApplied: true, ok: true, frameId: 11 },
                                 { index: 1, label: 'B', w: 1, h: 1, touchApplied: true, ok: true, frameId: 12 }]);
  assert.deepEqual(verified.run.map((r) => [r.label, r.touch, r.touchApplied]), [['A', true, true], ['B', false, false]],
    'only a touch frame can be a verified one');
  assert.ok(plan.skipped.every((r) => r.touchApplied === false), 'the skipped rows say it too');
  assert.deepEqual(plan.skipped.map((r) => [r.label, r.error]), [['B', 'refused'], ['D', 'the frame is not available']]);
  assert.deepEqual(V.mirrorPlan(undefined), { run: [], skipped: [] });
});

test('the hint for a harness tab lists the frame ids, and is empty when no frame is usable', () => {
  assert.equal(V.frameHint([
    { label: 'A', w: 375, h: 812, ok: true, frameId: 11 }, { label: 'B', w: 768, h: 1024, ok: false, frameId: 12 },
  ]), 'viewport frames: A 375x812 frame_id 11');
  assert.equal(V.frameHint([]), '');
  assert.equal(V.frameHint(undefined), '');
});

// ---- what runs inside the harness tab -------------------------------------------------------

// A page where the functions run: jsdom for the document, with the globals they use.
function pageWith(html, url = 'http://127.0.0.1:8817/robots.txt') {
  const dom = new JSDOM(html || '<!DOCTYPE html><body>User-agent: *</body>', { url });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  return dom;
}

const CFG = {
  origin: 'http://127.0.0.1:8817',
  sourceUrl: 'http://127.0.0.1:8817/app?q="a"&b=<1>',
  frames: V.normalizeViewports([{ w: 375, h: 812, touch: true }, { w: 768, h: 1024 }]),
};

test('the installer replaces the document with one iframe per size, exactly that big', () => {
  const dom = pageWith();
  const r = V.page.installShell(CFG);
  assert.deepEqual(r, { ok: true, count: 2, swept: false, compat: 'CSS1Compat' });
  const frames = [...dom.window.document.querySelectorAll('iframe[data-browserplug-vp]')];
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map((f) => [f.style.width, f.style.height]), [['375px', '812px'], ['768px', '1024px']]);
  assert.deepEqual(frames.map((f) => f.getAttribute('data-browserplug-vp')), ['0', '1']);
});

test('only the touch frame is named, and the page URL reaches src whole', () => {
  const dom = pageWith();
  V.page.installShell(CFG);
  const frames = [...dom.window.document.querySelectorAll('iframe')];
  assert.equal(frames[0].getAttribute('name'), 'browserplug-vp:0:touch');
  assert.equal(frames[1].hasAttribute('name'), false, 'a plain frame is nameless, so a page cannot see the harness');
  for (const f of frames) assert.equal(f.getAttribute('src'), CFG.sourceUrl, 'quotes, ampersands and angle brackets survive');
  assert.ok(dom.window.document.getElementById('bp-stage'));
  assert.match(dom.window.document.body.textContent, /A 375x812 touch/);
});

test('the installer refuses a tab that is not on the origin, and touches nothing', () => {
  const dom = pageWith('<!DOCTYPE html><body>other</body>', 'https://elsewhere.example/page');
  const r = V.page.installShell(CFG);
  assert.equal(r.ok, false);
  assert.match(r.reason, /https:\/\/elsewhere\.example, not http:\/\/127\.0\.0\.1:8817/);
  assert.equal(dom.window.document.querySelectorAll('iframe').length, 0);
});

test('a seed page that runs scripts gets its timers and animation callbacks stopped', () => {
  const dom = pageWith('<!DOCTYPE html><body><script>1</script>seed</body>');
  const w = dom.window;
  const cleared = [];
  let next = 40;
  w.setTimeout = () => ++next;
  w.clearTimeout = (id) => cleared.push(['t', id]);
  w.clearInterval = (id) => cleared.push(['i', id]);
  w.requestAnimationFrame = () => 7;
  w.cancelAnimationFrame = (id) => cleared.push(['r', id]);
  const r = V.page.installShell(CFG);
  assert.equal(r.swept, true);
  assert.ok(cleared.some((c) => c[0] === 't' && c[1] === 41) && cleared.some((c) => c[0] === 'i' && c[1] === 1));
  assert.ok(cleared.some((c) => c[0] === 'r' && c[1] === 7));
  assert.equal(w.document.querySelectorAll('iframe').length, 2, 'and the shell is still built');
});

test('document.open failing is reported, not thrown', () => {
  const dom = pageWith();
  dom.window.document.open = () => { throw new Error('SecurityError'); };
  const r = V.page.installShell(CFG);
  assert.equal(r.ok, false);
  assert.match(r.reason, /document\.open failed: SecurityError/);
});

// Stand-in iframes: jsdom does not load frames, so the probes read these.
function fakeFrame(index, props = {}) {
  const win = {
    location: { href: props.href || 'http://a.b/' }, innerWidth: props.w || 375, innerHeight: props.h || 812,
    devicePixelRatio: props.dpr || 1.25, scrollY: 0, scrollX: 0,
    scrollTo(a, b) { const y = typeof a === 'object' ? a.top : b; this.scrollY = Math.min(y, props.maxScroll ?? 1e9); },
    wrappedJSObject: props.page,
    navigator: props.navigator,
  };
  const doc = { readyState: props.readyState || 'complete', documentElement: { scrollHeight: props.sh ?? 2442 }, body: { scrollHeight: props.bsh ?? 100 },
                fonts: props.fonts, images: props.images || [], querySelectorAll: () => props.lazy || [] };
  return {
    getAttribute: (n) => (n === 'data-browserplug-vp' ? String(index) : null),
    contentWindow: props.cross ? null : win, contentDocument: props.cross ? null : doc,
    getBoundingClientRect: () => ({ left: 16, top: 16 + index * 900, width: win.innerWidth, height: win.innerHeight }),
    win, doc,
  };
}
function withFrames(frames, extra = {}) {
  globalThis.window = { scrollX: 0, scrollY: 0, scrollTo() {}, devicePixelRatio: 1.25, innerWidth: 1167, innerHeight: 799, ...extra.window };
  globalThis.document = {
    querySelectorAll: () => frames,
    getElementById: (id) => (id === 'bp-stage' && extra.shell !== false ? stage : null),
    body: { getBoundingClientRect: () => ({ height: extra.laid === false ? 0 : 3000 }) },
    documentElement: { style: {}, clientWidth: 1167, clientHeight: 799 },
  };
  const stage = { style: {}, getAttribute: (n) => (n === 'data-bp-token' ? (extra.token === undefined ? 'tok' : extra.token) : null) };
  return { stage };
}
test('the probe reports each frame: ready with its size and page height, loading, or unreachable', () => {
  withFrames([
    fakeFrame(0, { w: 375, h: 812 }),
    fakeFrame(1, { href: 'about:blank', readyState: 'complete' }),
    fakeFrame(2, { cross: true }),
    fakeFrame(3, { readyState: 'interactive' }),
  ]);
  const probe = V.page.probeFrames();
  assert.equal(probe.shell, true);
  assert.equal(probe.token, 'tok', 'the token the shell was built with, which is how the tab is known as ours');
  assert.equal(probe.laid, true);
  const [a, b, c, d] = probe.frames;
  assert.deepEqual(a, { index: 0, state: 'ready', url: 'http://a.b/', readyState: 'complete',
    viewport: { w: 375, h: 812, dpr: 1.25 }, contentHeight: 2442 });
  assert.equal(b.state, 'loading', 'the initial about:blank document is not the page');
  assert.equal(c.state, 'unreachable');
  assert.equal(d.state, 'loading');
  assert.equal(d.readyState, 'interactive');
});

test('the probe reads frame ids where the browser has the API, and says when the shell is gone', () => {
  withFrames([fakeFrame(0), fakeFrame(1)]);
  globalThis.browser = { runtime: { getFrameId: (el) => (el.getAttribute('data-browserplug-vp') === '0' ? 4294967299 : -1) } };
  try {
    const p = V.page.probeFrames();
    assert.equal(p.frames[0].frameId, 4294967299);
    assert.equal('frameId' in p.frames[1], false, 'an unknown id (-1) is left out');
  } finally { delete globalThis.browser; }
  withFrames([], { shell: false, laid: false });
  assert.deepEqual(V.page.probeFrames(), { shell: false, token: null, laid: false, frames: [] });
});

test('scrolling reports where each frame really ended up and where it sits in the shell', () => {
  const frames = [fakeFrame(0, { maxScroll: 1000 }), fakeFrame(1)];
  withFrames(frames);
  const out = V.page.scrollFrames([{ index: 0, y: 1500 }, { index: 1, y: 300 }, { index: 5, y: 0 }]);
  assert.equal(out[0].scrollY, 1000, 'a scroll past the end is clamped, and the answer says so');
  assert.deepEqual(out[0].rect, { x: 16, y: 16, w: 375, h: 812 });
  assert.equal(out[1].scrollY, 300);
  assert.deepEqual(out[2], { index: 5, missing: true });
});

test('staging puts the frames where the pass wants them and hides the rest; unstaging restores', () => {
  const frames = [fakeFrame(0), fakeFrame(1)];
  for (const f of frames) f.style = {};
  const { stage } = withFrames(frames);
  const info = V.page.stage({ items: [{ index: 1, css: 'position:fixed;left:1px' }] });
  assert.deepEqual(info, { cw: 1167, ch: 799, dpr: 1.25 });
  assert.equal(frames[1].style.cssText, 'position:fixed;left:1px');
  assert.equal(frames[0].style.visibility, 'hidden');
  assert.equal(stage.style.visibility, 'hidden');
  assert.equal(document.documentElement.style.overflow, 'hidden');
  assert.equal(V.page.unstage({ sizes: { 0: { w: 375, h: 812 }, 1: { w: 768, h: 1024 } } }), true);
  assert.equal(frames[0].style.cssText, 'width:375px;height:812px');
  assert.equal(frames[1].style.cssText, 'width:768px;height:1024px');
  assert.equal(stage.style.visibility, '');
  assert.equal(document.documentElement.style.overflow, '');
});

test('a staging or unstaging call that names another build of the shell touches nothing', () => {
  const frames = [fakeFrame(0), fakeFrame(1)];
  for (const f of frames) f.style = {};
  const { stage } = withFrames(frames);
  stage.getAttribute = (name) => (name === 'data-bp-gen' ? '7' : null);       // the shell now in the tab is build 7
  assert.deepEqual(V.page.stage({ gen: 6, items: [{ index: 0, css: 'position:fixed' }] }), { stale: true });
  assert.equal(frames[0].style.cssText, undefined, 'no frame was moved');
  assert.equal(stage.style.visibility, undefined);
  assert.equal(V.page.unstage({ gen: 6, sizes: {} }), false);
  assert.equal(frames[0].style.cssText, undefined, 'and none was reset');
  assert.deepEqual(V.page.stage({ gen: 7, items: [] }), { cw: 1167, ch: 799, dpr: 1.25 }, 'the build it was made for');
  assert.equal(V.page.unstage({ gen: 7, sizes: {} }), true);
});

test('the shell carries the number of its build', () => {
  const dom = pageWith();
  V.page.installShell({ ...CFG, gen: 3 });
  assert.equal(dom.window.document.getElementById('bp-stage').getAttribute('data-bp-gen'), '3');
});

test('the shell carries the token it was built with, escaped, and an empty one without a token', () => {
  const dom = pageWith();
  V.page.installShell({ ...CFG, token: 'a1b2c3' });
  assert.equal(dom.window.document.getElementById('bp-stage').getAttribute('data-bp-token'), 'a1b2c3');
  const odd = pageWith();
  V.page.installShell({ ...CFG, token: '"><b>' });
  const stage = odd.window.document.getElementById('bp-stage');
  assert.equal(stage.getAttribute('data-bp-token'), '"><b>', 'a quote in it does not break out of the attribute');
  assert.equal(odd.window.document.querySelectorAll('b').length, 0);
  const none = pageWith();
  V.page.installShell(CFG);
  assert.equal(none.window.document.getElementById('bp-stage').getAttribute('data-bp-token'), '');
});

test('the animation-frame probe answers true when a frame comes, false when the browser has none', async () => {
  globalThis.window = { requestAnimationFrame: (fn) => setTimeout(fn, 0) };
  assert.deepEqual(await V.page.measureRaf(), { raf: true });
  globalThis.window = {};
  assert.deepEqual(await V.page.measureRaf(), { raf: false });
  globalThis.window = { requestAnimationFrame: () => {} };       // a hidden tab: the callback never runs
  const winner = await Promise.race([V.page.measureRaf(), new Promise((r) => setTimeout(() => r('still waiting'), 30))]);
  assert.equal(winner, 'still waiting', 'it is the caller\'s clock that ends the wait');
});

test('the touch check reads the frame the way the page does, through the waiver on gecko', () => {
  const faked = { navigator: { maxTouchPoints: 5 }, ontouchstart: null };
  const frames = [
    fakeFrame(0, { page: faked }),                                         // gecko, faked
    fakeFrame(1, { page: { navigator: { maxTouchPoints: 0 } } }),          // gecko, not faked
    fakeFrame(2, { navigator: { maxTouchPoints: 0 } }),                    // no waiver: plain window
  ];
  frames[2].win.ontouchstart = null;
  withFrames(frames);
  assert.deepEqual(V.page.checkTouch([0, 1, 2]), [{ index: 0, ok: true }, { index: 1, ok: false }, { index: 2, ok: false }]);
  assert.deepEqual(V.page.checkTouch([1]), [{ index: 1, ok: false }], 'only the asked frames');
});

test('reloading sets the same src again on the named frames only', () => {
  const calls = [];
  const frames = [0, 1, 2].map((i) => ({ ...fakeFrame(i), setAttribute: (n, v) => calls.push([i, n, v]), getAttribute: (n) => (n === 'data-browserplug-vp' ? String(i) : 'http://a.b/p') }));
  withFrames(frames);
  V.page.reloadFrames([0, 2]);
  assert.deepEqual(calls, [[0, 'src', 'http://a.b/p'], [2, 'src', 'http://a.b/p']]);
});

test('settling switches pending lazy images to eager (the visible ones, or all) and waits for fonts', async () => {
  const lazyNear = { complete: false, naturalWidth: 0, loading: 'lazy', getBoundingClientRect: () => ({ top: 100, bottom: 200 }) };
  const lazyFar = { complete: false, naturalWidth: 0, loading: 'lazy', getBoundingClientRect: () => ({ top: 5000, bottom: 5100 }) };
  const lazyDone = { complete: true, naturalWidth: 10, loading: 'lazy', getBoundingClientRect: () => ({ top: 5000, bottom: 5100 }) };
  let fontsAwaited = 0;
  const fonts = { ready: Promise.resolve().then(() => { fontsAwaited++; }) };
  const make = () => withFrames([fakeFrame(0, { lazy: [lazyNear, lazyFar, lazyDone], fonts })]);
  make();
  const r = await V.page.settleFrames({ capMs: 200, mode: 'view' });
  assert.equal(r.settled, true);
  assert.equal(lazyNear.loading, 'eager');
  assert.equal(lazyFar.loading, 'lazy', 'view mode leaves what is below the fold');
  assert.equal(fontsAwaited, 1);
  make();
  await V.page.settleFrames({ capMs: 200, mode: 'all' });
  assert.equal(lazyFar.loading, 'eager', 'a full-page shot loads everything');
  assert.equal(lazyDone.loading, 'lazy', 'a finished image is left alone');
});

test('settling gives up at its cap and says it did not settle', async () => {
  withFrames([fakeFrame(0, { fonts: { ready: new Promise(() => {}) } })]);
  const r = await V.page.settleFrames({ capMs: 30, mode: 'view' });
  assert.equal(r.settled, false);
});

test('the viewport measure reports what a media query sees', () => {
  withFrames([], { window: { innerWidth: 494, innerHeight: 601, devicePixelRatio: 1 } });
  assert.deepEqual(V.page.measureViewport(), { w: 494, h: 601, dpr: 1 });
});

test('every page function is self-contained: its source runs with only the page\'s own globals', () => {
  // gecko sends the text of each function through executeScript, chromium hands the function to
  // scripting.executeScript; neither carries this module's variables along. A page function that
  // reached for KEEP_KEY, SEAM or extensionApi would pass every test above and fail in a browser.
  const dom = new JSDOM('<!DOCTYPE html><body>x</body>', { url: 'http://127.0.0.1:8817/robots.txt' });
  const context = vm.createContext({
    window: Object.assign(dom.window, { requestAnimationFrame: (fn) => setTimeout(fn, 0) }), document: dom.window.document, setTimeout, Promise, Date,
    JSON, Math, Object, Number, String, Array,
  });
  const args = { installShell: CFG, probeFrames: null, settleFrames: { capMs: 1, mode: 'view' }, scrollFrames: [],
                 stage: { gen: 1, items: [] }, unstage: { gen: 1, sizes: {} }, checkTouch: [], reloadFrames: [], measureViewport: null,
                 measureRaf: null, frameIndex: null, scrollbars: { on: true, indices: [] } };
  for (const name of Object.keys(V.page)) {
    assert.ok(name in args, `add ${name} to this test`);
    const code = V.pageCode(V.page[name], args[name]);
    assert.match(code, /^\(function /, name);
    let out;
    assert.doesNotThrow(() => { out = vm.runInContext(code, context); }, name);
    assert.ok(out !== undefined, name + ' returns something');
  }
  assert.match(V.pageCode(V.page.probeFrames), /\)\(null\)$/, 'no argument is sent as null');
  assert.match(V.pageCode(V.page.settleFrames, { capMs: 5 }), /\)\(\{"capMs":5\}\)$/);
});


// ---- round 5: frame ids, scrollbars, the framing header ----------------------------------------------

test('the probe takes frame ids from whichever runtime can give them: chrome.runtime first, never a browser.runtime that cannot', () => {
  const ids = (browser, chrome) => {
    withFrames([fakeFrame(0)]);
    if (browser) globalThis.browser = browser;
    if (chrome) globalThis.chrome = chrome;
    try { return V.page.probeFrames().frames[0].frameId; } finally { delete globalThis.browser; delete globalThis.chrome; }
  };
  const gives = (n) => ({ runtime: { getFrameId: () => n } });
  assert.equal(ids({ runtime: {} }, gives(7)), 7, 'Chrome Canary: a global browser whose runtime has no getFrameId');
  assert.equal(ids(gives(5), gives(7)), 7, 'chrome.runtime wins when both can');
  assert.equal(ids(gives(5), { runtime: {} }), 5, 'a browser.runtime that can is used when chrome.runtime cannot');
  assert.equal(ids(null, gives(9)), 9);
  assert.equal(ids(gives(4), null), 4);
  assert.equal(ids({ runtime: {} }, { runtime: {} }), undefined, 'neither: no id (Chromium\'s background supplies them)');
  assert.equal(ids(null, null), undefined);
});

test('a frame answers with its own index through its holder, and with null when it is not one of ours or cannot reach it', () => {
  const as = (frameElement) => { globalThis.window = { get frameElement() { if (frameElement instanceof Error) throw frameElement; return frameElement; } }; return V.page.frameIndex(); };
  assert.equal(as({ getAttribute: (n) => (n === 'data-browserplug-vp' ? '3' : null) }), 3);
  assert.equal(as({ getAttribute: () => '0' }), 0, 'index 0 is an index');
  assert.equal(as(null), null, 'the top frame, or a cross-origin one, has no holder to read');
  assert.equal(as({ getAttribute: () => null }), null, 'a frame of the page itself');
  assert.equal(as(new Error('blocked a frame with origin')), null, 'a holder that throws on access');
});

function barFrames(readable) {
  const made = {};
  const make = (i) => {
    const kids = [];
    const head = { appendChild: (el) => { el.parentNode = head; kids.push(el); }, removeChild: (el) => { kids.splice(kids.indexOf(el), 1); } };
    const doc = { documentElement: {}, head, createElement: () => ({ id: '', textContent: '' }), getElementById: (id) => kids.find((k) => k.id === id) || null };
    made[i] = { kids, el: { contentDocument: readable.includes(i) ? doc : null } };
    return made[i];
  };
  [0, 1, 2].forEach(make);
  globalThis.document = { querySelector: (sel) => { const m = /"(\d+)"/.exec(sel); return m && made[m[1]] ? made[m[1]].el : null; } };
  return made;
}

test('the scrollbar of the named frames is hidden with one style element and shown again by removing it', () => {
  const made = barFrames([0, 2]);                          // frame 1 cannot be read (another origin)
  assert.deepEqual(V.page.scrollbars({ on: true, indices: [0, 1, 2] }), [0, 2], 'an unreadable frame is skipped');
  assert.equal(made[0].kids.length, 1);
  assert.equal(made[0].kids[0].id, 'bp-noscroll');
  assert.match(made[0].kids[0].textContent, /scrollbar-width:none/);
  assert.match(made[0].kids[0].textContent, /::-webkit-scrollbar[^{]*\{display:none/);
  V.page.scrollbars({ on: true, indices: [0] });
  assert.equal(made[0].kids.length, 1, 'asking twice does not stack styles');
  assert.deepEqual(V.page.scrollbars({ on: false, indices: [0, 1, 2] }), [0, 2]);
  assert.equal(made[0].kids.length, 0);
  assert.equal(made[2].kids.length, 0);
  assert.deepEqual(V.page.scrollbars({ on: false, indices: [0] }), [], 'nothing to put back');
});

test('the scrollbar is hidden only in frames that a full-page shot cuts into slices', () => {
  const frame = (index, h) => ({ index, h });
  const seg = (srcH) => ({ srcH });
  assert.deepEqual(V.scrollbarFrames([{ frame: frame(0, 812), seg: seg(812) }, { frame: frame(1, 800), seg: seg(800) }]), [], 'a viewport shot keeps its scrollbar');
  assert.deepEqual(V.scrollbarFrames([{ frame: frame(0, 812), seg: seg(2500) }, { frame: frame(0, 812), seg: seg(2500) },
    { frame: frame(1, 800), seg: seg(800) }]), [0], 'a frame is listed once, and one shot of a single height is not');
  assert.deepEqual(V.scrollbarFrames([{ frame: frame(2, 800), seg: seg(1600) }, { frame: frame(0, 812), seg: seg(900) }]), [0, 2]);
  assert.deepEqual(V.scrollbarFrames(undefined), []);
  // and for the layouts the real planner made
  for (const c of FIXTURE.cases) {
    const { jobs } = V.captureJobs(c.layout, (index) => ({ ok: true, ...c.frames.find((f) => f.index === index) }));
    const cut = c.layout.tiles.filter((t) => t.segments.some((g) => g.srcH > c.frames.find((f) => f.index === t.index).h)).map((t) => t.index).sort();
    assert.deepEqual(V.scrollbarFrames(jobs), cut, c.name);
  }
  const viewportOnly = FIXTURE.cases.find((c) => /viewport only/.test(c.name));
  const { jobs } = V.captureJobs(viewportOnly.layout, (index) => ({ ok: true, ...viewportOnly.frames.find((f) => f.index === index) }));
  assert.deepEqual(V.scrollbarFrames(jobs), [], 'a viewport-only layout hides nothing');
});

test('the header that refuses a frame is named: X-Frame-Options first, else the frame-ancestors rule', () => {
  assert.equal(V.framingGuard([{ name: 'X-Frame-Options', value: 'DENY' }]), 'X-Frame-Options: DENY');
  assert.equal(V.framingGuard([{ name: 'x-frame-options', value: ' sameorigin ' }]), 'X-Frame-Options: sameorigin');
  assert.equal(V.framingGuard([{ name: 'Content-Security-Policy', value: "default-src 'self'; frame-ancestors 'none'; img-src *" }]),
    "Content-Security-Policy: frame-ancestors 'none'");
  assert.equal(V.framingGuard([{ name: 'Content-Security-Policy', value: "frame-ancestors 'self' https://a.example" }]),
    "Content-Security-Policy: frame-ancestors 'self' https://a.example");
  assert.equal(V.framingGuard([{ name: 'Content-Security-Policy', value: "frame-ancestors 'none'" }, { name: 'X-Frame-Options', value: 'DENY' }]),
    'X-Frame-Options: DENY', 'both: the older header');
  assert.equal(V.framingGuard([{ name: 'Content-Security-Policy', value: "default-src 'self'" }, { name: 'Content-Type', value: 'text/html' }]), '', 'a policy with no frame-ancestors');
  assert.equal(V.framingGuard(undefined), '');
  assert.equal(V.framingGuard([{ name: 'X-Frame-Options' }, null]), '');
});

test('a refused frame says which header refused it, with or without a request error', () => {
  assert.equal(V.frameFailure({ state: 'unreachable', error: 'net::ERR_BLOCKED_BY_RESPONSE', guard: 'X-Frame-Options: DENY' }),
    'the server refuses to be shown in a frame (X-Frame-Options: DENY) [net::ERR_BLOCKED_BY_RESPONSE]');
  assert.equal(V.frameFailure({ state: 'unreachable', guard: "Content-Security-Policy: frame-ancestors 'none'" }),
    "the server refuses to be shown in a frame (Content-Security-Policy: frame-ancestors 'none')", 'no request error was seen: the header is enough');
  assert.match(V.frameFailure({ state: 'unreachable', error: 'NS_ERROR_XFO_VIOLATION', guard: 'X-Frame-Options: SAMEORIGIN' }),
    /\(X-Frame-Options: SAMEORIGIN\) \[NS_ERROR_XFO_VIOLATION\]/);
  assert.match(V.frameFailure({ state: 'unreachable', error: 'net::ERR_BLOCKED_BY_RESPONSE' }), /\(an X-Frame-Options header or a Content-Security-Policy frame-ancestors rule\)/, 'without the header, as before');
  assert.match(V.frameFailure({ state: 'unreachable', error: 'net::ERR_NAME_NOT_RESOLVED', guard: 'X-Frame-Options: DENY' }), /failed to load: net::ERR_NAME_NOT_RESOLVED/, 'another error is not blamed on the header');
  const row = V.frameReport({ index: 0, label: 'A', w: 375, h: 812, touch: false }, { index: 0, state: 'unreachable' },
    { error: 'net::ERR_BLOCKED_BY_RESPONSE', guard: 'X-Frame-Options: DENY', origin: 'http://a.b' });
  assert.match(row.error, /X-Frame-Options: DENY/);
});
