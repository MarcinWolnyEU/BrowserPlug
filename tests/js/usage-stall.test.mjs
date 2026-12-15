// A usage read that gets no answer: every usage store's request timeout and how each view
// words it.
//
// Every store gives a request REQUEST_TIMEOUT_MS (15 s) through AbortSignal.timeout, because
// one that never answered kept the store's single in-flight read pending for good. A timeout
// is reported as `stalled`, which the views answer with "restart the browser", not "sign in".
// These tests drive the stores through a fake global fetch, so what is checked is the request
// the store makes and the way it reads an answer, not a stub that replaces both:
//   * a signal rides every request (without one the stall is never cut off);
//   * no answer at the headers, and headers with a body that never comes, are both `stalled`;
//   * a body that is cut off by the timeout is NOT read as "signed out": OpenAI and Copilot
//     turned an unreadable body into the signed-out answer, which wiped the cached numbers
//     and hid the card;
//   * the views' authState has a branch for it, and says what to do.
// All shared files, so one run covers both trees.
// Run: node --test tests/js/usage-stall.test.mjs   (or: npm run test:js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(__dirname, '../../extension-gecko/vendor');
const read = (file) => readFileSync(path.join(VENDOR, file), 'utf8');

function loadStore(file, name, fetchImpl) {
  const g = {};
  g.globalThis = g;
  // eslint-disable-next-line no-new-func
  new Function('globalThis', read('period-history.js'))(g);
  // eslint-disable-next-line no-new-func
  new Function('globalThis', 'fetch', read(file))(g, fetchImpl);
  return g[name];
}

const timeoutError = () => new DOMException('The operation timed out.', 'TimeoutError');
const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

const STORES = [
  { file: 'anthropic-data.js', name: 'AnthropicData', host: 'claude.ai' },
  { file: 'openai-data.js', name: 'OpenAIData', host: 'chatgpt.com' },
  { file: 'copilot-data.js', name: 'CopilotData', host: 'github.com' },
  { file: 'mistral-data.js', name: 'MistralData', host: 'admin.mistral.ai' },
  { file: 'gemini-data.js', name: 'GeminiData', host: 'gemini.google.com' },
];

for (const { file, name, host } of STORES) {
  test(`${name}: every request carries a timeout signal, and nothing answering is "stalled"`, async () => {
    const calls = [];
    const M = loadStore(file, name, async (url, init) => {
      calls.push({ url: String(url), init });
      throw timeoutError();
    });
    const r = await M.createUsageStore({}).get(true);
    assert.ok(calls.length >= 1, 'the store asked');
    for (const c of calls) {
      assert.ok(c.init && c.init.signal && typeof c.init.signal.aborted === 'boolean',
        `no signal on ${c.url}: a request nobody answers would hold the read for good`);
    }
    assert.equal(r.ok, false);
    assert.equal(r.stalled, true);
    assert.ok(!r.signedOut, "no answer is not a sign-out");
    assert.equal(r.error, `${host} did not answer in 15 s`);
  });

  for (const [label, make] of [['TimeoutError', timeoutError], ['AbortError', abortError]]) {
    test(`${name}: headers that arrive with a body that ${label}s are stalled, not signed out`, async () => {
      const M = loadStore(file, name, async () => ({
        // json() for the JSON stores, text() for Gemini, whose usage page is HTML.
        ok: true, status: 200, json: () => Promise.reject(make()), text: () => Promise.reject(make()),
      }));
      const r = await M.createUsageStore({}).get(true);
      assert.equal(r.ok, false);
      assert.equal(r.stalled, true, 'the body never came: that is a stall');
      assert.ok(!r.signedOut, "and it must not read as a sign-out, which hides the card");
      assert.equal(r.error, `${host} did not answer in 15 s`);
    });
  }

  test(`${name}: any other failure is not a stall`, async () => {
    const M = loadStore(file, name, async () => { throw new TypeError('NetworkError when attempting to fetch'); });
    const r = await M.createUsageStore({}).get(true);
    assert.equal(r.ok, false);
    assert.equal(r.stalled, false);
  });
}

// What an unparseable body means is a per-store question: for these two a body that is not
// JSON is how a signed-out profile answers, and that reading is kept.
for (const { file, name } of STORES.filter(s => s.name === 'OpenAIData' || s.name === 'CopilotData')) {
  test(`${name}: a body that is not JSON still reads as signed out`, async () => {
    const M = loadStore(file, name, async () => ({
      ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    }));
    const r = await M.createUsageStore({}).get(true);
    assert.equal(r.ok, false);
    assert.equal(r.signedOut, true);
    assert.equal(r.stalled, false);
  });
}

// ---- the views' sign-in line ------------------------------------------------------------

function loadView(file, name) {
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = dom.window;
  g.globalThis = g;
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', read(file))(g, g.document, g);
  return g[name];
}

for (const { file, name, host, what } of [
  { file: 'copilot-view.js', name: 'CopilotView', host: 'github.com', what: 'Copilot quota' },
  { file: 'mistral-view.js', name: 'MistralView', host: 'admin.mistral.ai', what: 'Mistral usage' },
  { file: 'gemini-view.js', name: 'GeminiView', host: 'gemini.google.com', what: 'Gemini usage' },
]) {
  test(`${name}.authState: no answer is a stuck connection, with no sign-in button`, () => {
    const V = loadView(file, name);
    const none = V.authState({ ok: false, stalled: true, error: `${host} did not answer in 15 s` }, null);
    assert.equal(none.tone, 'bad');
    assert.equal(none.signIn, false, 'signing in does nothing for a connection that is stuck');
    assert.equal(none.text, `${host} is not answering BrowserPlug.`);
    assert.match(none.help, new RegExp(`^${host.replace(/\./g, '\\.')} did not answer in 15 s\\. If ${host.replace(/\./g, '\\.')} opens normally in a tab`));
    assert.match(none.help, /restart the browser to clear it/);
    assert.match(none.help, new RegExp(`shows no ${what}\\.$`));
    const older = V.authState({ ok: true, stalled: true, stale: true, error: `${host} did not answer in 15 s`,
      chat: { percent: 1, used: 1, total: 100 }, percent: 3 }, null);
    assert.equal(older.signIn, false);
    assert.match(older.help, /keeps showing the last numbers it got\.$/);
  });
}
