/*
 * SAFARI ONLY: how extension-safari/background.js runs a code string in a page.
 *
 * Safari's tabs.executeScript({code}) differs from Firefox's three ways (safari-port.md,
 * section 3): a throw comes back as [null] with no error, a Promise completion value is not
 * awaited, and a tab on an ungranted site hangs behind a prompt. execInTab() is the one door
 * every injected string goes through; pageEnvelope() is the page side. Both are sliced out of
 * background.js by anchors and evaluated together with the REAL site-access.js in a vm context,
 * against stand-in page frames that evaluate the envelope the way Safari's isolated world
 * does (indirect eval, a runtime.sendMessage that reaches the background's onMessage).
 * No other engine has this layer, so there is no gecko or chromium twin.
 *
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeClock, makePage, makeSafariBrowser, makeEvent, readSafari, sliceBetween, settle } from './harness.mjs';
import fs from 'node:fs';

const BG_SRC = fs.readFileSync(new URL('../../extension-safari/background.js', import.meta.url), 'utf-8');
const SITE_SRC = readSafari('site-access.js');
// From the listen() helper through execInTab(): the guards, the envelope, the message
// registry and the commit/removal listeners.
const slice = (start, end) => sliceBetween(BG_SRC, start, end);
const BLOCK = slice('function listen(event, handler, ...rest) {', '// Debug logging configuration - set to true');

// permissions state: 'none' means Safari has granted nothing (calls can hang on a prompt).
function makePermissions(allSites) {
  return {
    onAdded: makeEvent(), onRemoved: makeEvent(),
    async contains() { return allSites; },
    async getAll() { return { permissions: [], origins: allSites ? ['*://*/*'] : [] }; }
  };
}

/*
 * The page: tabs, each with frames, each frame a vm context that has only what a content
 * script's world has here: eval, Promise and browser.runtime.sendMessage, which lands in the
 * background's runtime.onMessage listeners with a sender naming the tab and frame.
 */
function setup({ allSites = true, injectDelay = false } = {}) {
  const browser = makeSafariBrowser();
  browser.permissions = makePermissions(allSites);
  // The page's Date follows the fake clock: execInTab counts its ceiling in Date.now() and arms
  // its timers on the fake clock, and real elapsed milliseconds between them made edge ticks flaky.
  const clock = makeClock();
  const base = Date.now();
  const FakeDate = class extends Date { static now() { return base + clock.now(); } };
  const page = makePage({ browser, clock, extra: { Date: FakeDate } });
  page.run(SITE_SRC, 'site-access.js');
  page.run(BLOCK, 'background-slice.js');

  const tabs = new Map();      // tabId -> Map(frameId -> context)
  const injections = [];       // every executeScript call, as the background made it
  const sentMessages = [];
  function addFrame(tabId, frameId, { runtime = true } = {}) {
    const frames = tabs.get(tabId) || new Map();
    tabs.set(tabId, frames);
    const pageBrowser = runtime ? {
      runtime: {
        sendMessage(message) {
          // Safari serialises the message: a cycle or a BigInt throws here, in the page.
          JSON.stringify(message);
          sentMessages.push({ tabId, frameId, message });
          browser.runtime.onMessage.fire(message, { tab: { id: tabId }, frameId });
          return Promise.resolve();
        }
      }
    } : {};
    // A real listener registry: add/remove by function identity, {once:true} honoured, and a way
    // to fire the event, so a leak (a listener left behind by every finished call) is visible.
    const listeners = [];
    const win = {
      addEventListener(type, fn, opts) { listeners.push({ type, fn, once: !!(opts && opts.once) }); },
      removeEventListener(type, fn) {
        const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
        if (i >= 0) listeners.splice(i, 1);
      }
    };
    frames.set(frameId, vm.createContext({ browser: pageBrowser, Promise, JSON, Error, String, Date, Math, window: win }));
    frameListeners.set(tabId + ':' + frameId, { listeners });
  }
  const frameListeners = new Map();
  function pagehide(tabId, frameId) {
    const reg = frameListeners.get(tabId + ':' + frameId);
    for (const l of [...reg.listeners]) {
      if (l.type !== 'pagehide') continue;
      if (l.once) reg.listeners.splice(reg.listeners.indexOf(l), 1);
      l.fn();
    }
  }
  const listenerCount = (tabId, frameId) => frameListeners.get(tabId + ':' + frameId).listeners.length;
  browser.tabs.executeScript = async (tabId, details) => {
    injections.push({ tabId, details });
    const frames = tabs.get(tabId);
    if (!frames) throw new Error(`No tab with id: ${tabId}.`);
    let targets;
    if (details.allFrames) targets = [...frames.entries()];
    else targets = [[details.frameId === undefined ? 0 : details.frameId, frames.get(details.frameId === undefined ? 0 : details.frameId)]];
    const out = targets.map(([, ctx]) => (ctx ? vm.runInContext(details.code, ctx) : null));
    if (injectDelay) await settle(3);
    return out;
  };
  const read = (expr) => page.run(expr);
  return {
    page, browser, tabs, injections, sentMessages, addFrame, pagehide, listenerCount,
    execInTab: (...a) => read('execInTab').apply(null, a),
    pending: () => read('PAGE_RESULTS.size'),
    cidOf: (i = injections.length - 1) => /var cid="([^"]+)"/.exec(injections[i].details.code)[1],
    answer: (tabId, frameId, body) => browser.runtime.onMessage.fire(
      { type: 'bp_async', ...body }, { tab: { id: tabId }, frameId })
  };
}

const watch = (promise) => {
  const w = { settled: false, value: undefined, error: undefined };
  w.done = promise.then((v) => { w.settled = true; w.value = v; return w; },
    (e) => { w.settled = true; w.error = e; return w; });
  return w;
};
const plain = (x) => JSON.parse(JSON.stringify(x));

// ---- the page side: pageEnvelope --------------------------------------------

test('a synchronous completion value comes back wrapped as {__bpSync, value}', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const out = plain(await t.execInTab(1, { code: '1 + 1' }));
  assert.deepEqual(out, [2]);
  const raw = vm.runInContext(t.page.run('pageEnvelope')('1 + 1', 'c1'), t.tabs.get(1).get(0));
  assert.deepEqual(plain(raw), { __bpSync: true, value: 2 });
});

test('an undefined completion value is null, not a dropped array slot', async () => {
  const t = setup();
  t.addFrame(1, 0);
  assert.deepEqual(plain(await t.execInTab(1, { code: 'void 0' })), [null]);
});

test('the code is run as a global script: a var it declares stays in the world, quotes and newlines survive', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const code = 'var leaked = "a \\"quoted\\" line\\n</script>"; leaked.length';
  assert.deepEqual(plain(await t.execInTab(1, { code })), [25]);
  assert.equal(vm.runInContext('typeof leaked', t.tabs.get(1).get(0)), 'string');
});

test('a throw in the page code is caught in the page and rejected with its name, message and stack', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const err = await t.execInTab(1, { code: 'null.field' }).then(() => null, (e) => e);
  assert.equal(typeof err.message, 'string', 'an Error, rebuilt in the background realm');
  assert.equal(err.name, 'TypeError');
  assert.match(err.message, /null/);
  assert.equal(typeof err.pageStack, 'string');
  assert.equal(t.pending(), 0, 'the record is gone');
});

test('a thrown non-Error is reported by its string form', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const err = await t.execInTab(1, { code: 'throw "plain text"' }).then(() => null, (e) => e);
  assert.equal(err.message, 'plain text');
});

test('a syntax error in the code is the page code\'s throw, not an injection failure', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const err = await t.execInTab(1, { code: 'let = = 3' }).then(() => null, (e) => e);
  assert.equal(err.name, 'SyntaxError');
});

test('a result with no runtime.sendMessage in the world is a reported error, not a hang', async () => {
  const t = setup();
  t.addFrame(1, 0, { runtime: false });
  const err = await t.execInTab(1, { code: 'Promise.resolve(1)' }).then(() => null, (e) => e);
  assert.match(err.message, /runtime\.sendMessage is not available/);
});

// ---- a Promise comes back by message ----------------------------------------

test('a Promise result is answered by runtime.sendMessage with the call\'s correlation id', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const w = watch(t.execInTab(1, { code: 'Promise.resolve({ n: 5 })' }));
  await settle();
  const m = t.sentMessages[0].message;
  assert.equal(m.type, 'bp_async');
  assert.equal(m.cid, t.cidOf());
  assert.equal(w.settled, true, 'the page answered at once in this stand-in');
  assert.deepEqual(plain(w.value), [{ n: 5 }]);
  assert.equal(t.pending(), 0);
});

test('a rejected Promise comes back as the page\'s error', async () => {
  const t = setup();
  t.addFrame(1, 0);
  const err = await t.execInTab(1, { code: 'Promise.reject(new RangeError("too far"))' }).then(() => null, (e) => e);
  assert.equal(err.name, 'RangeError');
  assert.equal(err.message, 'too far');
});

test('the answer can arrive before the injection call itself has returned', async () => {
  const t = setup({ injectDelay: true });
  t.addFrame(1, 0);
  assert.deepEqual(plain(await t.execInTab(1, { code: 'Promise.resolve("early")' })), ['early']);
});

test('the awaited page code is held until its message comes; stray messages do not release it', async () => {
  const t = setup();
  t.addFrame(1, 0, { runtime: false });
  // A page world whose promise settles later: it reports {__bpAsync} and sends nothing yet.
  t.browser.tabs.executeScript = async (tabId, details) => { t.injections.push({ tabId, details }); return [{ __bpAsync: true, fid: 'f1' }]; };
  const w = watch(t.execInTab(1, { code: 'whatever' }));
  await settle();
  assert.equal(w.settled, false);
  const cid = t.cidOf();
  t.answer(2, 0, { cid, fid: 'f1', value: 'wrong tab' });                    // another tab
  t.answer(1, 0, { cid: 'bp-other', fid: 'f1', value: 'wrong cid' });        // not ours
  t.answer(1, 0, { cid, fid: 'f-other', value: 'a copy this call never injected' });
  t.answer(1, 0, { cid, value: 'no fid' });
  t.browser.runtime.onMessage.fire({ type: 'something_else', cid, fid: 'f1', value: 'x' }, { tab: { id: 1 }, frameId: 0 });
  t.browser.runtime.onMessage.fire({ type: 'bp_async', cid: 7, fid: 'f1', value: 'x' }, { tab: { id: 1 }, frameId: 0 });
  t.browser.runtime.onMessage.fire(undefined, { tab: { id: 1 }, frameId: 0 });
  t.browser.runtime.onMessage.fire({ type: 'bp_async', cid, fid: 'f1', value: 'no tab in sender' }, {});
  await settle();
  assert.equal(w.settled, false, 'nothing above is an answer');
  t.answer(1, 0, { cid, fid: 'f1', value: 'right' });
  assert.deepEqual(plain((await w.done).value), ['right']);
});

test('a second answer from the same injected copy is ignored', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => { t.injections.push({ tabId, details }); return [{ __bpAsync: true, fid: 'f1' }]; };
  const w = watch(t.execInTab(1, { code: 'x' }));
  await settle();
  const cid = t.cidOf();
  t.answer(1, 0, { cid, fid: 'f1', value: 'first' });
  t.answer(1, 0, { cid, fid: 'f1', value: 'second' });
  assert.deepEqual(plain((await w.done).value), ['first']);
});

// Round 4, item 4: every async call added a pagehide listener that was never removed, so a poller
// left one per call on the page and each sent a `gone` for a long-finished call at unload.
test('pagehide: finished calls leave no listener behind, and a call still open at pagehide sends exactly one gone', async () => {
  const t = setup();
  t.addFrame(1, 0);
  for (let i = 0; i < 40; i++) assert.deepEqual(plain(await t.execInTab(1, { code: `Promise.resolve(${i})` })), [i]);
  for (let i = 0; i < 10; i++) {
    const err = await t.execInTab(1, { code: 'Promise.reject(new Error("no"))' }).then(() => null, (e) => e);
    assert.equal(err.message, 'no');
  }
  assert.equal(t.listenerCount(1, 0), 0, '50 settled calls left no pagehide listener');
  const before = t.sentMessages.length;
  t.pagehide(1, 0);
  assert.equal(t.sentMessages.length, before, 'no gone for a call that finished');

  // One call that is still open when the document goes away.
  const w = watch(t.execInTab(1, { code: 'new Promise(function () {})' }));
  await settle();
  assert.equal(t.listenerCount(1, 0), 1, 'exactly one listener for the one open call');
  t.pagehide(1, 0);
  await settle();
  assert.equal(t.sentMessages.filter((m) => m.message.gone).length, 1, 'one gone');
  assert.deepEqual(plain((await w.done).value), [null], 'the call ends as a vanished document');
  assert.equal(t.listenerCount(1, 0), 0, '{once:true} removed it');
});

// ---- several frames ---------------------------------------------------------

test('allFrames: results come in the order of the injected copies whatever the order the frames answered in', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpAsync: true, fid: 'top' }, { __bpSync: true, value: 'sync sub' }, { __bpAsync: true, fid: 'seven' }];
  };
  const w = watch(t.execInTab(1, { code: 'x', allFrames: true }));
  await settle();
  const cid = t.cidOf();
  t.answer(1, 7, { cid, fid: 'seven', value: 'frame 7' });
  await settle();
  assert.equal(w.settled, false, 'one of two async frames has answered');
  t.answer(1, 0, { cid, fid: 'top', value: 'top' });
  assert.deepEqual(plain((await w.done).value), ['top', 'sync sub', 'frame 7']);
});

// A2: answers were handed to the Nth marker after sorting on the sender's frame id, so a frame
// that never answered shifted every later one into the wrong slot.
test('allFrames: a silent frame leaves its own slot null and does not shift the others', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpAsync: true, fid: 'top' }, { __bpAsync: true, fid: 'a' }, { __bpAsync: true, fid: 'b' }];
  };
  const w = watch(t.execInTab(1, { code: 'x', allFrames: true }));
  await settle();
  const cid = t.cidOf();
  t.answer(1, 0, { cid, fid: 'top', value: 'TOP' });
  t.answer(1, 9, { cid, fid: 'b', value: 'FRAME_B' });
  await settle();
  t.page.clock.tick(20000);
  await settle();
  assert.equal(w.settled, false, 'frame a is still working: nobody cuts it off');
  t.answer(1, 5, { cid, fid: 'a', gone: true });     // its document went away (pagehide)
  assert.deepEqual(plain((await w.done).value), ['TOP', null, 'FRAME_B']);
});

test('allFrames: the sender\'s frame id plays no part in matching an answer to its copy', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpAsync: true, fid: 'x1' }, { __bpAsync: true, fid: 'x2' }];
  };
  const w = watch(t.execInTab(1, { code: 'x', allFrames: true }));
  await settle();
  const cid = t.cidOf();
  t.browser.runtime.onMessage.fire({ type: 'bp_async', cid, fid: 'x2', value: 'second' }, { tab: { id: 1 } });
  t.browser.runtime.onMessage.fire({ type: 'bp_async', cid, fid: 'x1', value: 'first' }, { tab: { id: 1 }, frameId: 0 });
  assert.deepEqual(plain((await w.done).value), ['first', 'second']);
});

// A2: a 1.5 s grace after the first answer cut off a frame that was merely slow.
test('allFrames: a slow top frame is not cut off when a fast subframe has answered', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpAsync: true, fid: 'top' }, { __bpAsync: true, fid: 'sub' }];
  };
  const w = watch(t.execInTab(1, { code: 'x', allFrames: true }));
  await settle();
  const cid = t.cidOf();
  t.answer(1, 3, { cid, fid: 'sub', value: 'fast' });
  await settle();
  t.page.clock.tick(20000);
  await settle();
  assert.equal(w.settled, false, 'the top frame has the 25 s ceiling like any call, not 1.5 s');
  t.answer(1, 0, { cid, fid: 'top', value: 'slow' });
  assert.deepEqual(plain((await w.done).value), ['slow', 'fast']);
});

test('allFrames: a frame that never answers and never says it is gone is left to the call\'s own limit', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpAsync: true, fid: 'a' }, { __bpAsync: true, fid: 'b' }];
  };
  const w = watch(t.execInTab(1, { code: 'x', allFrames: true }));
  await settle();
  t.answer(1, 0, { cid: t.cidOf(), fid: 'a', value: 'top only' });
  await settle();
  t.page.clock.tick(24999);
  await settle();
  assert.equal(w.settled, false);
  t.page.clock.tick(1);
  assert.match((await w.done).error.message, /did not report back within 25 s/);
  assert.equal(t.pending(), 0);
});

test('a frame Safari would not run in (a null entry) is a null result', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async () => [{ __bpSync: true, value: 1 }, null];
  assert.deepEqual(plain(await t.execInTab(1, { code: 'x', allFrames: true })), [1, null]);
});

// ---- the document goes away -------------------------------------------------

async function startAsync(t, details = { code: 'x' }) {
  t.browser.tabs.executeScript = async (tabId, d) => { t.injections.push({ tabId, details: d }); return [{ __bpAsync: true, fid: 'f1' }]; };
  const w = watch(t.execInTab(1, details));
  await settle();
  return w;
}

test('a top-frame commit in the tab ends a pending call with null, as Chrome reports a replaced document', async () => {
  const t = setup();
  const w = await startAsync(t);
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, timeStamp: Date.now() + 1 });
  assert.deepEqual(plain((await w.done).value), [null]);
  assert.equal(t.pending(), 0);
});

test('a commit in another tab, a subframe commit, or one older than the call does not end it', async () => {
  const t = setup();
  const w = await startAsync(t);
  t.browser.webNavigation.onCommitted.fire({ tabId: 2, frameId: 0, timeStamp: Date.now() + 1 });
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 5, timeStamp: Date.now() + 1 });
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, timeStamp: Date.now() - 60000 });
  await settle();
  assert.equal(w.settled, false);
  t.answer(1, 0, { cid: t.cidOf(), fid: 'f1', value: 'still here' });
  assert.deepEqual(plain((await w.done).value), ['still here']);
});

test('a call aimed at one frame is ended by that frame\'s commit and by the top frame\'s', async () => {
  const t = setup();
  const w = await startAsync(t, { code: 'x', frameId: 5 });
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 6, timeStamp: Date.now() + 1 });
  await settle();
  assert.equal(w.settled, false, 'a sibling frame');
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 5, timeStamp: Date.now() + 1 });
  assert.deepEqual(plain((await w.done).value), [null]);
});

test('closing the tab ends a pending call with null', async () => {
  const t = setup();
  const w = await startAsync(t);
  t.browser.tabs.onRemoved.fire(1);
  assert.deepEqual(plain((await w.done).value), [null]);
});

// A1: a timer started when the injection returned (before any frame had answered) resolved a
// slow page Promise as [null] after 1.5 s. A page_act wait or a slow read must be waited for.
test('a page Promise that settles after 1.5 s, or 20 s, is waited for', async () => {
  const t = setup();
  const w = await startAsync(t, { code: 'x' });
  t.page.clock.tick(1500);
  await settle();
  assert.equal(w.settled, false, 'the one frame is still working');
  t.page.clock.tick(18500);
  await settle();
  assert.equal(w.settled, false);
  t.answer(1, 0, { cid: t.cidOf(), fid: 'f1', value: 'late but real' });
  assert.deepEqual(plain((await w.done).value), ['late but real']);
});

test('a page script that never reports is abandoned at the call\'s limit and says so', async () => {
  const t = setup();
  const w = await startAsync(t, { code: 'x' });
  t.page.clock.tick(24999);
  await settle();
  assert.equal(w.settled, false);
  t.page.clock.tick(1);
  const done = await w.done;
  assert.match(done.error.message, /did not report back within 25 s/);
  assert.equal(t.pending(), 0);

  const short = await (async () => {
    const t2 = setup();
    t2.browser.tabs.executeScript = async () => [{ __bpAsync: true, fid: 'f1' }];
    const w2 = watch(t2.execInTab(1, { code: 'x' }, { timeoutMs: 5000 }));
    await settle();
    t2.page.clock.tick(5000);
    return w2.done;
  })();
  assert.match(short.error.message, /within 5 s/, 'opts.timeoutMs moves the limit');
});

// ---- files, and the site-access rule ----------------------------------------

test('a file injection is passed through untouched: no envelope, no correlation id', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => { t.injections.push({ tabId, details }); return ['loaded']; };
  const out = await t.execInTab(4, { file: 'automation.js', allFrames: true });
  assert.deepEqual(plain(out), ['loaded']);
  assert.deepEqual(plain(t.injections[0].details), { file: 'automation.js', allFrames: true });
});

test('code on a tab Safari has not granted: SITE_ACCESS_PENDING at 3 s, once, and nothing is left behind', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  let calls = 0;
  t.browser.tabs.executeScript = () => { calls++; return new Promise(() => {}); };
  const w = watch(t.execInTab(1, { code: '1' }));
  await settle();
  t.page.clock.tick(3000);
  const done = await w.done;
  assert.equal(done.error.code, 'SITE_ACCESS_PENDING');
  assert.match(done.error.message, /tabs\.executeScript/);
  assert.equal(calls, 1, 'only the access probe was sent: the caller\'s code is never queued behind the prompt');
  assert.equal(t.pending(), 0);
});

test('a refusal from Safari is SITE_ACCESS_DENIED', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => {
    throw new Error('Invalid call to tabs.executeScript(). This extension does not have access to this tab.');
  };
  // The measured signature of a refused tab: no address, and "complete" (it stays that way).
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'complete', title: '', windowId: 1 });
  const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
  assert.equal(err.code, 'SITE_ACCESS_DENIED');
});

// ---- the other doors --------------------------------------------------------

test('queryTabs lists a pinned tab once and runs behind the guard; getTab passes the tab through', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.query = async () => [{ id: 3, windowId: 1 }, { id: 3, windowId: 2 }, { id: 4, windowId: 2 }];
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/' });
  const tabs = plain(await t.page.run('queryTabs')({ active: true }));
  assert.deepEqual(tabs.map((x) => x.id), [3, 4]);
  assert.equal((await t.page.run('getTab')(9)).id, 9);

  t.browser.tabs.get = () => new Promise(() => {});
  const w = watch(t.page.run('getTab')(9));
  await settle();
  t.page.clock.tick(3000);
  assert.equal((await w.done).error.code, 'SITE_ACCESS_PENDING', 'tabs.get does not hang the caller');
});

// ---- listen(): the guard every optional event goes through -------------------

test('listen() registers on a present event and returns false, without throwing, on an absent one', async () => {
  const t = setup();
  const listen = t.page.run('listen');
  const ev = makeEvent();
  const fn = () => {};
  assert.equal(listen(ev, fn, { urls: ['<all_urls>'] }), true);
  assert.equal(ev.listeners.length, 1);
  assert.deepEqual(plain(ev.listeners[0].rest), [{ urls: ['<all_urls>'] }], 'extra arguments are passed on');
  assert.equal(listen(undefined, fn), false, 'browser.webNavigation.onHistoryStateUpdated is undefined in Safari');
  assert.equal(listen({}, fn), false);
  assert.equal(listen({ addListener() { throw new Error('refused'); } }, fn), false);
  assert.ok(t.page.logs.some(([level, text]) => level === 'warn' && /Could not register a listener: refused/.test(text)));
});

// ---- A3: a result that cannot leave the page --------------------------------

// runtime.sendMessage serialises its message. A cycle or a BigInt throws inside the page, where
// the try/catch around the send used to swallow it: nothing was sent and the call waited 90 s.
test('a result runtime.sendMessage cannot carry is rejected at once with the non-clonable wording', async () => {
  for (const code of ['(function(){var o={};o.self=o;return Promise.resolve(o);})()', 'Promise.resolve(10n)']) {
    const t = setup();
    t.addFrame(1, 0);
    const w = watch(t.execInTab(1, { code }));
    await settle();
    assert.equal(w.settled, true, code + ': answered without waiting for the 90 s limit');
    assert.equal(w.error.name, 'DataCloneError');
    assert.match(w.error.message, /non-structured-clonable/);
    assert.match(w.error.message, /could not be sent out of the page/);
    assert.equal(t.pending(), 0);
  }
});

test('background.js gives that wording to the same NON_CLONABLE_RE gecko uses, so page_eval answers with its help text', () => {
  const re = /^const NON_CLONABLE_RE = (.*);$/m.exec(BG_SRC);
  assert.ok(re, 'NON_CLONABLE_RE is declared');
  const rx = vm.runInNewContext(re[1]);
  assert.ok(rx.test('non-structured-clonable: the page script\'s result could not be sent out of the page (x)'));
});

// ---- B1: a late run is inert ------------------------------------------------

test('the envelope does not evaluate the code once its deadline has passed', () => {
  const t = setup();
  t.addFrame(1, 0);
  const ctx = t.tabs.get(1).get(0);
  const pageEnvelope = t.page.run('pageEnvelope');
  const late = vm.runInContext(pageEnvelope('globalThis.ran = 1', 'c1', Date.now() - 5), ctx);
  assert.deepEqual(plain(late), { __bpLate: true });
  assert.equal(vm.runInContext('typeof ran', ctx), 'undefined', 'the code never ran');
  const ontime = vm.runInContext(pageEnvelope('globalThis.ran = 1', 'c1', Date.now() + 60000), ctx);
  assert.deepEqual(plain(ontime), { __bpSync: true, value: 1 });
});

// Round 4, item 6: the deadline used to be the access bound plus a second (4 s under none/partial),
// so a granted page that was merely busy had its queued script skipped, and page_read and the other
// direct callers do not retry that. It is now the request ceiling, whatever the access state.
test('every code injection carries a deadline of the 25 s request ceiling, in any access state', async () => {
  for (const allSites of [true, false]) {
    const t = setup({ allSites });
    await t.page.run('browserplugSiteAccess.ready()');
    t.addFrame(1, 0);
    const before = Date.now();
    await t.execInTab(1, { code: '1' });
    const code = t.injections[t.injections.length - 1].details.code;
    const m = /if\(Date\.now\(\)>(\d+)\)return \{__bpLate:true\}/.exec(code);
    assert.ok(m, 'the deadline is in the injected string');
    const ahead = Number(m[1]) - before;
    assert.ok(ahead >= 25000 - 5 && ahead <= 25000 + 2000, `deadline ${ahead} ms ahead (allSites ${allSites})`);
  }
  const t = setup();
  t.addFrame(1, 0);
  await t.execInTab(1, { code: '1' }, { timeoutMs: 8000 });
  const m = /if\(Date\.now\(\)>(\d+)\)/.exec(t.injections[t.injections.length - 1].details.code);
  assert.ok(Number(m[1]) - Date.now() <= 8000 + 50, 'a caller that names a shorter limit gets it');
});

test('an injection that Safari ran past its deadline is reported, and did nothing', async () => {
  const t = setup();
  t.browser.tabs.executeScript = async (tabId, details) => {
    t.injections.push({ tabId, details });
    return [{ __bpLate: true }];
  };
  const err = await t.execInTab(1, { code: 'click()' }).then(() => null, (e) => e);
  assert.match(err.message, /was skipped/);
  assert.equal(err.transient, true, 'not a failure of the page: nothing ran, so a retry is safe');
});

test('the caller\'s code is never sent while the access probe waits behind a prompt, so nothing can run after PENDING', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  let releaseProbe;
  t.browser.tabs.executeScript = (tabId, details) => {
    t.injections.push({ tabId, details });
    return new Promise((r) => { releaseProbe = () => r([0]); });
  };
  const w = watch(t.execInTab(1, { code: 'document.querySelector("button").click()' }));
  await settle();
  t.page.clock.tick(3000);
  assert.equal((await w.done).error.code, 'SITE_ACCESS_PENDING');
  releaseProbe();                                  // the user answers Allow, much later
  await settle();
  assert.equal(t.injections.length, 1, 'only the probe was ever sent');
  assert.equal(t.injections[0].details.code, '0');
});

// ---- B2: a refusal is a denial only when the tab is not still loading -------

const DENIAL = 'Invalid call to tabs.executeScript(). This extension does not have access to this tab.';

test('a refusal on a tab that has not committed (url "" and loading) is transient, not a denial', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'loading', windowId: 1 });
  const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
  assert.equal(err.code, undefined, 'no SITE_ACCESS code: the retry loop may retry it');
  assert.equal(err.transient, true);
  assert.match(err.message, /not ready for a script yet \(loading\)/);
});

// Round 4, item 3: Safari refused the call while the tab was uncommitted; by the time the tab is
// read the commit has landed and it has an address. That is a tab on its way, not a denial.
test('a refusal whose tab shows an address by the time it is read is transient, whatever its status', async () => {
  for (const status of ['loading', 'complete']) {
    const t = setup({ allSites: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
    t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', status, windowId: 1 });
    const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
    assert.equal(err.code, undefined, `${status}: no SITE_ACCESS code`);
    assert.equal(err.transient, true, status);
  }
});

test('with every site allowed, a refusal on a tab that stays blank and complete is the per-site Deny: it says where to switch it back', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'complete', windowId: 1 });
  const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
  assert.equal(err.code, 'SITE_ACCESS_DENIED');
  assert.match(err.message, /Settings > Websites > Extensions/);
  assert.match(err.message, /switch it\s+back to Allow/);
  assert.match(err.message, /outlives "Always Allow on Every Website"/);
});

test('a denied tab that shows no address and is not loading is a denial too; without the all-sites grant it names that grant', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'complete', windowId: 1 });
  const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
  assert.equal(err.code, 'SITE_ACCESS_DENIED');
  assert.match(err.message, /click "Always Allow on Every Website"/);
});

test('a file injection is classified the same way', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'loading', windowId: 1 });
  const err = await t.execInTab(1, { file: 'automation.js' }).then(() => null, (e) => e);
  assert.equal(err.transient, true);
});

// ---- B3: access is guarded, not execution -----------------------------------

test('a slow script on a tab that has answered is not a missing permission: partial access, 20 s run, no PENDING', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  let calls = 0;
  t.browser.tabs.executeScript = (tabId, details) => {
    calls++;
    t.injections.push({ tabId, details });
    if (details.code === '0') return Promise.resolve([0]);          // the access probe answers at once
    return new Promise((r) => t.page.sandbox.setTimeout(() => r([{ __bpSync: true, value: 'big read' }]), 20000));
  };
  const w = watch(t.execInTab(1, { code: 'readHugeDom()' }));
  await settle();
  t.page.clock.tick(19999);
  await settle();
  assert.equal(w.settled, false, 'not rejected at the 3 s access bound, nor at the 10 s one');
  t.page.clock.tick(1);
  assert.deepEqual(plain((await w.done).value), ['big read']);
  assert.equal(calls, 2, 'the probe and the code');
});

test('once a tab has answered, the next call needs no probe; a commit, a closed tab or a removed permission makes the next one probe again', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  const probes = () => t.injections.filter((i) => i.details.code === '0').length;
  await t.execInTab(1, { code: '1' });
  await t.execInTab(1, { code: '2' });
  assert.equal(probes(), 1, 'one probe for two calls');
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 5, timeStamp: Date.now() });
  await t.execInTab(1, { code: '3' });
  assert.equal(probes(), 1, 'a subframe commit keeps the tab answered');
  t.browser.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, timeStamp: Date.now() });
  await t.execInTab(1, { code: '4' });
  assert.equal(probes(), 2, 'a new document is probed again');
  t.browser.tabs.onRemoved.fire(1);
  await t.execInTab(1, { code: '5' });
  assert.equal(probes(), 3, 'a closed tab is forgotten');
  t.browser.permissions.onRemoved.fire({ origins: ['https://example.org/*'] });
  await t.execInTab(1, { code: '6' });
  assert.equal(probes(), 4, 'a removed permission clears every tab');
});

test('the probe is the only call on an ungranted tab: while it waits nothing else is sent', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = (tabId, details) => { t.injections.push({ tabId, details }); return new Promise(() => {}); };
  const w = watch(t.execInTab(1, { code: 'x' }));
  await settle();
  assert.equal(t.injections.length, 1);
  t.page.clock.tick(3000);
  assert.equal((await w.done).error.code, 'SITE_ACCESS_PENDING');
  assert.equal(t.injections.length, 1);
});

// ---- B7: with every site allowed a silent call is not left to leak ---------

test('getTab with every site allowed: silent for 10 s is the per-site denial, with the Websites instruction', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.get = () => new Promise(() => {});
  const w = watch(t.page.run('getTab')(9));
  await settle();
  t.page.clock.tick(3000);
  await settle();
  assert.equal(w.settled, false, 'not at the 3 s mark');
  t.page.clock.tick(6999);
  await settle();
  assert.equal(w.settled, false);
  t.page.clock.tick(1);
  const done = await w.done;
  assert.equal(done.error.code, 'SITE_ACCESS_DENIED');
  assert.match(done.error.message, /Settings > Websites > Extensions/);
  assert.equal(t.page.clock.pending().length, 0, 'no timer left behind');
});

// ---- the access probe and opts.proven together ------------------------------------------------------
//
// Two mechanisms look at the same question from two sides: the probe `0` makes the first call on
// a tab the one that raises Safari's prompt, so the caller's code is never queued behind it; and
// `proven` (tabs.get shows the page at an allowed address) lets a probe that waits behind a busy
// page keep waiting instead of reporting PENDING. Together they must not (1) wait for ever on a
// tab that is denied, (2) send a second prompt-raising call on an ungranted tab, (3) report
// PENDING for a granted tab that is only slow.

test('(1) a denied tab is not waited for: executeScript refuses at once, tabs.get shows no address, so neither mechanism waits', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = async () => { throw new Error(DENIAL); };
  t.browser.tabs.get = async (id) => ({ id, url: '', title: '', status: 'complete', windowId: 1 });
  const err = await t.execInTab(1, { code: '1' }).then(() => null, (e) => e);
  assert.equal(err.code, 'SITE_ACCESS_DENIED');
  assert.equal(t.page.clock.pending().length, 0, 'no timer left behind');
});

test('(1) a probe that never answers on a tab Safari does not show us ends at the bound plus the 1 s look, then fails', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.browser.tabs.executeScript = (tabId, details) => { t.injections.push({ tabId, details }); return new Promise(() => {}); };
  t.browser.tabs.get = async (id) => ({ id, url: '', title: '', status: 'complete', windowId: 1 });
  const w = watch(t.execInTab(1, { code: 'x' }));
  await settle();
  t.page.clock.tick(3000); await settle();
  assert.equal(w.settled, false, 'inside the 10 s bound for an all-sites browser');
  t.page.clock.tick(7000); await settle();
  t.page.clock.tick(1000); await settle();
  assert.equal((await w.done).error.code, 'SITE_ACCESS_DENIED');
  assert.equal(t.injections.length, 1, 'only the probe was sent');
});

test('(2) on an ungranted tab the only calls are the probe and the proven read of the same tab: no second injection', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  let gets = 0;
  t.browser.tabs.executeScript = (tabId, details) => { t.injections.push({ tabId, details }); return new Promise(() => {}); };
  t.browser.tabs.get = (id) => { gets++; return new Promise(() => {}); };      // an unanswered site: tabs.get hangs too
  const w = watch(t.execInTab(1, { code: 'click()' }));
  await settle();
  t.page.clock.tick(3000); await settle();
  t.page.clock.tick(1000);
  const done = await w.done;
  assert.equal(done.error.code, 'SITE_ACCESS_PENDING');
  assert.equal(t.injections.length, 1, 'one executeScript, the probe');
  assert.equal(gets, 1, 'one tabs.get, the look, on the same tab (the same pending prompt)');
});

test('(3) a granted tab with a busy page is not PENDING: the probe waits, the code then runs untimed, up to the 25 s cap', async () => {
  const t = setup({ allSites: false });
  t.browser.permissions.contains = async (q) => !((q.origins || []).includes('*://*/*'));   // this site only
  t.browser.permissions.getAll = async () => ({ permissions: [], origins: ['https://example.org/*'] });
  await t.page.run('browserplugSiteAccess.refresh()');
  assert.equal(t.page.run('browserplugSiteAccess.state()'), 'partial');
  let release;
  t.browser.tabs.executeScript = (tabId, details) => {
    t.injections.push({ tabId, details });
    if (details.code === '0') return new Promise((r) => { release = () => r([0]); });     // the busy page answers late
    return Promise.resolve([{ __bpSync: true, value: 'read' }]);
  };
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', title: 'busy', status: 'complete', windowId: 1 });
  const w = watch(t.execInTab(1, { code: 'readHugeDom()' }));
  await settle();
  t.page.clock.tick(3000); await settle();
  t.page.clock.tick(20000); await settle();
  assert.equal(w.settled, false, 'not PENDING after 23 s');
  release(); await settle();
  assert.deepEqual(plain((await w.done).value), ['read']);
});

// Round 4, item 7: the cap is counted from the start of the call and sits under the server's
// 30 s default, so the extension answers in its own words before the server's generic timeout.
test('(3) a granted busy page that never answers fails at 25 s from the start, as a busy page and not a denial', async () => {
  const t = setup({ allSites: false });
  t.browser.permissions.contains = async (q) => !((q.origins || []).includes('*://*/*'));
  t.browser.permissions.getAll = async () => ({ permissions: [], origins: ['https://example.org/*'] });
  await t.page.run('browserplugSiteAccess.refresh()');
  t.browser.tabs.executeScript = (tabId, details) => { t.injections.push({ tabId, details }); return new Promise(() => {}); };
  t.browser.tabs.get = async (id) => ({ id, url: 'https://example.org/', title: 'busy', status: 'complete', windowId: 1 });
  const w = watch(t.execInTab(1, { code: 'readHugeDom()' }));
  await settle();
  t.page.clock.tick(3000); await settle();
  t.page.clock.tick(21000); await settle();
  assert.equal(w.settled, false, '24 s in');
  t.page.clock.tick(1000); await settle();
  const err = (await w.done).error;
  assert.equal(err.code, undefined, 'no SITE_ACCESS code: the page is granted');
  assert.match(err.message, /did not answer within 25 s/);
  assert.match(err.message, /busy or stuck/);
  assert.equal(t.injections.length, 1, 'the code was never sent behind the stuck probe');
});

// Round 4, item 2: the "answered" memory must not outlive the document it was earned on.
test('navigating to a site nobody has answered resets the memory: onBeforeNavigate, a url change or "loading", and an own navigation', async () => {
  const resets = [
    ['webNavigation.onBeforeNavigate frame 0', (t) => t.browser.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: 'https://x.test/' })],
    ['tabs.onUpdated url', (t) => t.browser.tabs.onUpdated.fire(1, { url: 'https://x.test/' }, { id: 1 })],
    ['tabs.onUpdated loading', (t) => t.browser.tabs.onUpdated.fire(1, { status: 'loading' }, { id: 1 })]
  ];
  for (const [name, fire] of resets) {
    const t = setup({ allSites: true });
    await t.page.run('browserplugSiteAccess.ready()');
    t.addFrame(1, 0);
    const probes = () => t.injections.filter((i) => i.details.code === '0').length;
    await t.execInTab(1, { code: '1' });
    await t.execInTab(1, { code: '2' });
    assert.equal(probes(), 1, name);
    fire(t);
    await t.execInTab(1, { code: '3' });
    assert.equal(probes(), 2, `${name}: the next call proves access again`);
  }
  // not a reset: a subframe's navigation, a title change, a status that is not loading
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  await t.execInTab(1, { code: '1' });
  t.browser.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 4, url: 'https://x.test/' });
  t.browser.tabs.onUpdated.fire(1, { title: 'x' }, { id: 1 });
  t.browser.tabs.onUpdated.fire(1, { status: 'complete' }, { id: 1 });
  await t.execInTab(1, { code: '2' });
  assert.equal(t.injections.filter((i) => i.details.code === '0').length, 1);
});

test('navigate to an ungranted site, then execInTab: the call is probed and ends at PENDING, not run unbounded', async () => {
  const t = setup({ allSites: false });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  assert.deepEqual(plain(await t.execInTab(1, { code: '1' })), [1]);
  // The tab goes to a site nobody has answered; Safari fires no navigation event for it (measured),
  // only tabs.onUpdated reports the new address.
  t.browser.tabs.executeScript = (tabId, details) => { t.injections.push({ tabId, details }); return new Promise(() => {}); };
  t.browser.tabs.onUpdated.fire(1, { url: 'https://ungranted.test/' }, { id: 1 });
  const w = watch(t.execInTab(1, { code: '2' }));
  await settle();
  t.page.clock.tick(3000);
  assert.equal((await w.done).error.code, 'SITE_ACCESS_PENDING');
  assert.equal(t.injections[t.injections.length - 1].details.code, '0', 'only the probe was sent');
});

test('the memory is per frame: a frame that has not answered is probed itself, and allFrames probes with allFrames', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  t.addFrame(1, 7);
  await t.execInTab(1, { code: '1' });
  await t.execInTab(1, { code: '2', frameId: 7 });
  await t.execInTab(1, { code: '3', frameId: 7 });
  await t.execInTab(1, { code: '4', allFrames: true });
  await t.execInTab(1, { code: '5', allFrames: true });
  const probes = t.injections.filter((i) => i.details.code === '0').map((i) => plain(i.details));
  assert.deepEqual(probes, [{ code: '0' }, { code: '0', frameId: 7 }, { code: '0', allFrames: true }]);
});

test('the access probe carries runAt of the call it stands for', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  await t.execInTab(1, { code: '1', runAt: 'document_start' });
  const probe = t.injections.find((i) => i.details.code === '0');
  assert.equal(probe.details.runAt, 'document_start');
});

test('getTab that ends in a SITE_ACCESS error forgets the tab too', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  await t.execInTab(1, { code: '1' });
  const real = t.browser.tabs.get;
  t.browser.tabs.get = () => new Promise(() => {});
  const w = watch(t.page.run('getTab')(1));
  await settle();
  t.page.clock.tick(3000);
  await settle();
  t.page.clock.tick(7000);
  await settle();
  assert.equal((await w.done).error.code, 'SITE_ACCESS_DENIED');
  t.browser.tabs.get = real;
  const before = t.injections.filter((i) => i.details.code === '0').length;
  await t.execInTab(1, { code: '2' });
  assert.equal(t.injections.filter((i) => i.details.code === '0').length, before + 1);
});

test('an access error from any guarded call on the tab forgets it, so the next call is probed again', async () => {
  const t = setup({ allSites: true });
  await t.page.run('browserplugSiteAccess.ready()');
  t.addFrame(1, 0);
  await t.execInTab(1, { code: '1' });
  const real = t.browser.tabs.executeScript;
  t.browser.tabs.executeScript = async (tabId, details) => {
    if (details.code !== '0') throw new Error(DENIAL);
    return real(tabId, details);
  };
  t.browser.tabs.get = async (id) => ({ id, url: '', status: 'complete', windowId: 1 });
  const err = await t.execInTab(1, { code: '2' }).then(() => null, (e) => e);
  assert.equal(err.code, 'SITE_ACCESS_DENIED');
  t.browser.tabs.executeScript = real;
  const before = t.injections.filter((i) => i.details.code === '0').length;
  await t.execInTab(1, { code: '3' });
  assert.equal(t.injections.filter((i) => i.details.code === '0').length, before + 1, 'probed again');
});
