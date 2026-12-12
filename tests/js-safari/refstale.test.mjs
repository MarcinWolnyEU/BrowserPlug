/*
 * SAFARI TWIN of tests/js/refstale.test.mjs, pointed at extension-safari/.
 * runAutomation differs: Safari injects automation.js as a FILE first and then sends the invoke string, so the transport stub answers the file call with nothing and records only the string; the invoke string is `window.__browserplugAuto ? ... : null`.
 * SAFARI_PRELUDE (harness.mjs) declares, as pass-throughs to the stub `browser` each factory
 * already builds, the helpers background.js defines ABOVE the sliced code (SITE, siteGuard,
 * queryTabs, getTab, execInTab, listen): this file proves the ported glue, and the Safari
 * layers have their own tests (site-access, inject, boot).
 *
 * The original header follows.
 */
/**
 * Snapshot ref staleness (documentId) — gecko half.
 *
 * A ref like "e5" lives in the automation toolkit's per-document map, and the toolkit dies
 * with its document. So after a navigation the lookup fails exactly the way it fails for an
 * element that was removed from a page which never navigated — and the agent's correct next
 * move differs completely between those two. documentId is what separates them.
 *
 * What must hold, and what this pins:
 *   - a CHANGED document turns a failed ref lookup into REFS_STALE
 *   - an UNCHANGED document leaves the original error alone
 *   - an unknown docId on EITHER side is unknown, never "changed" (a false staleness claim
 *     sends an agent re-snapshotting a page that was fine)
 *   - a SUCCESSFUL call is never rewritten, whatever the document did
 *   - non-ref targets (CSS, accessible name) are untouched — they survive a navigation
 */
import { SAFARI_PRELUDE } from './harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const BG_SRC = fs.readFileSync(
  new URL('../../extension-safari/background.js', import.meta.url), 'utf8');

// runAutomation asks actInjectionEmpty() (defined with the act-step code, outside the slice)
// whether an empty answer is a replaced document rather than a failed ref lookup. The real
// definition goes into each factory, so an empty answer is treated as the product treats it.
const ACT_EMPTY = (() => {
  const start = BG_SRC.indexOf('function actInjectionEmpty(outcome) {');
  const end = BG_SRC.indexOf('// Did a top-frame cross-document commit land', start);
  assert.ok(start >= 0 && end > start, 'actInjectionEmpty moved in background.js');
  return BG_SRC.slice(start, end);
})();

// Slice the staleness block out of background.js. Invariant E cross-checks these anchors
// in BOTH trees, so a rename fails the parity suite before this test can go stale.
function loadStaleness() {
  const start = BG_SRC.indexOf('// ---- snapshot ref staleness (documentId)');
  const end = BG_SRC.indexOf('// ---- end automation invoke path', start);
  assert.ok(start >= 0 && end > start,
    'ref-staleness block not found in background.js — the slice anchors moved, so this ' +
    'test is stale (fix the anchors), not the product.');
  // eslint-disable-next-line no-new-func
  return new Function(`
    ${SAFARI_PRELUDE}
    ${ACT_EMPTY}
    ${BG_SRC.slice(start, end)}
    return { annotateStaleRef, targetsARef, snapshotDocKey, SNAPSHOT_DOCS, forgetSnapshotDocs,
             evalDocumentChanged, DOC_ID_EXPR };
  `)();
}

// The ARMING glue: the real runAutomation, with only its injection transport faked. The
// helpers above can all be correct while nothing ever records or consults a baseline, so
// this drives the function that does the wiring.
function loadArming(queue, { replaced = true, typeofToolkit = 'object' } = {}) {
  const start = BG_SRC.indexOf('// ---- snapshot ref staleness (documentId)');
  const end = BG_SRC.indexOf('// ---- end automation invoke path', start);
  assert.ok(start >= 0 && end > start, 'arming slice anchors moved');
  const calls = [];
  const probes = [];
  // eslint-disable-next-line no-new-func
  const mod = new Function('__queue', '__calls', '__probes', `
    ${SAFARI_PRELUDE}
    ${ACT_EMPTY}
    // Declared outside the sliced region in the product (it sits next to getApiSupport,
    // its reader). The slice ASSIGNS it, which is the behaviour under test.
    let CONTENT_DOC_ID_SUPPORT = null;
    // the user's switch for closed shadow roots, read from storage.local by the product
    const readClosedRoots = async () => false;
    const getAutomationSrc = async () => 'AUTOSRC';
    // Declared below the slice in the product (with the tab navigation state); runAutomation
    // stamps the moment it sent the invoke string.
    const TAB_NAV = new Map();
    // An empty answer is explained by checkInjectedGlobal (F2): a commit since the call (a document
    // replaced under it) is the ordinary cause and ends the check; otherwise the page is asked
    // whether the toolkit defined its global.
    const ACT_LOST_NAV_GRACE_MS = 600;
    const actNavCommittedSince = async () => ${replaced};
    const browser = { tabs: { executeScript: async (tabId, details) => { __probes.push(details.code); return [${JSON.stringify(typeofToolkit)}]; } } };
    // Safari injects automation.js as a file first, then sends the invoke string. Only the
    // string takes an answer from the queue and is recorded.
    const executeScriptWithRetry = async (tabId, details) => {
      if (details.file) return [null];
      __calls.push({ tabId, frameId: details.frameId });
      return [__queue.shift()];
    };
    ${BG_SRC.slice(start, end)}
    return { runAutomation, SNAPSHOT_DOCS, getApiSupportContent: () => CONTENT_DOC_ID_SUPPORT };
  `)(queue, calls, probes);
  mod.calls = calls;
  mod.probes = probes;
  return mod;
}

// A toolkit envelope: nodesAtStart is what marks it as one (see noteContentDocIdSupport).
const envelope = (extra) => Object.assign({ nodesAtStart: 10, nodesAtEnd: 10 }, extra);

const OLD = 'doc-aaaa';
const NEW = 'doc-bbbb';
const fail = (extra) => Object.assign({ ok: false, error: 'element not found' }, extra || {});

test('a changed document turns a failed ref lookup into REFS_STALE', () => {
  const m = loadStaleness();
  const out = m.annotateStaleRef(fail({ docId: NEW }), { target: 'e5' }, OLD);

  assert.equal(out.code, 'REFS_STALE');
  assert.equal(out.staleRef, 'e5');
  assert.match(out.error, /e5/, 'the message names the ref that went stale');
  assert.match(out.error, /page_snapshot/, 'and says how to recover');
  // The literal phrase is the agent-facing contract for this failure, and only the
  // 36-minute integration sweep asserted it. Pinned here too, because this message
  // was rewritten once and silently dropped it.
  assert.match(out.error, /stale ref/, 'the "stale ref" wording was dropped');
  assert.equal(/element not found/.test(out.error), false,
    'the generic message is REPLACED — leaving it invites the wrong next move');
});

test('an unchanged document leaves the original error alone', () => {
  const m = loadStaleness();
  const out = m.annotateStaleRef(fail({ docId: OLD }), { target: 'e5' }, OLD);
  assert.equal(out.code, undefined);
  assert.equal(out.error, 'element not found');
});

test('an unknown docId is unknown, never "changed"', () => {
  const m = loadStaleness();
  // No docId in the response (browser too old, or the API was unreachable).
  assert.equal(m.annotateStaleRef(fail(), { target: 'e5' }, OLD).code, undefined);
  // No baseline recorded (no snapshot yet, or the SW dropped it).
  assert.equal(m.annotateStaleRef(fail({ docId: NEW }), { target: 'e5' }, undefined).code,
    undefined);
});

test('a successful call is never rewritten, whatever the document did', () => {
  const m = loadStaleness();
  const ok = { ok: true, docId: NEW };
  const out = m.annotateStaleRef(ok, { target: 'e5' }, OLD);
  assert.equal(out.code, undefined, 'a click that WORKED must not be reported as stale');
  assert.equal(out.ok, true);
});

test('only ref targets are diagnosed; selectors and names survive a navigation', () => {
  const m = loadStaleness();
  for (const target of ['#submit', 'Log in', 'button.primary', '', 'e5x', 'xe5']) {
    const out = m.annotateStaleRef(fail({ docId: NEW }), { target }, OLD);
    assert.equal(out.code, undefined, `${JSON.stringify(target)} is not a ref`);
  }
  assert.equal(m.targetsARef({ target: 'e5' }), true);
  assert.equal(m.targetsARef({ target: 'e12345' }), true);
  assert.equal(m.targetsARef({}), false);
  assert.equal(m.targetsARef(null), false);
});

test('the baseline key separates frames of the same tab, and 0 is the default frame', () => {
  const m = loadStaleness();
  assert.equal(m.snapshotDocKey(7, 0), m.snapshotDocKey(7, undefined));
  assert.equal(m.snapshotDocKey(7, 0), m.snapshotDocKey(7, null));
  assert.notEqual(m.snapshotDocKey(7, 0), m.snapshotDocKey(7, 3));
  assert.notEqual(m.snapshotDocKey(7, 0), m.snapshotDocKey(70, 0));
});

// ---- ARMING: runAutomation records the baseline and consults it ---------------------

test('a snapshot records the baseline, and a later ref failure is diagnosed against it', async () => {
  const m = loadArming([
    envelope({ ok: true, docId: OLD }),                       // snapshot, document A
    envelope({ ok: false, error: 'element not found', docId: NEW }),  // click, document B
  ]);

  const snap = await m.runAutomation(7, 'snapshot', {}, undefined);
  assert.equal(snap.ok, true);
  assert.equal(m.SNAPSHOT_DOCS.get(m2key(m, 7)), OLD, 'the snapshot did not arm the baseline');

  const click = await m.runAutomation(7, 'click', { target: 'e5' }, undefined);
  assert.equal(click.code, 'REFS_STALE',
    'the baseline was recorded but never consulted — the arming glue is dead');
  assert.match(click.error, /e5/);
});

test('without a preceding snapshot there is no baseline, so nothing is claimed', async () => {
  const m = loadArming([envelope({ ok: false, error: 'element not found', docId: NEW })]);
  const click = await m.runAutomation(7, 'click', { target: 'e5' }, undefined);
  assert.equal(click.code, undefined, 'a missing baseline must not produce a staleness claim');
  assert.equal(click.error, 'element not found');
});

test('a failure does not re-base, so every stale ref in a batch gets the same answer', async () => {
  const m = loadArming([
    envelope({ ok: true, docId: OLD }),
    envelope({ ok: false, error: 'element not found', docId: NEW }),
    envelope({ ok: false, error: 'element not found', docId: NEW }),
  ]);
  await m.runAutomation(7, 'snapshot', {}, undefined);
  const first = await m.runAutomation(7, 'click', { target: 'e5' }, undefined);
  const second = await m.runAutomation(7, 'click', { target: 'e6' }, undefined);
  assert.equal(first.code, 'REFS_STALE');
  assert.equal(second.code, 'REFS_STALE', 'the second stale ref lost its diagnosis');
  assert.equal(m.SNAPSHOT_DOCS.get(m2key(m, 7)), OLD, 'a failure must not re-base the baseline');
});

test('a fresh snapshot re-bases, so refs from it are not called stale', async () => {
  const m = loadArming([
    envelope({ ok: true, docId: OLD }),
    envelope({ ok: true, docId: NEW }),                                // re-snapshot after nav
    envelope({ ok: false, error: 'element not found', docId: NEW }),   // genuinely absent
  ]);
  await m.runAutomation(7, 'snapshot', {}, undefined);
  await m.runAutomation(7, 'snapshot', {}, undefined);
  const click = await m.runAutomation(7, 'click', { target: 'e5' }, undefined);
  assert.equal(click.code, undefined,
    'an element missing from the CURRENT document is not a stale ref');
  assert.equal(m.SNAPSHOT_DOCS.get(m2key(m, 7)), NEW);
});

test('baselines are per frame, and the frameId is threaded to the injection', async () => {
  const m = loadArming([
    envelope({ ok: true, docId: OLD }),                                // frame 0
    envelope({ ok: false, error: 'element not found', docId: NEW }),   // frame 3, no baseline
  ]);
  await m.runAutomation(7, 'snapshot', {}, 0);
  const click = await m.runAutomation(7, 'click', { target: 'e5' }, 3);
  assert.equal(click.code, undefined, "frame 0's baseline must not diagnose frame 3");
  assert.deepEqual(m.calls.map(c => c.frameId), [0, 3], 'frameId was not passed through');
});

test('the content-side documentId capability is observed from real envelopes only', async () => {
  const m = loadArming([
    { ok: false, error: 'no result from injected automation' },   // not a toolkit envelope
    envelope({ ok: true, docId: OLD }),
    envelope({ ok: true }),                                       // toolkit ran, no docId
  ]);
  await m.runAutomation(7, 'click', { target: '#x' }, undefined);
  assert.equal(m.getApiSupportContent(), null,
    'a transport failure says nothing about API availability and must not latch false');
  await m.runAutomation(7, 'snapshot', {}, undefined);
  assert.equal(m.getApiSupportContent(), true);
  await m.runAutomation(7, 'snapshot', {}, undefined);
  assert.equal(m.getApiSupportContent(), false, 'an envelope without a docId means absent');
});

test('an empty answer (the document was replaced under the call) is not diagnosed as a stale ref', async () => {
  // A click that navigates resolves with nothing: the ref lookup never failed, and the act
  // step reports the navigation instead. Annotating it would tell the agent its ref went
  // stale when the page did what the click asked.
  const m = loadArming([envelope({ ok: true, docId: OLD }), null, { ok: false, error: 'no result from injected automation' }]);
  await m.runAutomation(7, 'snapshot', {}, undefined);
  for (let i = 0; i < 2; i++) {
    const out = await m.runAutomation(7, 'click', { target: 'e5' }, undefined);
    assert.equal(out.code, undefined, `answer ${i}: no REFS_STALE for an empty answer`);
    assert.equal(out.error, 'no result from injected automation');
  }
});

// Key helper: the product owns the key shape, so ask it rather than restating it here.
function m2key(m, tabId) {
  return `${tabId}:0`;
}

// ---- page_eval: the document swapped WHILE the script ran ---------------------------

test('a document replaced mid-eval is reported; an unknown id never is', () => {
  const m = loadStaleness();
  assert.equal(m.evalDocumentChanged(OLD, NEW), true, 'a real swap must be reported');
  assert.equal(m.evalDocumentChanged(OLD, OLD), false);
  // Unknown on either side (browser too old, API unreachable, frame already unloaded).
  for (const [a, b] of [[null, NEW], [OLD, null], [null, null], [undefined, undefined]]) {
    assert.equal(m.evalDocumentChanged(a, b), false,
      `unknown (${a} -> ${b}) must not be reported as a change`);
  }
});

test('the injected documentId expression answers null instead of throwing', () => {
  const m = loadStaleness();
  // No extension APIs at all — the shape a page_eval runs in when the browser is old.
  const noApis = new Function(`
    ${SAFARI_PRELUDE}return ${m.DOC_ID_EXPR};`);
  assert.equal(noApis(), null, 'must not throw into the user script');

  // Present but throwing (the documented behaviour for an unloaded frame).
  const throwing = new Function('browser', `
    ${SAFARI_PRELUDE}return ${m.DOC_ID_EXPR};`);
  assert.equal(throwing({ runtime: { getDocumentId() { throw new Error('unloaded'); } } }), null);

  // Present and working.
  const working = new Function('browser', 'window', `
    ${SAFARI_PRELUDE}return ${m.DOC_ID_EXPR};`);
  assert.equal(working({ runtime: { getDocumentId: () => 'doc-xyz' } }, {}), 'doc-xyz');
});

test('closing a tab releases every frame baseline it held, and only its own', () => {
  const m = loadStaleness();
  m.SNAPSHOT_DOCS.set(m.snapshotDocKey(1, 0), OLD);
  m.SNAPSHOT_DOCS.set(m.snapshotDocKey(1, 4), OLD);
  m.SNAPSHOT_DOCS.set(m.snapshotDocKey(2, 0), OLD);
  // The prefix match must not treat tab 1 as a prefix of tab 12.
  m.SNAPSHOT_DOCS.set(m.snapshotDocKey(12, 0), OLD);

  m.forgetSnapshotDocs(1);

  assert.equal(m.SNAPSHOT_DOCS.has(m.snapshotDocKey(1, 0)), false);
  assert.equal(m.SNAPSHOT_DOCS.has(m.snapshotDocKey(1, 4)), false);
  assert.equal(m.SNAPSHOT_DOCS.has(m.snapshotDocKey(2, 0)), true);
  assert.equal(m.SNAPSHOT_DOCS.has(m.snapshotDocKey(12, 0)), true,
    'tab 12 was dropped by a naive "starts with 1" prefix match');
});

// ---- wait predicates: compiled beside invoke(), never eval'd by the toolkit ---------------
// automation.js is a shared content file that AMO lints, and an eval( call in it is
// DANGEROUS_EVAL on every submission. runAutomation puts the evaluation into the
// executeScript code string instead, beside invoke(), where page_eval's wrapper keeps its
// own; these drive that glue with only the transport faked, and run the produced line the
// way the sandbox would.
function loadCompile(transport) {
  const start = BG_SRC.indexOf('// ---- snapshot ref staleness (documentId)');
  const end = BG_SRC.indexOf('// ---- end automation invoke path', start);
  assert.ok(start >= 0 && end > start, 'arming slice anchors moved');
  const calls = [];
  // eslint-disable-next-line no-new-func
  const mod = new Function('__transport', '__calls', `
    ${SAFARI_PRELUDE}
    ${ACT_EMPTY}
    let CONTENT_DOC_ID_SUPPORT = null;
    // the user's switch for closed shadow roots, read from storage.local by the product
    const readClosedRoots = async () => false;
    const getAutomationSrc = async () => 'AUTOSRC';
    const TAB_NAV = new Map();
    // The toolkit goes in as a file first on Safari; only the invoke string is recorded.
    const executeScriptWithRetry = async (tabId, details) => {
      if (details.file) return [null];
      __calls.push(details);
      return __transport(details);
    };
    ${BG_SRC.slice(start, end)}
    return { runAutomation, compiledArgs };
  `)(transport, calls);
  mod.calls = calls;
  return mod;
}

// Stand-in for the injected toolkit: hands back what invoke() received.
function runInvokeLine(code) {
  assert.ok(code.startsWith('window.__browserplugAuto ? window.__browserplugAuto.invoke('),
    'the invoke string runs only where the toolkit is, and answers null where it is not');
  // eslint-disable-next-line no-new-func
  return new Function('window', 'return ' + code)(
    { __browserplugAuto: { invoke: (method, args) => ({ method, args }) } });
}

test('a wait predicate is compiled beside invoke(); the toolkit gets a function', async () => {
  const m = loadCompile(async () => [{ nodesAtStart: 1, nodesAtEnd: 1, matched: null }]);
  const predicate = '1 + 1 === 2 // a trailing comment must not swallow the wrapper';
  await m.runAutomation(1, 'wait_check', { predicate, gone: false }, 3);
  const code = m.calls[0].code;
  assert.equal(m.calls[0].frameId, 3);
  const seen = runInvokeLine(code);
  assert.equal(seen.method, 'wait_check');
  assert.equal(seen.args.predicate, predicate, 'the string still travels, for the report');
  assert.equal(seen.args.gone, false);
  assert.equal(typeof seen.args.predicateFn, 'function');
  assert.equal(seen.args.predicateFn(), true);
});

test('a predicate that does not parse throws a SyntaxError from predicateFn, not from the injection', async () => {
  // Firefox strips the error name off an injection that fails to parse, so the parse
  // failure has to surface INSIDE the call, where the toolkit classifies it by name.
  const m = loadCompile(async () => [{ nodesAtStart: 1, nodesAtEnd: 1, matched: null }]);
  await m.runAutomation(1, 'wait_check', { predicate: '1 +' });
  const seen = runInvokeLine(m.calls[0].code);
  assert.throws(() => seen.args.predicateFn(), (e) => e.name === 'SyntaxError');
  const thrown = loadCompile(async () => [{ nodesAtStart: 1, nodesAtEnd: 1, matched: null }]);
  await thrown.runAutomation(1, 'wait_check', { predicate: 'nope.not.defined' });
  assert.throws(() => runInvokeLine(thrown.calls[0].code).args.predicateFn(),
    (e) => e.name === 'ReferenceError', 'a run-time throw keeps its own name');
});

test('the toolkit goes in as a file first, for the same frame, and the invoke string follows', async () => {
  const injections = [];
  // eslint-disable-next-line no-new-func
  const m = new Function('__log', `
    ${SAFARI_PRELUDE}
    ${ACT_EMPTY}
    let CONTENT_DOC_ID_SUPPORT = null;
    const readClosedRoots = async () => false;
    const TAB_NAV = new Map();
    const executeScriptWithRetry = async (tabId, details) => { __log.push({ tabId, details }); return [{ nodesAtStart: 1, nodesAtEnd: 1 }]; };
    ${BG_SRC.slice(BG_SRC.indexOf('// ---- snapshot ref staleness (documentId)'), BG_SRC.indexOf('// ---- end automation invoke path'))}
    return { runAutomation };
  `)(injections);
  await m.runAutomation(4, 'snapshot', {}, 2);
  assert.equal(injections.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(injections[0])), { tabId: 4, details: { file: 'automation.js', frameId: 2 } });
  assert.equal(injections[1].details.frameId, 2);
  assert.match(injections[1].details.code, /^window\.__browserplugAuto \? /);
  await m.runAutomation(4, 'snapshot', {});
  assert.equal('frameId' in injections[2].details, false, 'no frame given: the top document, no frameId key');
});

test('a call without a predicate injects plain JSON args', async () => {
  const m = loadCompile(async () => [{ nodesAtStart: 1, nodesAtEnd: 1, ok: true }]);
  await m.runAutomation(1, 'click', { target: '#x' });
  const seen = runInvokeLine(m.calls[0].code);
  assert.equal(seen.method, 'click');
  assert.deepEqual(seen.args, { target: '#x' });
  assert.equal(m.compiledArgs(undefined), '{}');
});

// ---- F2: a file that threw while it loaded ---------------------------------------------------
// tabs.executeScript hides a throw inside an injected FILE: it comes back [null], like a clean
// load (automation.js ends in an IIFE with no value). The toolkit then never exists, and the call
// surfaced much later as "no result from injected automation".

test('an empty answer on a document that was NOT replaced and has no toolkit is a structured injection error naming the file', async () => {
  const m = loadArming([null], { replaced: false, typeofToolkit: 'undefined' });
  await assert.rejects(() => m.runAutomation(7, 'snapshot', {}, undefined), (err) => {
    assert.equal(err.code, 'INJECT_FAILED');
    assert.match(err.message, /automation\.js was injected into the tab but did not define window\.__browserplugAuto/);
    assert.match(err.message, /threw while loading/);
    return true;
  });
  assert.deepEqual(m.probes, ['typeof window.__browserplugAuto']);
});

test('an empty answer with the toolkit present stays the empty answer; so does one after a commit, without asking the page', async () => {
  const present = loadArming([null], { replaced: false, typeofToolkit: 'object' });
  const out = await present.runAutomation(7, 'click', { target: 'e1' }, undefined);
  assert.equal(out.error, 'no result from injected automation');
  assert.equal(present.probes.length, 1, 'the page was asked once');
  const swapped = loadArming([null], { replaced: true, typeofToolkit: 'undefined' });
  const out2 = await swapped.runAutomation(7, 'click', { target: 'e1' }, undefined);
  assert.equal(out2.error, 'no result from injected automation');
  assert.deepEqual(swapped.probes, [], 'a navigation explains the empty answer: nothing to blame the file for');
});

test('the probe goes to the same frame, and a toolkit that answers never costs a probe', async () => {
  const ok = loadArming([envelope({ ok: true })], { replaced: false, typeofToolkit: 'undefined' });
  await ok.runAutomation(7, 'snapshot', {}, 3);
  assert.deepEqual(ok.probes, [], 'a real answer needs no check');
});
