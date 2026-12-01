/*
 * extension-gecko/closed-roots.js, the shared module behind Options > Advanced > "Closed
 * shadow roots": the switch that decides whether BrowserPlug reads closed shadow roots.
 *
 * Closed roots are where other extensions draw their overlays (a password manager's account
 * suggestions), so the switch is OFF unless the user turned it on, and nothing but a real
 * `true` in storage.local turns it on. The background reads it through `createReader`; the
 * options page binds its checkbox with `init`, `load` and `reset`.
 *
 * The glue in each background.js is tested in closed-roots-glue.test.mjs (both trees); what the
 * toolkit and the read cache do with the switch is in shadow.test.mjs and pageread.test.mjs.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import '../../extension-gecko/closed-roots.js';

const M = globalThis.BrowserplugClosedRoots;
const KEY = 'readClosedShadowRoots';

// A storage.local with the get/set/remove the module uses, and an onChanged that can be fired.
function fakeApi(initial = {}) {
  const local = { ...initial };
  const listeners = [];
  const log = { gets: 0, sets: [], removes: [] };
  const state = { failGet: false, failSet: false };
  const api = {
    storage: {
      local: {
        async get(defaults) {
          log.gets++;
          if (state.failGet) throw new Error('storage unavailable');
          return { ...defaults, ...local };
        },
        async set(items) {
          if (state.failSet) throw new Error('quota');
          log.sets.push(items);
          for (const [k, v] of Object.entries(items)) {
            const oldValue = local[k];
            local[k] = v;
            listeners.forEach((fn) => fn({ [k]: { oldValue, newValue: v } }, 'local'));
          }
        },
        async remove(key) {
          log.removes.push(key);
          const oldValue = local[key];
          delete local[key];
          listeners.forEach((fn) => fn({ [key]: { oldValue } }, 'local'));
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };
  return { api, local, listeners, log, state };
}

test('registers on globalThis, with the key in storage.local', () => {
  assert.ok(M, 'BrowserplugClosedRoots is not registered');
  assert.equal(M.KEY, KEY);
  for (const fn of ['createReader', 'init', 'load', 'reset', 'normalize']) assert.equal(typeof M[fn], 'function', fn);
});

test('only a real true switches it on', () => {
  assert.equal(M.normalize(true), true);
  for (const v of [false, undefined, null, 'true', 'yes', 1, 0, {}, [], [true], NaN, '']) {
    assert.equal(M.normalize(v), false, String(v));
  }
});

test('the reader says off when nothing is stored, and when the stored value is not a boolean true', async () => {
  assert.equal(await M.createReader(fakeApi().api).get(), false);
  for (const v of ['true', 1, 'on', {}]) {
    assert.equal(await M.createReader(fakeApi({ [KEY]: v }).api).get(), false, JSON.stringify(v));
  }
  assert.equal(await M.createReader(fakeApi({ [KEY]: true }).api).get(), true);
});

test('the reader reads storage once and keeps the answer until storage says it changed', async () => {
  const { api, log } = fakeApi({ [KEY]: true });
  const reader = M.createReader(api);
  assert.equal(await reader.get(), true);
  assert.equal(await reader.get(), true);
  assert.equal(log.gets, 1, 'a call does not pay for a storage read each time');
});

test('a change in Options reaches the next call with no reload, in both directions', async () => {
  const { api } = fakeApi();
  const reader = M.createReader(api);
  assert.equal(await reader.get(), false);
  await api.storage.local.set({ [KEY]: true });
  assert.equal(await reader.get(), true);
  await api.storage.local.set({ [KEY]: false });
  assert.equal(await reader.get(), false);
  await api.storage.local.set({ [KEY]: true });
  await api.storage.local.remove(KEY);          // Reset to defaults
  assert.equal(await reader.get(), false, 'removing the key is off');
});

test('another key, or another storage area, changes nothing', async () => {
  const { api, listeners } = fakeApi({ [KEY]: true });
  const reader = M.createReader(api);
  assert.equal(await reader.get(), true);
  listeners.forEach((fn) => fn({ [KEY]: { newValue: false } }, 'sync'));
  listeners.forEach((fn) => fn({ somethingElse: { newValue: false } }, 'local'));
  assert.equal(await reader.get(), true, 'a sync value of the same name is not this switch');
});

test('a failed read answers off and is tried again, never cached', async () => {
  const { api, state, log } = fakeApi({ [KEY]: true });
  const reader = M.createReader(api);
  state.failGet = true;
  assert.equal(await reader.get(), false, 'unreadable is off');
  state.failGet = false;
  assert.equal(await reader.get(), true, 'and the next call reads again');
  assert.equal(log.gets, 2);
});

// ---- the card in Options > Advanced -------------------------------------------------------

function card(initial) {
  const dom = new JSDOM('<!DOCTYPE html><body><input type="checkbox" id="readClosedShadowRoots"></body>');
  const f = fakeApi(initial);
  globalThis.document = dom.window.document;
  globalThis.browser = f.api;
  const statuses = [];
  M.init({ showStatus: (message, type) => statuses.push([message, type]) });
  return { ...f, box: dom.window.document.getElementById('readClosedShadowRoots'), statuses };
}
const flip = (box, checked) => { box.checked = checked; box.dispatchEvent(new box.ownerDocument.defaultView.Event('change')); };
const settle = () => new Promise((r) => setTimeout(r, 0));

test('the card is unticked by default, shows what is stored, and saves a change to storage.local', async () => {
  const c = card();
  await M.load();
  assert.equal(c.box.checked, false, 'off by default');
  flip(c.box, true);
  await settle();
  assert.deepEqual(c.log.sets, [{ [KEY]: true }]);
  assert.match(c.statuses[0][0], /will be read/);
  flip(c.box, false);
  await settle();
  assert.deepEqual(c.log.sets.at(-1), { [KEY]: false });
  assert.match(c.statuses.at(-1)[0], /will not be read/);

  const stored = card({ [KEY]: true });
  await M.load();
  assert.equal(stored.box.checked, true);
});

test('a save that fails is reported and puts the box back', async () => {
  const c = card();
  await M.load();
  c.state.failSet = true;
  flip(c.box, true);
  await settle();
  assert.equal(c.box.checked, false, 'the box shows what is stored');
  assert.equal(c.statuses.at(-1)[1], 'error');
  assert.match(c.statuses.at(-1)[0], /not saved: quota/);
});

test('Reset to defaults removes the key, so a fresh read says off', async () => {
  const c = card({ [KEY]: true });
  await M.reset();
  assert.deepEqual(c.log.removes, [KEY]);
  assert.equal('readClosedShadowRoots' in c.local, false);
});
