/*
 * Shadow DOM reach in extension-gecko/automation.js (the toolkit both trees share).
 *
 * querySelectorAll, closest, contains, parentElement and getElementById all stop at a
 * shadow root's edge, so a page built from web components reads as a page with no controls
 * unless the walk crosses it: page_snapshot would list nothing inside them and no page_act
 * target could name them. These tests pin what the walk reaches, how an element inside a root is named
 * and found again, and what it reports when it cannot go further, limit by limit.
 *
 * jsdom supports attachShadow, getRootNode, :defined and ShadowRoot.activeElement. It has
 * no layout, so getClientRects is stubbed the way automation.test.mjs does it, except that
 * the stub climbs out of a shadow root through its host, as a real layout would.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const AUTOMATION_SRC = fs.readFileSync(
  new URL('../../extension-gecko/automation.js', import.meta.url), 'utf-8');

// What a browser lets an extension do about a CLOSED root:
//   'gecko'   Element.openOrClosedShadowRoot, a property on every element (Firefox)
//   'chrome'  chrome.dom.openOrClosedShadowRoot(el), a function (Chromium)
//   (none)    nothing: a closed root cannot be told from no root
// Whether the user has allowed closed roots (Options > Advanced) is the third argument of
// invoke. A test that names a closedApi means to read closed roots, so its calls carry the
// switch on unless it says closedRoots: false; a call can still pass its own env.
function makeAuto(html, { setup, closedApi, closedRoots } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`,
    { runScripts: 'outside-only', url: 'http://localhost/test' });
  const win = dom.window;

  function hostOf(n) {
    return n.parentElement || (n.parentNode && n.parentNode.nodeType === 11 ? n.parentNode.host : null);
  }
  function rects() {
    let n = this;
    while (n && n.nodeType === 1) {
      const cs = win.getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return [];
      n = hostOf(n);
    }
    return [{ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0 }];
  }
  win.Element.prototype.getClientRects = rects;
  win.Element.prototype.getBoundingClientRect = function () {
    return rects.call(this)[0] || { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 };
  };
  win.HTMLElement.prototype.scrollIntoView = function () {};

  if (closedApi) {
    const roots = new WeakMap();
    const attach = win.Element.prototype.attachShadow;
    win.Element.prototype.attachShadow = function (init) {
      const r = attach.call(this, init);
      roots.set(this, r);
      return r;
    };
    if (closedApi === 'gecko') {
      Object.defineProperty(win.Element.prototype, 'openOrClosedShadowRoot', {
        get() { return roots.get(this) || null; }, configurable: true,
      });
    } else {
      win.chrome = { dom: { openOrClosedShadowRoot: (el) => roots.get(el) || null } };
    }
  }
  if (setup) setup(win);
  win.eval(AUTOMATION_SRC);
  const auto = win.__browserplugAuto;
  const allowed = closedRoots === undefined ? !!closedApi : closedRoots;
  const invoke = auto.invoke;
  auto.invoke = (method, args, env) => invoke(method, args, env === undefined && allowed ? { readClosedRoots: true } : env);
  return auto;
}

function winOf(auto) {
  return auto.resolveAll({ selector: '*' })[0].ownerDocument.defaultView;
}

// A custom element whose shadow root is filled from `template`.
function defineWidget(win, tag, template, mode = 'open') {
  win.customElements.define(tag, class extends win.HTMLElement {
    connectedCallback() {
      if (this.shadowRoot || this.__attached) return;
      this.__attached = true;
      this.attachShadow({ mode }).innerHTML = template;
    }
  });
}

// Array.from: an array built inside the jsdom realm has a different prototype than this realm's
const names = (snap) => Array.from(snap.elements, e => e.name);

// ---- what the walk reaches -----------------------------------------------------------

test('snapshot lists elements inside open shadow roots, in document order', async () => {
  const auto = makeAuto(`
    <button id="top">Top</button>
    <my-card id="c1"></my-card>
    <button id="mid">Middle</button>
    <my-card id="c2"></my-card>
    <button id="bottom">Bottom</button>`, {
    setup(win) { defineWidget(win, 'my-card', '<button class="go">Go</button><a href="/x">More</a>'); },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.equal(snap.ok, true);
  assert.deepEqual(names(snap), ['Top', 'Go', 'More', 'Middle', 'Go', 'More', 'Bottom'],
    'each root\'s content sits where its host does, not after the whole light tree');
  assert.equal(snap.shadowLimits, undefined, 'nothing was left out, so nothing is reported');
});

test('nested roots are walked, and an element names the host whose root holds it', async () => {
  const auto = makeAuto(`<outer-box id="o"></outer-box>`, {
    setup(win) {
      defineWidget(win, 'outer-box', '<inner-box id="i"></inner-box>');
      defineWidget(win, 'inner-box', '<button id="deep">Deep</button>');
    },
  });
  const snap = await auto.invoke('snapshot', {});
  const deep = snap.elements.find(e => e.name === 'Deep');
  assert.ok(deep, 'an element two roots down is listed');
  assert.equal(deep.selector, '#deep');
  assert.equal(deep.shadowHost, '#i', 'the selector is only good inside this host\'s root');
});

test('a host with no light children is named from what its root shows', async () => {
  const auto = makeAuto(`<x-login id="l" tabindex="0"></x-login>`, {
    setup(win) { defineWidget(win, 'x-login', '<span>Log in</span>'); },
  });
  const snap = await auto.invoke('snapshot', {});
  const host = snap.elements.find(e => e.selector === '#l');
  assert.equal(host.name, 'Log in');
});

test('forms mode reaches inputs, radios and buttons inside roots', async () => {
  const auto = makeAuto(`<x-form></x-form>`, {
    setup(win) {
      defineWidget(win, 'x-form', `
        <label for="e">Email</label><input id="e" type="text" value="a@b.c">
        <label><input type="radio" name="plan" value="free" checked> Free</label>
        <label><input type="radio" name="plan" value="pro"> Pro</label>
        <button type="button">Save</button>`);
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'forms' });
  assert.equal(snap.inputs.length, 1);
  assert.equal(snap.inputs[0].label, 'Email');
  assert.equal(snap.inputs[0].value, 'a@b.c');
  assert.equal(snap.radioGroups[0].name, 'plan');
  assert.equal(snap.radioGroups[0].options.length, 2);
  assert.equal(snap.buttons[0].label, 'Save');
});

test('an element in a root under display:none is hidden, as it is in the page', async () => {
  const auto = makeAuto(`<x-panel style="display:none"></x-panel><x-panel id="shown"></x-panel>`, {
    setup(win) { defineWidget(win, 'x-panel', '<button>Panel button</button>'); },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.equal(snap.elements.length, 1, 'only the visible host\'s button');
  const all = await auto.invoke('snapshot', { dedupe: false, includeHidden: true });
  assert.equal(all.elements.length, 2);
  assert.equal(all.elements[0].visible, false);
});

test('a label and an aria-labelledby resolve inside their own root', async () => {
  const auto = makeAuto(`<label for="n">Light label</label><x-f></x-f>`, {
    setup(win) {
      defineWidget(win, 'x-f', `
        <label for="n">Shadow label</label><input id="n" type="text">
        <span id="t">Described by</span><input id="m" type="text" aria-labelledby="t">`);
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(names(snap), ['Shadow label', 'Described by'],
    'an id never crosses a root: the document\'s label for="n" is not this input\'s');
});

test('a selector for an element in a root is valid inside that root, with nth-of-type at its top', async () => {
  const auto = makeAuto(`<x-list id="l"></x-list>`, {
    setup(win) { defineWidget(win, 'x-list', '<button>One</button><button>Two</button><div><button>Three</button></div>'); },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const bySel = Object.fromEntries(snap.elements.map(e => [e.name, e.selector]));
  assert.equal(bySel.One, 'button:nth-of-type(1)');
  assert.equal(bySel.Two, 'button:nth-of-type(2)');
  assert.equal(bySel.Three, 'div > button');
  const again = await auto.invoke('click', { selector: bySel.Two });
  assert.equal(again.ok, true);
  assert.equal(again.target.name, 'Two', 'the selector the snapshot printed finds the same element');
});

// ---- every act action reaches an element in a root ------------------------------------

const FORM_WIDGET = `
  <input id="name" name="name" type="text">
  <input id="ro" name="ro" type="text" readonly value="fixed">
  <input id="agree" name="agree" type="checkbox">
  <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
  <button id="go" type="button">Go</button>`;

async function refsOf(auto) {
  const snap = await auto.invoke('snapshot', { mode: 'forms' });
  const out = {};
  out.name = snap.inputs.find(i => i.label === 'name').ref;
  out.agree = snap.checkboxGroups[0].options[0].ref;
  out.size = snap.selects[0].ref;
  out.go = snap.buttons[0].ref;
  return out;
}

test('a ref taken inside a root drives click, fill, check, select, hover, scroll, press and rect', async () => {
  const auto = makeAuto(`<x-form id="f"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', FORM_WIDGET); },
  });
  const win = winOf(auto);
  const root = win.document.getElementById('f').shadowRoot;
  const r = await refsOf(auto);

  let clicks = 0;
  root.getElementById('go').addEventListener('click', () => { clicks++; });
  assert.equal((await auto.invoke('click', { ref: r.go })).ok, true);
  assert.equal(clicks, 1, 'the click event reached the listener inside the root');

  const filled = await auto.invoke('fill', { ref: r.name, value: 'Ada' });
  assert.equal(filled.ok, true);
  assert.equal(root.getElementById('name').value, 'Ada');

  assert.equal((await auto.invoke('check', { ref: r.agree, value: true })).ok, true);
  assert.equal(root.getElementById('agree').checked, true);

  const sel = await auto.invoke('select', { ref: r.size, value: 'l' });
  assert.equal(sel.ok, true);
  assert.equal(root.getElementById('size').value, 'l');

  assert.equal((await auto.invoke('hover', { ref: r.go })).ok, true);
  assert.equal((await auto.invoke('scroll', { ref: r.go })).ok, true);

  let keys = 0;
  root.getElementById('name').addEventListener('keydown', () => { keys++; });
  const pressed = await auto.invoke('press', { ref: r.name, key: 'Enter' });
  assert.equal(pressed.ok, true);
  assert.equal(keys, 1);

  const rect = await auto.invoke('rect', { ref: r.go });
  assert.equal(rect.ok, true);
  assert.equal(rect.target.name, 'Go');

  const ready = await auto.invoke('wait_check', { selector: r.go });
  assert.equal(ready.matched, 'selector', 'a wait can name the ref too');
});

test('a CSS selector falls back to the roots when the document has no match', async () => {
  const auto = makeAuto(`<x-form id="f"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', FORM_WIDGET); },
  });
  const root = winOf(auto).document.getElementById('f').shadowRoot;
  const filled = await auto.invoke('fill', { selector: '#name', value: 'Grace' });
  assert.equal(filled.ok, true);
  assert.equal(root.getElementById('name').value, 'Grace');
  const viaTarget = await auto.invoke('fill', { target: 'input[type=text]:not([readonly])', value: 'Hopper' });
  assert.equal(viaTarget.ok, true);
  assert.equal(root.getElementById('name').value, 'Hopper');
});

test('the document\'s own match wins over a root\'s, and the roots are not searched then', async () => {
  const auto = makeAuto(`<button id="go">Light go</button><x-form id="f"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', FORM_WIDGET); },
  });
  const matched = auto.resolveAll({ selector: '#go' });
  assert.equal(matched.length, 1);
  assert.equal(matched[0].textContent, 'Light go');
  // and a selector only a root can answer still finds it
  assert.equal(auto.resolveAll({ selector: '#agree' }).length, 1);
});

test('an invalid selector still matches nothing instead of throwing through the fallback', async () => {
  const auto = makeAuto(`<x-form></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', FORM_WIDGET); },
  });
  const res = await auto.invoke('click', { selector: '###' });
  assert.equal(res.ok, false);
  assert.match(res.error, /No element matched/);
});

test('accessible-name text targets reach elements in roots, and role narrows them', async () => {
  const auto = makeAuto(`<button>Go home</button><x-form></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', '<button>Go deeper</button><a href="/x">Go away</a>'); },
  });
  const deeper = await auto.invoke('click', { target: 'Go deeper' });
  assert.equal(deeper.ok, true);
  assert.equal(deeper.target.name, 'Go deeper');
  const link = await auto.invoke('click', { text: 'Go', role: 'link' });
  assert.equal(link.target.name, 'Go away');
});

test('within may name a host: the search then runs inside its root', async () => {
  const auto = makeAuto(`
    <x-form id="a"></x-form><x-form id="b"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', '<button>Go</button>'); },
  });
  const win = winOf(auto);
  const inB = win.document.getElementById('b').shadowRoot.querySelector('button');
  let hit = null;
  win.document.getElementById('a').shadowRoot.querySelector('button').addEventListener('click', () => { hit = 'a'; });
  inB.addEventListener('click', () => { hit = 'b'; });
  const res = await auto.invoke('click', { target: 'Go', within: '#b' });
  assert.equal(res.ok, true);
  assert.equal(hit, 'b');
});

test('within contains an element across a root: a ref inside the host is inside it', async () => {
  const auto = makeAuto(`<x-form id="a"></x-form><x-form id="b"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', '<button>Go</button>'); },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const inA = snap.elements[0].ref;
  assert.equal((await auto.invoke('click', { ref: inA, within: '#a' })).ok, true);
  const miss = await auto.invoke('click', { ref: inA, within: '#b' });
  assert.equal(miss.ok, false);
  assert.match(miss.error, /NOT inside within "#b"/);
});

test('snapshot root may be a host: the snapshot starts inside its root', async () => {
  const auto = makeAuto(`<button>Outside</button><x-form id="f"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', '<button>Inside</button>'); },
  });
  const snap = await auto.invoke('snapshot', { root: '#f' });
  assert.deepEqual(names(snap), ['Inside']);
  const byRootSelectorInRoot = await auto.invoke('snapshot', { root: 'button' });
  assert.equal(byRootSelectorInRoot.ok, true);
});

test('click reports a change that happened only inside a root', async () => {
  const auto = makeAuto(`<x-counter id="c"></x-counter>`, {
    setup(win) { defineWidget(win, 'x-counter', '<button id="add">Add</button><ul id="list"></ul>'); },
  });
  const win = winOf(auto);
  const root = win.document.getElementById('c').shadowRoot;
  root.getElementById('add').addEventListener('click', () => {
    for (let i = 0; i < 3; i++) root.getElementById('list').appendChild(win.document.createElement('li'));
  });
  await auto.invoke('snapshot', {});
  const res = await auto.invoke('click', { target: 'Add' });
  assert.equal(res.ok, true);
  assert.equal(res.domChanged, true, 'a document-wide observer never sees inside a root');
  assert.equal(res.structuralChange, true);
  assert.equal(res.nodesAdded, 3);
  assert.equal(res.nodesAtEnd - res.nodesAtStart, 3, 'and the element count includes the root\'s elements');
});

test('the element count includes roots that exist before the first step', async () => {
  const auto = makeAuto(`<x-list></x-list>`, {
    setup(win) { defineWidget(win, 'x-list', '<i></i><i></i><i></i>'); },
  });
  // inspect is what a step is measured against; a click, fill, press and the rest start from
  // the same count. A call that measures no delta (page_state, a poll) does not walk for it.
  const state = await auto.invoke('inspect', {});
  const light = winOf(auto).document.getElementsByTagName('*').length;
  assert.equal(state.nodesAtStart, light + 3, 'the first call already counts the three in the root');
  assert.equal(state.nodesAtStart, state.nodesAtEnd);
});

test('a click on a toggle in a root reads its state back; a host wrapping the input counts too', async () => {
  const auto = makeAuto(`<x-check id="c"></x-check><x-box id="b" tabindex="0"></x-box>`, {
    setup(win) {
      defineWidget(win, 'x-check', '<label><input type="checkbox" id="cb"> Accept</label>');
      defineWidget(win, 'x-box', '<input type="checkbox" id="wrapped">');
      // a component library's checkbox: the host takes the click and flips the input inside
      win.document.addEventListener('click', (e) => {
        if (e.target.id !== 'b') return;
        const cb = e.target.shadowRoot.getElementById('wrapped');
        cb.checked = !cb.checked;
      });
    },
  });
  const viaLabel = await auto.invoke('click', { target: 'Accept' });
  assert.equal(viaLabel.ok, true);
  assert.equal(viaLabel.control.kind, 'native');
  assert.equal(viaLabel.control.checked, true);
  const viaHost = await auto.invoke('click', { selector: '#b' });
  assert.equal(viaHost.ok, true, 'the host\'s only checkbox is the control behind the click');
  assert.equal(viaHost.control.via, 'descendant');
  assert.equal(viaHost.control.checked, true);
});

test('an aria toggle found by climbing out of a root: closest crosses the host', async () => {
  const auto = makeAuto(`<x-switch id="s" role="switch" aria-checked="false" tabindex="0"></x-switch>`, {
    setup(win) {
      defineWidget(win, 'x-switch', '<span id="knob">knob</span>');
      win.addEventListener('click', (e) => {
        const host = win.document.getElementById('s');
        host.setAttribute('aria-checked', host.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      });
    },
  });
  const knob = winOf(auto).document.getElementById('s').shadowRoot.getElementById('knob');
  const res = await auto.invoke('click', { selector: '#knob' });
  assert.equal(res.ok, true);
  assert.equal(res.control.via, 'ancestor');
  assert.equal(res.control.checked, true);
  assert.ok(knob.isConnected);
});

test('a dialog that opens inside a root counts as a dialog opening', async () => {
  const auto = makeAuto(`<x-modal id="m"></x-modal>`, {
    setup(win) { defineWidget(win, 'x-modal', '<button id="open">Open</button><div id="dlg" hidden></div>'); },
  });
  const root = winOf(auto).document.getElementById('m').shadowRoot;
  root.getElementById('open').addEventListener('click', () => {
    const d = root.getElementById('dlg');
    d.hidden = false;
    d.setAttribute('role', 'dialog');
  });
  const res = await auto.invoke('click', { target: 'Open' });
  assert.equal(res.dialogOpened, true);
});

test('press with no target keys the focused element inside a root, not the host', async () => {
  const auto = makeAuto(`<x-form id="f"></x-form>`, {
    setup(win) { defineWidget(win, 'x-form', '<input id="name" type="text">'); },
  });
  const win = winOf(auto);
  const input = win.document.getElementById('f').shadowRoot.getElementById('name');
  input.focus();
  let target = null;
  input.addEventListener('keydown', (e) => { target = e.target; });
  const res = await auto.invoke('press', { key: 'Enter' });
  assert.equal(res.ok, true);
  assert.equal(res.target.tag, 'input');
  assert.equal(target, input);
});

test('wait_check sees a selector and text that only a root holds, and gone tracks them', async () => {
  const auto = makeAuto(`<x-toast id="t"></x-toast>`, {
    setup(win) { defineWidget(win, 'x-toast', '<div class="msg">Saved</div>'); },
  });
  const present = await auto.invoke('wait_check', { selector: '.msg' });
  assert.equal(present.matched, 'selector');
  assert.equal(present.selectorMatchCount, 1);
  const text = await auto.invoke('wait_check', { textContains: 'Saved' });
  assert.equal(text.matched, 'text', 'text on screen inside a root counts as page text');
  const root = winOf(auto).document.getElementById('t').shadowRoot;
  root.querySelector('.msg').remove();
  const gone = await auto.invoke('wait_check', { selector: '.msg', gone: true });
  assert.equal(gone.matched, 'selector');
  const textGone = await auto.invoke('wait_check', { textContains: 'Saved', gone: true });
  assert.equal(textGone.matched, 'text');
});

test('inspect counts a selector across the document and every root', async () => {
  const auto = makeAuto(`<li class="row">light</li><x-list></x-list><x-list></x-list>`, {
    setup(win) { defineWidget(win, 'x-list', '<li class="row">a</li><li class="row">b</li>'); },
  });
  const res = await auto.invoke('inspect', { count: ['.row', '.none'] });
  assert.equal(res.counts[0].count, 5);
  assert.equal(res.counts[1].count, 0);
});

// ---- records ----------------------------------------------------------------------------

function cardsTemplate(n) {
  return Array.from({ length: n }, (_, i) =>
    `<li><a href="/p/${i}"><h3>Phone ${i}</h3></a><span class="price">${100 + i},99 zł</span></li>`).join('');
}

test('records finds cards that are custom elements keeping their content in a root', async () => {
  const auto = makeAuto(`<div id="grid"></div>`, {
    setup(win) {
      defineWidget(win, 'product-card', `
        <a href="/p"><h3>Title</h3></a><span class="price">49,99 zł</span>`);
      const grid = win.document.getElementById('grid');
      for (let i = 0; i < 6; i++) grid.appendChild(win.document.createElement('product-card'));
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 6);
  assert.equal(snap.records[0].title, 'Title');
  assert.equal(snap.records[0].price.value, 49.99);
  assert.equal(snap.records[0].link, 'http://localhost/p');
});

test('records finds a grid that lives inside a root', async () => {
  const auto = makeAuto(`<x-results></x-results>`, {
    setup(win) { defineWidget(win, 'x-results', `<ul id="grid">${cardsTemplate(8)}</ul>`); },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 8);
  assert.equal(snap.records[3].title, 'Phone 3');
  assert.equal(snap.records[3].price.value, 103.99);
  assert.equal(snap.detection.method, 'auto');
  assert.match(snap.detection.containerSelector, /#grid|x-results/);
});

test('records with item_selector reaches cards in roots when the document has none', async () => {
  const auto = makeAuto(`<x-results></x-results>`, {
    setup(win) { defineWidget(win, 'x-results', `<ul>${cardsTemplate(4)}</ul>`); },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records', item_selector: 'li' });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 4);
});

// ---- closed roots ------------------------------------------------------------------------

function closedWidget(win) { defineWidget(win, 'x-secret', '<button id="inside">Inside</button>', 'closed'); }

test('a closed root is walked where the browser lets an extension read it (Firefox)', async () => {
  const auto = makeAuto(`<x-secret id="s"></x-secret>`, { closedApi: 'gecko', setup: closedWidget });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(names(snap), ['Inside']);
  assert.equal(snap.shadowLimits, undefined);
  assert.equal((await auto.invoke('click', { selector: '#inside' })).ok, true);
});

test('a closed root is walked through chrome.dom where that exists (Chromium)', async () => {
  const auto = makeAuto(`<x-secret id="s"></x-secret>`, { closedApi: 'chrome', setup: closedWidget });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(names(snap), ['Inside']);
  assert.equal(snap.shadowLimits, undefined);
});

test('with no way to read a closed root, a host that looks like one is reported as its own limit', async () => {
  const auto = makeAuto(`<x-secret id="s"></x-secret><button>Visible</button>`, { setup: closedWidget });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(names(snap), ['Visible']);
  assert.deepEqual(JSON.parse(JSON.stringify(snap.shadowLimits)), [{ limit: 'closed', count: 1 }]);
});

test('a custom element that merely renders nothing is not mistaken for a closed host', async () => {
  const auto = makeAuto(`
    <x-undefined></x-undefined>
    <x-text>has text</x-text>
    <x-kids><b>kid</b></x-kids>
    <x-plain></x-plain>
    <button>Visible</button>`, {
    setup(win) {
      for (const tag of ['x-text', 'x-kids']) win.customElements.define(tag, class extends win.HTMLElement {});
      // a defined element with no children and no text is the one shape that is suspect;
      // x-undefined is not defined, so it is just an unknown element
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.shadowLimits, undefined);
});

// ---- the limits, one by one --------------------------------------------------------------

const limitsOf = (res) => JSON.parse(JSON.stringify(res.shadowLimits || []));

test('depth: roots nested past the cap are not entered, and the limit says its cap', async () => {
  const auto = makeAuto('', {
    setup(win) {
      let host = win.document.createElement('div');
      win.document.body.appendChild(host);
      for (let i = 1; i <= 12; i++) {
        const root = host.attachShadow({ mode: 'open' });
        const inner = win.document.createElement('div');
        inner.innerHTML = `<button>Level ${i}</button>`;
        root.appendChild(inner);
        host = inner;
      }
    },
  });
  const snap = await auto.invoke('snapshot', {});
  const got = names(snap);
  assert.ok(got.includes('Level 1') && got.includes('Level 10'), 'ten levels are read');
  assert.ok(!got.includes('Level 11') && !got.includes('Level 12'), 'what lies beyond the cap is not');
  assert.deepEqual(limitsOf(snap), [{ limit: 'depth', cap: 10, count: 1 }]);
});

test('roots: roots past the count cap are not entered, and the limit counts them', async () => {
  const auto = makeAuto('', {
    setup(win) {
      for (let i = 0; i < 1005; i++) {
        const h = win.document.createElement('div');
        win.document.body.appendChild(h);
        h.attachShadow({ mode: 'open' }).innerHTML = `<button>b${i}</button>`;
      }
    },
  });
  const snap = await auto.invoke('snapshot', { max: 5000, dedupe: false });
  assert.equal(snap.elements.length, 1000, 'exactly the cap\'s worth of roots were walked');
  assert.deepEqual(limitsOf(snap), [{ limit: 'roots', cap: 1000, count: 5 }]);
});

test('scan: a document longer than the element budget is not scanned to its end', async () => {
  const auto = makeAuto('', {
    setup(win) {
      const frag = win.document.createDocumentFragment();
      for (let i = 0; i < 100010; i++) frag.appendChild(win.document.createElement('i'));
      win.document.body.appendChild(frag);
      const late = win.document.createElement('div');
      win.document.body.appendChild(late);
      late.attachShadow({ mode: 'open' }).innerHTML = '<button>Late</button>';
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(names(snap), [], 'the root after the budget was never looked for');
  assert.deepEqual(limitsOf(snap), [{ limit: 'scan', cap: 100000 }]);
});

test('scan: a document that exactly fills the budget hits nothing', async () => {
  // the cap trips on an element that is NOT scanned, never on the last one that is
  const auto = makeAuto('', {
    setup(win) {
      const frag = win.document.createDocumentFragment();
      for (let i = 0; i < 99990; i++) frag.appendChild(win.document.createElement('i'));
      win.document.body.appendChild(frag);
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.shadowLimits, undefined);
});

test('records: a document over the budget and roots with no budget left are two limits', async () => {
  const auto = makeAuto(`<ul id="grid">${cardsTemplate(8)}</ul>`, {
    setup(win) {
      // 20,000 elements of the document fill the records budget; one root is left over
      const filler = win.document.createDocumentFragment();
      const box = win.document.createElement('div');
      for (let i = 0; i < 20050; i++) box.appendChild(win.document.createElement('i'));
      filler.appendChild(box);
      win.document.body.appendChild(filler);
      const late = win.document.createElement('div');
      win.document.body.appendChild(late);
      late.attachShadow({ mode: 'open' }).innerHTML = '<ul>' + cardsTemplate(5) + '</ul>';
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(snap.ok, true, snap.error);
  assert.deepEqual(limitsOf(snap), [{ limit: 'records', cap: 20000 }, { limit: 'records-shadow', cap: 20000 }]);
});

test('a step that finds nothing carries the limit that may explain it', async () => {
  const auto = makeAuto('', {
    setup(win) {
      for (let i = 0; i < 1003; i++) {
        const h = win.document.createElement('div');
        win.document.body.appendChild(h);
        h.attachShadow({ mode: 'open' }).innerHTML = `<button id="b${i}">b${i}</button>`;
      }
    },
  });
  const click = await auto.invoke('click', { selector: '#b1002' });
  assert.equal(click.ok, false);
  assert.equal(click.error, 'No element matched');
  assert.deepEqual(limitsOf(click), [{ limit: 'roots', cap: 1000, count: 3 }]);
  const fill = await auto.invoke('fill', { target: 'Nope', value: 'x' });
  assert.equal(fill.ok, false);
  assert.deepEqual(limitsOf(fill), [{ limit: 'roots', cap: 1000, count: 3 }]);
  const wait = await auto.invoke('wait_check', { selector: '#b1002' });
  assert.equal(wait.matched, null);
  assert.deepEqual(limitsOf(wait), [{ limit: 'roots', cap: 1000, count: 3 }]);
});

test('every limit is named separately, and a call that hit none says nothing', async () => {
  const quiet = makeAuto(`<button>Plain</button>`);
  const res = await quiet.invoke('click', { target: 'Plain' });
  assert.equal(res.ok, true);
  assert.equal('shadowLimits' in res, false);

  const both = makeAuto('', {
    setup(win) {
      let host = win.document.createElement('div');
      win.document.body.appendChild(host);
      for (let i = 1; i <= 12; i++) {
        const root = host.attachShadow({ mode: 'open' });
        const inner = win.document.createElement('div');
        root.appendChild(inner);
        host = inner;
      }
      defineWidget(win, 'x-secret', '<i></i>', 'closed');
      win.document.body.appendChild(win.document.createElement('x-secret'));
    },
  });
  const snap = await both.invoke('snapshot', {});
  assert.deepEqual(limitsOf(snap).map(l => l.limit), ['depth', 'closed'],
    'a depth limit and a closed root are two lines, not one "incomplete"');
});

test('limits are counted per call: the next call starts clean', async () => {
  const auto = makeAuto('<button>Plain</button>', {
    setup(win) {
      for (let i = 0; i < 1002; i++) {
        const h = win.document.createElement('div');
        win.document.body.appendChild(h);
        h.attachShadow({ mode: 'open' });
      }
    },
  });
  const first = await auto.invoke('snapshot', {});
  assert.equal(limitsOf(first)[0].limit, 'roots');
  const byRef = await auto.invoke('wait_check', { selector: first.elements[0].ref });
  assert.equal(byRef.matched, 'selector');
  assert.equal(byRef.shadowLimits, undefined, 'a ref lookup walks nothing, so it hit nothing');
});

test('a click watches the roots too, so it reports the cap that kept some of them out', async () => {
  const auto = makeAuto('<button>Plain</button>', {
    setup(win) {
      for (let i = 0; i < 1002; i++) {
        const h = win.document.createElement('div');
        win.document.body.appendChild(h);
        h.attachShadow({ mode: 'open' });
      }
    },
  });
  const res = await auto.invoke('click', { target: 'Plain' });
  assert.equal(res.ok, true);
  assert.deepEqual(limitsOf(res), [{ limit: 'roots', cap: 1000, count: 2 }]);
});

// ---- counting, text nodes, first-call limits, records cap, forms groups ------------

test('a root attached after the first call is counted at the START of the next call, not at its end', async () => {
  // A no-op click would report "+50 element nodes" if the root were first met by the click's
  // own walk: the count at the end of the call would hold 50 elements the count at its start
  // did not. The count is refreshed before it is read, every call.
  const auto = makeAuto('<button id="noop">Noop</button><div id="late"></div>');
  await auto.invoke('inspect', {});
  const win = winOf(auto);
  const root = win.document.getElementById('late').attachShadow({ mode: 'open' });
  root.innerHTML = '<div></div>'.repeat(50);
  const click = await auto.invoke('click', { selector: '#noop' });
  assert.equal(click.ok, true);
  assert.equal(click.nodesAtEnd - click.nodesAtStart, 0, 'nothing was added by this click');
});

test('roots a scroll or a key press brought in are in the count the next measurement starts from', async () => {
  const auto = makeAuto('<div id="late"></div>');
  await auto.invoke('inspect', {});
  const win = winOf(auto);
  const before = await auto.invoke('scroll', { to: 'top' });
  win.document.getElementById('late').attachShadow({ mode: 'open' }).innerHTML = '<i></i>'.repeat(40);
  const scrolled = await auto.invoke('scroll', { to: 'top' });
  const measured = await auto.invoke('inspect', {});
  assert.equal(scrolled.nodesAtStart - before.nodesAtEnd, 40, 'the 40 arrived between the two calls');
  assert.equal(measured.nodesAtEnd, scrolled.nodesAtStart, 'and a step that changed nothing nets to zero');
});

test('text that sits directly in a root names a host, matches a text target and satisfies a wait', async () => {
  const auto = makeAuto(`<x-btn id="b" role="button" tabindex="0"></x-btn><div id="status"></div>`, {
    setup(win) {
      const doc = win.document;
      doc.getElementById('b').attachShadow({ mode: 'open' }).innerHTML =
        '<style>:host { display: inline-block }</style>  Submit   order ';
      doc.getElementById('status').attachShadow({ mode: 'open' }).innerHTML = 'Saved successfully';
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.elements[0].name, 'Submit order', 'the style is not the name, the text node is');
  let clicked = 0;
  winOf(auto).document.getElementById('b').addEventListener('click', () => { clicked++; });
  const click = await auto.invoke('click', { text: 'Submit order' });
  assert.equal(click.ok, true);
  assert.equal(clicked, 1);
  const wait = await auto.invoke('wait_check', { textContains: 'Saved successfully' });
  assert.equal(wait.matched, 'text');
});

test('whitespace and comments in a root are not text, and a hidden host shows none', async () => {
  const auto = makeAuto(`<x-a id="a"></x-a><x-a id="h" style="display:none"></x-a>`, {
    setup(win) {
      win.document.getElementById('a').attachShadow({ mode: 'open' }).innerHTML = '   <!-- gone -->\n  ';
      win.document.getElementById('h').attachShadow({ mode: 'open' }).innerHTML = 'Hidden words';
    },
  });
  const hidden = await auto.invoke('wait_check', { textContains: 'Hidden words' });
  assert.equal(hidden.matched, null, 'text in a root under display:none is not on screen');
  const comment = await auto.invoke('wait_check', { textContains: 'gone' });
  assert.equal(comment.matched, null);
});

test('the first call on a document reports only the limits its own walk hit', async () => {
  // A component nested 12 roots deep, far from #f: a snapshot scoped to #f never walks it.
  const auto = makeAuto('<form id="f"><input name="q"></form><div id="deep"></div>', {
    setup(win) {
      let host = win.document.getElementById('deep');
      for (let i = 0; i < 12; i++) {
        const r = host.attachShadow({ mode: 'open' });
        r.innerHTML = '<div></div>';
        host = r.firstChild;
      }
    },
  });
  const first = await auto.invoke('snapshot', { root: '#f' });
  assert.equal(first.elements.length, 1);
  assert.equal(first.shadowLimits, undefined, 'the depth cap was not hit by anything this call read');
  const whole = await auto.invoke('snapshot', {});
  assert.deepEqual(limitsOf(whole).map(l => l.limit), ['depth'], 'a call that does walk it says so');
});

test('records: a light document longer than the budget is the records limit, with no shadow in it', async () => {
  const filler = '<div><span>x</span></div>'.repeat(10100);   // 20200 elements
  const auto = makeAuto(`<ul>${cardsTemplate(5)}</ul>${filler}`);
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.deepEqual(limitsOf(snap), [{ limit: 'records', cap: 20000 }]);
});

test('records: roots the budget had no room for are their own limit, apart from the document\'s', async () => {
  const filler = '<i></i>'.repeat(19968);   // with the list and the host: 19990 of 20000
  const auto = makeAuto(`<ul>${cardsTemplate(5)}</ul>${filler}`, {
    setup(win) {
      const late = win.document.createElement('div');
      win.document.body.appendChild(late);
      late.attachShadow({ mode: 'open' }).innerHTML = '<ul>' + cardsTemplate(5) + '</ul>';
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.deepEqual(limitsOf(snap), [{ limit: 'records-shadow', cap: 20000 }]);
});

test('forms mode keeps one group per root: two identical components are two groups', async () => {
  const auto = makeAuto('<x-p id="a"></x-p><x-p id="b"></x-p>', {
    setup(win) {
      const tpl = '<label><input type="radio" name="size" value="s">S</label>' +
        '<label><input type="radio" name="size" value="m" checked>M</label>' +
        '<label><input type="checkbox" name="extras" value="x">X</label>';
      for (const id of ['a', 'b']) win.document.getElementById(id).attachShadow({ mode: 'open' }).innerHTML = tpl;
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'forms' });
  assert.equal(snap.radioGroups.length, 2, 'one "size" group per component, not one of four options');
  assert.deepEqual(Array.from(snap.radioGroups, g => g.options.length), [2, 2]);
  assert.deepEqual(Array.from(snap.radioGroups, g => g.shadowHost), ['#a', '#b']);
  assert.equal(snap.checkboxGroups.length, 2);
});

test('forms mode leaves a document radio group alone, and names no host for it', async () => {
  const auto = makeAuto('<input type="radio" name="size" value="s"><input type="radio" name="size" value="m">');
  const snap = await auto.invoke('snapshot', { mode: 'forms' });
  assert.equal(snap.radioGroups.length, 1);
  assert.equal(snap.radioGroups[0].shadowHost, undefined);
});

test('reachability asks the root an element lives in, so an overlay inside the root is seen', async () => {
  // jsdom has no hit testing: stub it the way a browser answers. The document's answer for a
  // point inside a component is the host; only the root's own answer names what is on top.
  const auto = makeAuto('<x-c id="h"></x-c>', {
    setup(win) {
      defineWidget(win, 'x-c', '<button id="go">Go</button><div id="overlay" role="dialog">Cover</div>');
      win.document.elementFromPoint = () => win.document.getElementById('h');
      win.ShadowRoot.prototype.elementFromPoint = function () { return this.getElementById('overlay'); };
    },
  });
  // already focused, so the click does not even move focus: nothing at all happens
  winOf(auto).document.getElementById('h').shadowRoot.getElementById('go').focus();
  const res = await auto.invoke('click', { selector: '#go' });
  assert.equal(res.ok, true);
  assert.equal(res.domChanged, false);
  assert.equal(res.reachability.reachable, false, 'the click landed on the overlay, not the button');
  assert.equal(res.reachability.occludedBy.selector, '#overlay');
});

test('reachability is true when the root\'s own answer is a part of the element', async () => {
  const auto = makeAuto('<x-c id="h"></x-c>', {
    setup(win) {
      defineWidget(win, 'x-c', '<button id="go">Go <b>now</b></button>');
      win.document.elementFromPoint = () => win.document.getElementById('h');
      win.ShadowRoot.prototype.elementFromPoint = function () { return this.querySelector('b'); };
    },
  });
  winOf(auto).document.getElementById('h').shadowRoot.getElementById('go').focus();
  const res = await auto.invoke('click', { selector: '#go' });
  assert.equal(res.ok, true);
  assert.equal(res.domChanged, false);
  assert.equal(res.noEffectHint, undefined, 'a hit inside the button is not an occlusion');
});

// ---- security review: names the page controls, and the cost of keeping order ------------------

// jsdom does not give a <form> its named properties, so the page's trick is staged by hand: an
// own property on the instance shadows the prototype's, which is what form.tagName does when
// the form holds <input name="tagName">.
function clobber(el, name, value) {
  Object.defineProperty(el, name, { value: value, configurable: true });
}

test('a form answering openOrClosedShadowRoot with its own controls does not break a Chromium walk', async () => {
  // Chromium has no such property, so the toolkit used to read the instance's: with two
  // inputs of that name it got a RadioNodeList, pushed it as a root and threw on it,
  // and every snapshot and text target on the page failed.
  const auto = makeAuto('<button>Pay now</button><form id="f"><input name="a"><input name="a"></form>', {
    closedApi: 'chrome',
    setup(win) {
      const f = win.document.getElementById('f');
      clobber(f, 'openOrClosedShadowRoot', f.querySelectorAll('input'));   // a list, not a root
      clobber(f.querySelector('input'), 'openOrClosedShadowRoot', f);       // an element, not a root
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.ok, true, snap.error);
  assert.ok(Array.from(snap.elements, e => e.name).includes('Pay now'));
  const click = await auto.invoke('click', { target: 'Pay now' });
  assert.equal(click.ok, true, click.error);
});

test('a clobbered closed-root property does not hide a real root in Firefox either', async () => {
  const auto = makeAuto('<x-c id="h"></x-c>', {
    closedApi: 'gecko',
    setup(win) {
      defineWidget(win, 'x-c', '<button id="in">Inside</button>', 'closed');
    },
  });
  const h = winOf(auto).document.getElementById('h');
  clobber(h, 'openOrClosedShadowRoot', null);
  clobber(h, 'shadowRoot', {});
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(Array.from(snap.elements, e => e.name), ['Inside'], 'the prototype\'s own accessor answers');
});

test('a form answering tagName with a control does not break the selectors of its children', async () => {
  const auto = makeAuto('<form id="f"><button type="button">Pay now</button></form>', {
    setup(win) {
      const f = win.document.getElementById('f');
      clobber(f, 'tagName', win.document.createElement('input'));
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.elements[0].name, 'Pay now');
  assert.match(snap.elements[0].selector, /button/);
});

test('document.host naming an element does not make that element the host of the document', async () => {
  // <img name="host"> makes document.host the image. deepContains and the walks up from an
  // element read .host off the root node, and took the image for a shadow host: a click
  // scoped to row A with a ref from row B passed the containment check through it.
  const auto = makeAuto(`
    <div id="rowB"><button id="delB">Delete</button></div>
    <div id="rowA"><button id="delA">Delete</button><img name="host" id="decoy"></div>`);
  let clicked = '';
  const doc = winOf(auto).document;
  for (const id of ['delA', 'delB']) doc.getElementById(id).addEventListener('click', () => { clicked += id; });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const inB = snap.elements.find(e => e.selector === '#delB').ref;
  const miss = await auto.invoke('click', { ref: inB, within: '#rowA' });
  assert.equal(miss.ok, false, 'a ref outside the scope is refused');
  assert.equal(clicked, '', 'and nothing was clicked');
});

// ---- order without a sort ---------------------------------------------------------------------

// The order the merge promises: an element, then what its shadow root holds, then its light
// children. Built by hand here, so the test does not lean on the code it checks.
function flatOrder(node, out) {
  for (const child of node.children) {
    if (child.tagName === 'BUTTON') out.push(child.textContent);
    if (child.shadowRoot) flatOrder(child.shadowRoot, out);
    flatOrder(child, out);
  }
  return out;
}

test('the merge puts every root\'s matches after its host, at any nesting, for a mixed page', async () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 12) % n; };
  let id = 0;
  const auto = makeAuto('<div id="top"></div>', {
    setup(win) {
      const doc = win.document;
      function fill(parent, depth) {
        const kids = 3 + rnd(5);
        for (let i = 0; i < kids; i++) {
          const kind = rnd(4);
          if (kind === 0) {
            const b = doc.createElement('button'); b.textContent = 'b' + (id++); parent.appendChild(b);
          } else if (kind === 1 && depth < 4) {
            const host = doc.createElement('div'); parent.appendChild(host);
            fill(host.attachShadow({ mode: 'open' }), depth + 1);
            fill(host, depth + 1);     // light children of a host too
          } else if (kind === 2 && depth < 4) {
            const box = doc.createElement('div'); parent.appendChild(box); fill(box, depth + 1);
          } else {
            const b = doc.createElement('button'); b.textContent = 'b' + (id++); parent.appendChild(b);
          }
        }
      }
      fill(doc.getElementById('top'), 0);
    },
  });
  const expected = flatOrder(winOf(auto).document.body, []);
  assert.ok(expected.length > 40, 'a page worth merging: ' + expected.length);
  const snap = await auto.invoke('snapshot', { dedupe: false, max: 5000 });
  assert.deepEqual(Array.from(snap.elements, e => e.name), expected);
});

test('shadow content follows its host and comes before the host\'s light children', async () => {
  const auto = makeAuto('<button>one</button><x-h role="button" tabindex="0" aria-label="the host"><button>light child</button></x-h><button>three</button>', {
    setup(win) { defineWidget(win, 'x-h', '<button>shadow child</button>'); },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.deepEqual(Array.from(snap.elements, e => e.name),
    ['one', 'the host', 'shadow child', 'light child', 'three']);
});

test('30000 siblings and one root cost matches and a few comparisons, not one per pair', async () => {
  // Sorting every collected element by its position across the flattened tree took 8.5 s in
  // Chromium for 50000 buttons and one tiny root (73 ms without it). Chromium finds the order
  // of two siblings by walking, so the cost is in how many comparisons are made, which jsdom
  // answers fast enough to hide in wall-clock time; the test counts them instead.
  let compared = 0;
  const auto = makeAuto('', {
    setup(win) {
      const original = win.Node.prototype.compareDocumentPosition;
      win.Node.prototype.compareDocumentPosition = function (other) { compared++; return original.call(this, other); };
      const frag = win.document.createDocumentFragment();
      for (let i = 0; i < 30000; i++) {
        const b = win.document.createElement('button');
        b.textContent = 'b' + i;
        frag.appendChild(b);
      }
      win.document.body.appendChild(frag);
      const h = win.document.createElement('x-a');
      win.document.body.appendChild(h);
      h.attachShadow({ mode: 'open' }).innerHTML = '<button>in the root</button>';
    },
  });
  const t0 = Date.now();
  const snap = await auto.invoke('snapshot', { max: 5 });
  const click = await auto.invoke('click', { target: 'in the root' });
  const ms = Date.now() - t0;
  assert.equal(snap.ok, true);
  assert.equal(click.ok, true, click.error);
  assert.ok(compared < 200, 'two calls over 30000 buttons and one root made ' + compared + ' position comparisons');
  assert.ok(ms < 8000, 'and took ' + ms + ' ms');
});

// ---- records: the handle handed back for cards inside a root ---------------------------------

const divCards = (n) => Array.from({ length: n }, (_, i) =>
  `<div><a href="/p${i}">Product number ${i} long title</a><span>${10 + i},00 zł</span></div>`).join('');

test('records hands back root= with its item selector when the cards are inside a root, and it works fed back', async () => {
  // A bare `div` is tried in the document first and finds the nav's three divs, not the cards.
  const auto = makeAuto('<div class="nav"><div>Home</div><div>About</div><div>Shop</div></div><x-grid id="g"></x-grid>', {
    setup(win) { win.document.getElementById('g').attachShadow({ mode: 'open' }).innerHTML = divCards(6); },
  });
  const found = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(found.ok, true, found.error);
  assert.equal(found.count, 6);
  assert.equal(found.detection.root, '#g', 'the host that makes the selector mean something');
  assert.equal(found.detection.itemSelector, 'div');
  const again = await auto.invoke('snapshot', { mode: 'records', root: found.detection.root,
                                                 item_selector: found.detection.itemSelector });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.count, 6);
  assert.equal(again.records[0].title, 'Product number 0 long title');
  const bare = await auto.invoke('snapshot', { mode: 'records', item_selector: found.detection.itemSelector });
  assert.notEqual(bare.count, 6, 'without the root the document wins: the call this change stops inviting');
});

test('records hands back the host ref when the host\'s own selector reaches another element', async () => {
  // two hosts with one id: #g resolves to the first, so the second's selector would be tried
  // inside the wrong host; its ref is the handle that reaches it
  const auto = makeAuto('<x-grid id="g"></x-grid><x-grid id="g"></x-grid>', {
    setup(win) {
      const hosts = win.document.querySelectorAll('x-grid');
      hosts[0].attachShadow({ mode: 'open' }).innerHTML = divCards(3);
      hosts[1].attachShadow({ mode: 'open' }).innerHTML = divCards(6);
    },
  });
  const found = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(found.ok, true, found.error);
  assert.equal(found.count, 6, 'the better grid is still the one returned');
  assert.match(found.detection.root, /^e\d+$/, 'not #g, which would send the next call to the other grid');
  const again = await auto.invoke('snapshot', { mode: 'records', root: found.detection.root, item_selector: found.detection.itemSelector });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.count, 6, 'and the call it invites answers with these cards');
});

test('records gives the runner-up pattern the same handle', async () => {
  const auto = makeAuto('<ul id="a"></ul><x-grid id="g"></x-grid>', {
    setup(win) {
      win.document.getElementById('a').innerHTML =
        Array.from({ length: 4 }, (_, i) => `<li class="card"><a href="/q${i}">Other item number ${i} here</a> <span>${5 + i},00 zł</span></li>`).join('');
      win.document.getElementById('g').attachShadow({ mode: 'open' }).innerHTML = divCards(8);
    },
  });
  const found = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(found.ok, true, found.error);
  assert.equal(found.detection.root, '#g');
  assert.ok(found.detection.runnerUp, 'there is a second pattern');
  assert.equal(found.detection.runnerUp.root, undefined, 'its cards are in the document');
  assert.match(found.detection.runnerUp.selector, /li/);
});

test('a records pass cut by the budget still returns every card of the group it found before the cut', async () => {
  // 250 cards of about 90 nodes: the grid is near the top, the budget ends inside it. The
  // group's cards come from the container's children, not from the examined nodes, so none
  // is missing, and the wording of the limit must not say they are.
  const card = (i) => `<li class="card"><a href="/p${i}"><h3>Product ${i} name here</h3></a><span>${10 + i},00 zł</span>` +
    '<ul>' + '<li><b>k</b><i>v</i></li>'.repeat(28) + '</ul></li>';
  const auto = makeAuto(`<ul id="grid">${Array.from({ length: 250 }, (_, i) => card(i)).join('')}</ul>`);
  const snap = await auto.invoke('snapshot', { mode: 'records', max: 300 });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 250);
  assert.equal(snap.totalItems, 250);
  assert.deepEqual(limitsOf(snap), [{ limit: 'records', cap: 20000 }]);
});

// ---- cost per element: who is asked, and how often the document is walked ---------------------

// Wrap an accessor on Element.prototype before the toolkit loads, so the toolkit's own read of
// it (taken from the prototype once) is the wrapped one. `asked` counts the calls by element name.
function countCalls(win, name) {
  const asked = {};
  const d = Object.getOwnPropertyDescriptor(win.Element.prototype, name);
  Object.defineProperty(win.Element.prototype, name, {
    configurable: true,
    get() { asked[this.localName] = (asked[this.localName] || 0) + 1; return d.get.call(this); },
  });
  return asked;
}

test('only an element a root can be attached to is asked for one', async () => {
  // 100000 buttons cost most of a second per walk through chrome.dom, to be told no.
  let asked;
  const auto = makeAuto(`
    <button>b</button><a href="#">a</a><input><ul><li>i</li></ul><i></i><b></b><form><label>l</label></form>
    <select><option>o</option></select><table><tbody><tr><td>t</td></tr></tbody></table>
    <header></header><nav></nav><article></article><aside></aside><footer></footer><main></main>
    <blockquote></blockquote><section></section><h3></h3><p></p><span></span><div></div><x-c></x-c>`, {
    setup(win) { asked = countCalls(win, 'shadowRoot'); },
  });
  await auto.invoke('snapshot', {});
  for (const name of ['button', 'a', 'input', 'ul', 'li', 'i', 'b', 'form', 'label', 'select', 'option',
    'table', 'tbody', 'tr', 'td']) {
    assert.equal(asked[name], undefined, `${name} cannot host a root and was asked`);
  }
  for (const name of ['header', 'nav', 'article', 'aside', 'footer', 'main', 'blockquote', 'section',
    'h3', 'p', 'span', 'div', 'x-c']) {
    assert.ok(asked[name] > 0, `${name} can host a root and was not asked`);
  }
});

test('a root on every kind of element the platform allows is still found', async () => {
  const names = ['article', 'aside', 'blockquote', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'main', 'nav', 'p', 'section', 'span', 'x-widget'];
  const auto = makeAuto(names.map(n => `<${n} id="${n}"></${n}>`).join(''), {
    setup(win) {
      for (const n of names) win.document.getElementById(n).attachShadow({ mode: 'open' }).innerHTML = `<button>in ${n}</button>`;
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false, max: 100 });
  assert.deepEqual(Array.from(snap.elements, e => e.name), names.map(n => `in ${n}`));
});

test('the whole document is walked once for a call that finds nothing, and twice for one that clicks', async () => {
  // refresh at the start, the search for the target, the click's look before and its look
  // after were four walks of every element.
  let walks = 0;
  const auto = makeAuto('<x-c></x-c><button>Go</button>', {
    setup(win) {
      defineWidget(win, 'x-c', '<i></i>');
      const original = win.Document.prototype.querySelectorAll;
      win.Document.prototype.querySelectorAll = function (selector) {
        if (selector === '*') walks++;
        return original.call(this, selector);
      };
    },
  });
  walks = 0;
  const none = await auto.invoke('click', { target: 'zzz-nomatch' });
  assert.equal(none.ok, false);
  assert.equal(walks, 1, 'the refresh, reused by the search');
  walks = 0;
  const hit = await auto.invoke('click', { target: 'Go' });
  assert.equal(hit.ok, true);
  assert.equal(walks, 2, 'the refresh (shared with the search and the look before) and the look after');
  walks = 0;
  await auto.invoke('snapshot', {});
  assert.equal(walks, 1);
});

test('a walk is not reused across an await: a field that appears while the first is filled is found', async () => {
  const auto = makeAuto('<input id="a" type="text"><div id="slot"></div>', {
    setup(win) {
      win.document.getElementById('a').addEventListener('input', () => {
        const root = win.document.getElementById('slot').attachShadow({ mode: 'open' });
        root.innerHTML = '<input id="b" type="text">';
      });
    },
  });
  const res = await auto.invoke('fill', { fields: [{ selector: '#a', value: '1' }, { selector: '#b', value: '2' }] });
  assert.equal(res.ok, true, JSON.stringify(res.results));
  assert.equal(res.filled, 2);
});

test('a walk reused inside a call still reports the limits it ran into', async () => {
  const auto = makeAuto('', {
    setup(win) {
      for (let i = 0; i < 1003; i++) {
        const h = win.document.createElement('div');
        win.document.body.appendChild(h);
        h.attachShadow({ mode: 'open' }).innerHTML = '<button>b' + i + '</button>';
      }
    },
  });
  const none = await auto.invoke('click', { target: 'zzz-nomatch' });
  assert.deepEqual(limitsOf(none), [{ limit: 'roots', cap: 1000, count: 3 }],
    'the search reused the refresh walk, and the call says what that walk hit');
});

// ---- more names the page chooses: query, children -------------------------------------------

test('a form that answers querySelectorAll and children with its own controls is still a scope', async () => {
  const auto = makeAuto('<form id="f"><input name="a"><input name="b"><input name="c"><button type="button">Go</button></form><button>Go</button>', {
    setup(win) {
      const f = win.document.getElementById('f');
      clobber(f, 'querySelectorAll', f.querySelector('input'));
      clobber(f, 'children', f.querySelector('input'));
      clobber(f, 'querySelector', f.querySelector('input'));
    },
  });
  const scoped = await auto.invoke('snapshot', { root: '#f' });
  assert.equal(scoped.ok, true, scoped.error);
  assert.deepEqual(Array.from(scoped.elements, e => e.name).sort(), ['Go', 'a', 'b', 'c']);
  const inputs = scoped.elements.filter(e => e.tag === 'input');
  assert.deepEqual(Array.from(inputs, e => e.selector),
    ['#f > input:nth-of-type(1)', '#f > input:nth-of-type(2)', '#f > input:nth-of-type(3)'],
    'the siblings are counted from the real child list');
  const click = await auto.invoke('click', { target: 'Go', within: '#f' });
  assert.equal(click.ok, true, click.error);
});

test('records finds a card list whose container answers children with a control', async () => {
  const auto = makeAuto('', {
    setup(win) {
      const form = win.document.createElement('form');
      form.id = 'grid';
      form.innerHTML = Array.from({ length: 5 }, (_, i) =>
        `<div class="card"><a href="/p${i}">Product number ${i} long title</a><span>${10 + i},00 zł</span></div>`).join('') +
        '<input name="children">';
      win.document.body.appendChild(form);
      clobber(form, 'children', form.querySelector('input'));
    },
  });
  const snap = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 5);
});

test('a root named with quotes and backslashes can be passed straight back', async () => {
  // cssPath escapes the id (#a\"b\ c); the server prints it inside root="..." and an agent
  // passes that text as the value
  const auto = makeAuto('', {
    setup(win) {
      const host = win.document.createElement('div');
      host.id = 'a"b c';
      win.document.body.appendChild(host);
      host.attachShadow({ mode: 'open' }).innerHTML = Array.from({ length: 4 }, (_, i) =>
        `<div class="card"><a href="/p${i}">Product number ${i} long title</a><span>${10 + i},00 zł</span></div>`).join('');
    },
  });
  const found = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(found.ok, true, found.error);
  assert.equal(found.detection.root, '#a\\"b\\ c');
  const again = await auto.invoke('snapshot', { mode: 'records', root: '#a\\"b\\ c', item_selector: found.detection.itemSelector });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.count, 4);
});

// ---- which elements are asked for a root ------------------------------------------------------

test('canHostShadow: custom-element names and every built-in the platform allows are asked, and found', async () => {
  const builtIns = ['article', 'aside', 'blockquote', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'main', 'nav', 'p', 'section', 'span'];
  const custom = ['x-a', 'my-widget', 'a-b-c', 'x-1', 'app-shell'];
  const names = builtIns.concat(custom);
  let asked;
  const auto = makeAuto(names.map(n => `<${n} id="${n}"></${n}>`).join(''), {
    setup(win) {
      asked = countCalls(win, 'shadowRoot');
      for (const n of names) win.document.getElementById(n).attachShadow({ mode: 'open' }).innerHTML = `<button>in ${n}</button>`;
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false, max: 100 });
  assert.deepEqual(Array.from(snap.elements, e => e.name), names.map(n => `in ${n}`));
  for (const n of names) assert.ok(asked[n] > 0, `${n} was not asked`);
});

test('canHostShadow: closed roots on those elements are still found, through either browser API', async () => {
  const names = ['div', 'section', 'span', 'nav', 'x-closed'];
  for (const closedApi of ['gecko', 'chrome']) {
    const auto = makeAuto(names.map(n => `<${n} id="${n}"></${n}>`).join(''), {
      closedApi,
      setup(win) {
        for (const n of names) win.document.getElementById(n).attachShadow({ mode: 'closed' }).innerHTML = `<button>closed in ${n}</button>`;
      },
    });
    const snap = await auto.invoke('snapshot', { dedupe: false, max: 100 });
    assert.deepEqual(Array.from(snap.elements, e => e.name), names.map(n => `closed in ${n}`), closedApi);
    assert.equal(snap.shadowLimits, undefined, closedApi);
  }
});

test('canHostShadow: a customized built-in is judged by the element it extends', async () => {
  // <div is="x-y"> is a div and can host; <button is="x-z"> is a button and cannot. The first
  // is asked and found, the second is never asked.
  let asked;
  const auto = makeAuto('<div id="d" is="x-y"></div><button id="b" is="x-z">Plain</button>', {
    setup(win) {
      win.customElements.define('x-y', class extends win.HTMLDivElement {}, { extends: 'div' });
      win.customElements.define('x-z', class extends win.HTMLButtonElement {}, { extends: 'button' });
      asked = countCalls(win, 'shadowRoot');
      win.document.getElementById('d').attachShadow({ mode: 'open' }).innerHTML = '<button>in the customized div</button>';
      assert.throws(() => win.document.getElementById('b').attachShadow({ mode: 'open' }), 'a button cannot host a root');
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.deepEqual(Array.from(snap.elements, e => e.name), ['in the customized div', 'Plain']);
  assert.ok(asked.div > 0, 'the customized div was asked');
  assert.equal(asked.button, undefined, 'the customized button was not');
});

test('canHostShadow: elements that cannot host are skipped, including ones with a hyphen in an attribute only', async () => {
  let asked;
  const auto = makeAuto('<button data-x="a-b">b</button><input aria-label="x-y"><a href="#x-y">a</a>', {
    setup(win) { asked = countCalls(win, 'shadowRoot'); },
  });
  await auto.invoke('snapshot', {});
  assert.deepEqual(Object.keys(asked).filter(n => ['button', 'input', 'a'].includes(n)), []);
});

// ---- cost per call: which calls walk the document ------------------------------------------

// Count the walks of the whole document: each is one querySelectorAll('*') on the Document.
function walkCounter(win) {
  const counter = { n: 0 };
  const original = win.Document.prototype.querySelectorAll;
  win.Document.prototype.querySelectorAll = function (selector) {
    if (selector === '*') counter.n++;
    return original.call(this, selector);
  };
  return counter;
}
// A clock the toolkit reads (Date.now), which a test moves by hand: a walk a poll made is good
// for a second, and these tests need to say which side of that second a call is on.
function fakeClock(win) {
  let now = 1.7e12;
  win.Date.now = () => now;
  return { advance(ms) { now += ms; } };
}
// jsdom has no innerText; the text a browser would show for plain content is its textContent
function plainInnerText(win) {
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
    configurable: true, get() { return this.textContent; },
  });
}

test('a call that reads the page walks it only when it has to, once', async () => {
  let walks;
  let clock;
  const auto = makeAuto('<x-c></x-c><p>hello world</p><button>Go</button>', {
    setup(win) { defineWidget(win, 'x-c', '<i></i>'); plainInnerText(win); walks = walkCounter(win); clock = fakeClock(win); },
  });
  // two seconds between calls: this test is about one call, not about a walk it could reuse
  const walked = async (method, args) => { clock.advance(2000); walks.n = 0; const r = await auto.invoke(method, args); return [r, walks.n]; };
  assert.equal((await walked('page_state', {}))[1], 0, 'page_state reads no roots');
  assert.equal((await walked('wait_check', { textContains: 'hello' }))[1], 0, 'text found in the page itself');
  assert.equal((await walked('wait_check', { selector: 'button' }))[1], 0, 'a selector the document answers');
  const absentText = await walked('wait_check', { textContains: 'zzz-absent' });
  assert.equal(absentText[0].matched, null);
  assert.equal(absentText[1], 1, 'text that is not there may be in a root: one walk');
  assert.equal((await walked('wait_check', { selector: '#nope' }))[1], 1, 'a selector nothing answers: one walk');
  assert.equal((await walked('snapshot', {}))[1], 1);
});

test('a call that reports a node delta walks before it runs, and so does the measurement it is subtracted from', async () => {
  // a root that exists before the call is in the count the call starts from
  let walks;
  let clock;
  const auto = makeAuto('<x-c></x-c><button>Go</button><input id="t" type="text">', {
    setup(win) { defineWidget(win, 'x-c', '<i></i><i></i><i></i>'); walks = walkCounter(win); clock = fakeClock(win); },
  });
  for (const [method, args] of [['click', { target: 'Go' }], ['fill', { target: '#t', value: 'x' }],
    ['press', { key: 'a' }], ['hover', { target: 'Go' }], ['scroll', { direction: 'down' }], ['inspect', { watch: ['Go'] }]]) {
    clock.advance(2000);
    walks.n = 0;
    await auto.invoke(method, args);
    assert.ok(walks.n >= 1, `${method} walked the document before it ran`);
  }
});

test('Chromium: an open root is read with one property read, chrome.dom is asked about the rest', async () => {
  const asked = [];
  const auto = makeAuto('<div id="open"></div><div id="closed"></div><span id="plain"></span><button>x</button>', {
    closedApi: 'chrome',
    setup(win) {
      const inner = win.chrome.dom.openOrClosedShadowRoot;
      win.chrome.dom.openOrClosedShadowRoot = (el) => { asked.push(el.id || el.localName); return inner(el); };
      win.document.getElementById('open').attachShadow({ mode: 'open' }).innerHTML = '<button>In open</button>';
      win.document.getElementById('closed').attachShadow({ mode: 'closed' }).innerHTML = '<button>In closed</button>';
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(Array.from(snap.elements, e => e.name).sort(), ['In closed', 'In open', 'x']);
  assert.ok(!asked.includes('open'), 'the open root was found without chrome.dom');
  assert.ok(asked.includes('closed'), 'the closed one needed it');
  assert.ok(!asked.includes('button'), 'a button cannot host a root and is not asked');
});

// ---- text that visibility hides is not on screen -------------------------------------------

// What a browser does and jsdom does not: an element that visibility hides keeps its box, and
// innerText leaves out the text it hides (an element can override it for itself).
function realLayout(win) {
  const hostOf = (n) => n.parentElement || (n.parentNode && n.parentNode.nodeType === 11 ? n.parentNode.host : null);
  const visibility = (n) => { for (let e = n; e; e = hostOf(e)) { const v = e.style && e.style.visibility; if (v) return v; } return 'visible'; };
  const gone = (n) => { for (let e = n; e; e = hostOf(e)) if (e.style && e.style.display === 'none') return true; return false; };
  win.Element.prototype.getClientRects = function () {
    return gone(this) ? [] : [{ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0 }];
  };
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      const out = [];
      (function walk(el) {
        for (const c of el.childNodes) {
          if (c.nodeType === 3) { if (visibility(el) === 'visible') out.push(c.nodeValue); }
          else if (c.nodeType === 1 && !(c.style && c.style.display === 'none')) walk(c);
        }
      })(this);
      return out.join(' ').replace(/\s+/g, ' ').trim();
    },
  });
}

test('text that visibility hides inside a root is not on screen: not matched, and a gone-wait finishes', async () => {
  const auto = makeAuto('<p>Shop</p><x-menu id="m"></x-menu><x-spin id="s"></x-spin><x-hid id="h" style="visibility:hidden"></x-hid>', {
    closedApi: 'chrome',
    setup(win) {
      realLayout(win);
      const root = (id, html) => { win.document.getElementById(id).attachShadow({ mode: 'closed' }).innerHTML = html; };
      root('m', '<button>Open menu</button><div style="visibility:hidden"><span>Closed menu item Delete account</span></div>' +
        '<div style="visibility:hidden">Bare text in hidden div</div><div style="display:none">Display none text</div><div>Shown text</div>');
      root('s', '<div style="visibility:hidden">Loading results</div>');
      root('h', 'Bare hidden words<span>Span hidden words</span><span style="visibility:visible">Overridden visible words</span>');
    },
  });
  const matched = async (t, gone) => (await auto.invoke('wait_check', { textContains: t, gone })).matched;
  assert.equal(await matched('Shown text'), 'text');
  assert.equal(await matched('Open menu'), 'text');
  assert.equal(await matched('Delete account'), null, 'hidden by an ancestor that is hidden');
  assert.equal(await matched('Bare text in hidden div'), null, 'a bare text node under a hidden element');
  assert.equal(await matched('Display none text'), null);
  assert.equal(await matched('Loading results'), null, 'the spinner is hidden');
  assert.equal(await matched('Loading results', true), 'text', 'so a wait for it to be gone is satisfied');
  assert.equal(await matched('Bare hidden words'), null, 'a bare text node in a root whose host is hidden');
  assert.equal(await matched('Span hidden words'), null, 'inherited from the host');
  assert.equal(await matched('Overridden visible words'), 'text', 'an element that sets visible shows its text');
});

test('a host is named from what its root shows, not from what visibility hides', async () => {
  const auto = makeAuto('<x-b id="b" tabindex="0"></x-b><x-c id="c" tabindex="0"></x-c>', {
    setup(win) {
      realLayout(win);
      win.document.getElementById('b').attachShadow({ mode: 'open' }).innerHTML = '<span style="visibility:hidden">Hidden label</span><span>Pay</span>';
      win.document.getElementById('c').attachShadow({ mode: 'open' }).innerHTML = '<span style="visibility:hidden">Only hidden</span>';
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.elements.find(e => e.selector === '#b').name, 'Pay');
  assert.equal(snap.elements.find(e => e.selector === '#c').name, '');
});

// ---- aria-readonly ---------------------------------------------------------------------------

test('aria-readonly on a control that is not a native field makes it read-only, like the attribute', async () => {
  const auto = makeAuto(`
    <input id="nat" readonly value="orig">
    <input id="ariaNative" aria-readonly="true" value="orig">
    <div id="ce" role="textbox" aria-readonly="true" tabindex="0">orig</div>
    <div id="ce2" role="textbox" tabindex="0">orig</div>
    <div id="cb" role="checkbox" aria-readonly="true" aria-checked="false" tabindex="0">cb</div>
    <div id="grid" role="grid" aria-readonly="true" tabindex="0">g</div>
    <div id="btn" role="button" aria-readonly="true" tabindex="0">a role that has no read-only state</div>
    <div id="off" role="textbox" aria-readonly="false" tabindex="0">off</div>
    <x-r id="h"></x-r>`, {
    setup(win) {
      win.document.getElementById('h').attachShadow({ mode: 'open' })
        .innerHTML = '<div id="inroot" role="searchbox" aria-readonly="true" tabindex="0">in root</div>';
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const flags = {};
  for (const e of snap.elements) flags[e.selector] = e.readonly === true;
  assert.deepEqual(flags, {
    '#nat': true, '#ariaNative': false, '#ce': true, '#ce2': false, '#cb': true, '#grid': true,
    '#btn': false, '#off': false, '#inroot': true,
  });
  const ce = await auto.invoke('fill', { target: '#ce', value: 'NEW' });
  assert.equal(ce.ok, false);
  assert.match(ce.error, /^read-only \(the field has aria-readonly="true"\)/);
  const nat = await auto.invoke('fill', { target: '#nat', value: 'NEW' });
  assert.match(nat.error, /^read-only \(the field has the readonly attribute\)/);
  const inRoot = await auto.invoke('fill', { target: snap.elements.find(e => e.selector === '#inroot').ref, value: 'NEW' });
  assert.equal(inRoot.ok, false);
  assert.match(inRoot.error, /aria-readonly/);
  const native = await auto.invoke('fill', { target: '#ariaNative', value: 'NEW' });
  assert.equal(native.ok, true, 'a native input is judged by its attribute alone');
  const forms = await auto.invoke('snapshot', { mode: 'forms' });
  assert.deepEqual(Array.from(forms.inputs.filter(i => i.readonly), i => i.ref), [snap.elements.find(e => e.selector === '#nat').ref]);
});

// ---- look-alike hosts --------------------------------------------------------------------------

test('two copies of a component under look-alike parents are told apart by the host ref', async () => {
  const copy = '<section><div><div><div><div><x-plan></x-plan></div></div></div></div></section>';
  const auto = makeAuto(copy + copy, {
    setup(win) {
      Array.from(win.document.querySelectorAll('x-plan')).forEach((h, i) => {
        h.attachShadow({ mode: 'open' }).innerHTML =
          `<fieldset><label><input type="radio" name="plan" value="m"> Monthly ${i}</label><label><input type="radio" name="plan" value="y"> Yearly ${i}</label></fieldset>`;
      });
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const hosts = Array.from(snap.elements, e => e.shadowHost);
  assert.equal(hosts[0], 'div > div > div > x-plan', 'the first copy is the one that label finds');
  assert.match(hosts[2], /^e\d+$/, 'the second copy cannot be told by its label, so it is its ref');
  assert.equal(hosts[2], hosts[3]);
  // the ref is accepted as root and within, and reaches that copy
  const rooted = await auto.invoke('snapshot', { root: hosts[2], dedupe: false });
  assert.deepEqual(names(rooted), ['Monthly 1', 'Yearly 1']);
  const within = await auto.invoke('click', { target: 'Yearly 1', within: hosts[2] });
  assert.equal(within.ok, true);
  const labelled = await auto.invoke('snapshot', { root: hosts[0], dedupe: false });
  assert.deepEqual(names(labelled), ['Monthly 0', 'Yearly 0'], 'the label still reaches the first copy');
  const forms = await auto.invoke('snapshot', { mode: 'forms' });
  assert.deepEqual(Array.from(forms.radioGroups, g => g.shadowHost), ['div > div > div > x-plan', hosts[2]]);
});

// ---- clobbering: a form answers the names the description reads --------------------------------

test('a form that answers id, getAttribute and getClientRects with a control is still described and read', async () => {
  const auto = makeAuto(`<form id="f" role="search" tabindex="0"><input name="a"></form><x-w id="h"></x-w>`, {
    setup(win) {
      const f = win.document.getElementById('f');
      const decoy = f.querySelector('input');
      clobber(f, 'id', decoy);
      clobber(f, 'getAttribute', decoy);
      win.document.getElementById('h').attachShadow({ mode: 'open' }).innerHTML =
        '<form id="inner"><input name="b"><span>Form words in a root</span></form>';
      const inner = win.document.getElementById('h').shadowRoot.querySelector('form');
      const decoy2 = inner.querySelector('input');
      clobber(inner, 'getClientRects', decoy2);
      clobber(inner, 'innerText', decoy2);
      clobber(inner, 'textContent', decoy2);
      plainInnerText(win);
    },
  });
  const snap = await auto.invoke('snapshot', {});
  assert.equal(snap.ok, true, snap.error);
  const form = snap.elements.find(e => e.role === 'search');
  assert.ok(form, 'the form is listed');
  assert.equal(form.selector, '#f', 'its path uses the real id, not the control named id');
  const waited = await auto.invoke('wait_check', { textContains: 'Form words in a root' });
  assert.equal(waited.matched, 'text', 'text under a form in a root is read through the prototype');
});

// ---- slots: a light child is drawn where its slot is -----------------------------------------

test('light children are listed at their slot, between the root\'s own elements', async () => {
  const auto = makeAuto(`<x-card id="h"><button slot="b">LightB</button><button slot="a">LightA</button><button>LightDefault</button></x-card><button>AfterHost</button>`, {
    setup(win) {
      win.document.getElementById('h').attachShadow({ mode: 'open' }).innerHTML =
        '<button>Root1</button><slot name="a"></slot><button>Root2</button><slot name="b"></slot><button>Root3</button><slot></slot><button>Root4</button>';
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.deepEqual(names(snap), ['Root1', 'LightA', 'Root2', 'LightB', 'Root3', 'LightDefault', 'Root4', 'AfterHost']);
});

test('slot order holds for a closed root, for slots with no content of their own to place around, and for nesting', async () => {
  const auto = makeAuto(`
    <x-a id="a"><button slot="b">A-B</button><button slot="a">A-A</button></x-a>
    <x-card id="c"><x-inner slot="x" id="i"></x-inner><button slot="y">Y</button><button slot="nowhere">Unassigned</button></x-card>`, {
    closedApi: 'gecko',
    setup(win) {
      win.document.getElementById('a').attachShadow({ mode: 'closed' }).innerHTML = '<slot name="a"></slot><slot name="b"></slot>';
      win.document.getElementById('i').attachShadow({ mode: 'open' }).innerHTML = '<button>Inner</button>';
      win.document.getElementById('c').attachShadow({ mode: 'closed' }).innerHTML =
        '<button>Before</button><slot name="y"></slot><button>Middle</button><slot name="x"></slot><button>After</button>';
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.deepEqual(names(snap), ['A-A', 'A-B', 'Before', 'Y', 'Middle', 'Inner', 'After', 'Unassigned']);
});

test('a host with light children and no slot keeps the order it had, and a plain root is not asked for slots', async () => {
  let asked = 0;
  const auto = makeAuto('<x-p id="p"><button>Light</button></x-p><x-q id="q"></x-q>', {
    setup(win) {
      const original = win.DocumentFragment.prototype.querySelectorAll;
      win.DocumentFragment.prototype.querySelectorAll = function (selector) { if (selector === 'slot') asked++; return original.call(this, selector); };
      win.document.getElementById('p').attachShadow({ mode: 'open' }).innerHTML = '<button>Root</button>';
      win.document.getElementById('q').attachShadow({ mode: 'open' }).innerHTML = '<button>Other</button>';
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.deepEqual(names(snap), ['Root', 'Light', 'Other']);
  assert.equal(asked, 1, 'only the host that has light children was asked for its slots');
});

test('records cards in the second of two look-alike hosts are handed back with the host ref as root', async () => {
  const copy = '<section><div><div><div><div><x-grid></x-grid></div></div></div></div></section>';
  const auto = makeAuto(copy + copy, {
    setup(win) {
      const cards = (n, tag) => Array.from({ length: n }, (_, i) =>
        `<div class="card"><a href="/${tag}${i}">Product ${tag}${i} long title</a><span>${10 + i},00 zł</span></div>`).join('');
      const [a, b] = win.document.querySelectorAll('x-grid');
      a.attachShadow({ mode: 'open' }).innerHTML = cards(2, 'a');
      b.attachShadow({ mode: 'open' }).innerHTML = cards(5, 'b');
    },
  });
  const found = await auto.invoke('snapshot', { mode: 'records' });
  assert.equal(found.ok, true, found.error);
  assert.equal(found.count, 5);
  assert.match(found.detection.root, /^e\d+$/, 'a path would reach the first copy, so the ref is the handle');
  const again = await auto.invoke('snapshot', { mode: 'records', root: found.detection.root, item_selector: found.detection.itemSelector });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.count, 5);
});

// ---- the user's switch for closed roots (Options > Advanced) ------------------------------------

// A password manager's overlay, the way those extensions draw one: a custom element with no
// light content and a CLOSED root holding the account it offers.
function overlayWidget(win) {
  defineWidget(win, 'x-pm-overlay',
    '<div>Account: jane@example.com</div><button type="button">Fill jane@example.com</button>' +
    '<input type="text" aria-label="Saved login" value="jane@example.com">', 'closed');
}
const PAGE_WITH_OVERLAY = '<h1>Sign in</h1><button type="button">Sign in</button><x-pm-overlay id="pm"></x-pm-overlay>';
const SECRET = /example\.com/;   // the queries below say 'jane' or 'Fill', never the address itself

for (const closedApi of ['gecko', 'chrome']) {
  test(`the switch is off unless a call says otherwise: nothing in a closed root reaches any result (${closedApi})`, async () => {
    const auto = makeAuto(PAGE_WITH_OVERLAY, { closedApi, closedRoots: false, setup: overlayWidget });
    const results = {
      snapshot: await auto.invoke('snapshot', {}),
      forms: await auto.invoke('snapshot', { mode: 'forms' }),
      records: await auto.invoke('snapshot', { mode: 'records' }),
      click: await auto.invoke('click', { target: 'Fill' }),
      clickSel: await auto.invoke('click', { target: 'button', within: '#pm' }),
      fill: await auto.invoke('fill', { target: 'Saved login', value: 'x' }),
      waitText: await auto.invoke('wait_check', { textContains: 'Account: jane' }),
      waitSel: await auto.invoke('wait_check', { selector: 'input[aria-label="Saved login"]' }),
      inspect: await auto.invoke('inspect', { watch: ['Saved login'], count: ['button', 'input'] }),
      state: await auto.invoke('page_state', {}),
    };
    for (const [name, r] of Object.entries(results)) {
      assert.doesNotMatch(JSON.stringify(r), SECRET, `${name} leaked what is inside the closed root`);
    }
    assert.deepEqual(names(results.snapshot), ['Sign in']);
    assert.equal(results.click.ok, false);
    assert.equal(results.waitText.matched, null);
    assert.equal(results.waitSel.matched, null);
    assert.deepEqual(JSON.parse(JSON.stringify(results.inspect.counts)).map(c => c.count), [1, 0],
      'only the page\'s own button, and no input');
    assert.deepEqual(limitsOf(results.snapshot), [{ limit: 'closed', count: 1 }],
      'the host is reported as one that may hold a closed root, with no word on why or how to change it');
  });

  test(`with the switch on, the same overlay is read (${closedApi})`, async () => {
    const auto = makeAuto(PAGE_WITH_OVERLAY, { closedApi, closedRoots: false, setup: overlayWidget });
    const env = { readClosedRoots: true };
    const snap = await auto.invoke('snapshot', {}, env);
    assert.deepEqual(names(snap), ['Sign in', 'Fill jane@example.com', 'Saved login']);
    assert.equal(snap.shadowLimits, undefined, 'nothing is left out, so no limit line');
    assert.equal((await auto.invoke('wait_check', { textContains: 'Account: jane' }, env)).matched, 'text');
    assert.equal((await auto.invoke('click', { target: 'Fill' }, env)).ok, true);
  });
}

test('a browser with no way to read a closed root says so, and does not blame the switch', async () => {
  const auto = makeAuto(PAGE_WITH_OVERLAY, { setup: overlayWidget });
  const snap = await auto.invoke('snapshot', {}, { readClosedRoots: true });
  assert.deepEqual(limitsOf(snap), [{ limit: 'closed', count: 1 }]);
});

test('turning the switch off in the middle of a session closes the refs it had opened, and on again reopens them', async () => {
  const auto = makeAuto(PAGE_WITH_OVERLAY, { closedApi: 'chrome', closedRoots: false, setup: overlayWidget });
  const on = { readClosedRoots: true };
  const seen = await auto.invoke('snapshot', {}, on);
  const ref = seen.elements.find(e => e.name === 'Fill jane@example.com').ref;
  const own = seen.elements.find(e => e.name === 'Sign in').ref;
  const off = await auto.invoke('click', { target: ref }, {});
  assert.equal(off.ok, false, 'the ref of an element inside a closed root no longer reaches it');
  assert.doesNotMatch(JSON.stringify(off), SECRET);
  assert.equal((await auto.invoke('click', { target: own }, {})).ok, true, 'a ref in the page itself is still good');
  assert.deepEqual(names(await auto.invoke('snapshot', {}, {})), ['Sign in']);
  assert.deepEqual(names(await auto.invoke('snapshot', {}, on)), ['Sign in', 'Fill jane@example.com', 'Saved login'],
    'and on again, the walk reads it');
});

test('the element count follows the switch', async () => {
  const auto = makeAuto(PAGE_WITH_OVERLAY, { closedApi: 'gecko', closedRoots: false, setup: overlayWidget });
  const light = winOf(auto).document.getElementsByTagName('*').length;
  const off = await auto.invoke('inspect', {}, {});
  assert.equal(off.nodesAtStart, light, 'the closed root is not counted');
  const on = await auto.invoke('inspect', {}, { readClosedRoots: true });
  assert.equal(on.nodesAtStart, light + 3, 'with the switch on it is');
  const again = await auto.invoke('inspect', {}, {});
  assert.equal(again.nodesAtStart, light, 'and off again, it is not');
});

// ---- a walk a poll may reuse -----------------------------------------------------------------

test('a poll reuses the walk of the one before it while the page has not changed, and for a second at most', async () => {
  let walks;
  let clock;
  const auto = makeAuto('<p>hello</p><button>Go</button><div id="late"></div>', {
    setup(win) { plainInnerText(win); walks = walkCounter(win); clock = fakeClock(win); },
  });
  const poll = async () => { walks.n = 0; const r = await auto.invoke('wait_check', { textContains: 'zzz-absent' }); return walks.n; };
  assert.equal(await poll(), 1, 'the first poll walks');
  clock.advance(250);
  assert.equal(await poll(), 0, 'the next, a quarter second on and nothing changed, does not');
  clock.advance(250);
  assert.equal(await poll(), 0);
  clock.advance(600);
  assert.equal(await poll(), 1, 'a second after the walk it was made again');
  const doc = winOf(auto).document;
  clock.advance(100);
  assert.equal(await poll(), 0);
  doc.body.appendChild(doc.createElement('span'));
  clock.advance(100);
  assert.equal(await poll(), 1, 'an element added to the document, and it walks at once');
  clock.advance(100);
  doc.querySelector('span').remove();
  assert.equal(await poll(), 1, 'one removed, the same');
});

test('an element added inside a root a walk entered is seen by the poll that follows', async () => {
  let walks;
  const auto = makeAuto('<x-c id="c"></x-c>', {
    setup(win) { defineWidget(win, 'x-c', '<p>one</p>'); plainInnerText(win); walks = walkCounter(win); fakeClock(win); },
  });
  const doc = winOf(auto).document;
  const poll = async (text) => (await auto.invoke('wait_check', { textContains: text })).matched;
  assert.equal(await poll('zzz'), null);
  const inner = doc.createElement('x-d');
  doc.getElementById('c').shadowRoot.appendChild(inner);
  inner.attachShadow({ mode: 'open' }).innerHTML = '<p>deep text</p>';
  assert.equal(await poll('deep text'), 'text', 'a host added to a root changes the walk, though the document did not');
});

test('a root attached to an element that is already there is missed by a poll for up to a second, never by an action or a snapshot', async () => {
  let clock;
  const auto = makeAuto('<div id="host"></div><button>Go</button>', {
    setup(win) { plainInnerText(win); clock = fakeClock(win); },
  });
  const doc = winOf(auto).document;
  const poll = async () => (await auto.invoke('wait_check', { textContains: 'late words' })).matched;
  assert.equal(await poll(), null);
  doc.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p>late words</p><button>Late</button>';   // no mutation record
  clock.advance(250);
  assert.equal(await poll(), null, 'the trade-off: the poll is served the walk it made a quarter second ago');
  const snap = await auto.invoke('snapshot', {});
  assert.deepEqual(Array.from(snap.elements, e => e.name), ['Late', 'Go'], 'a snapshot walks for itself');
  clock.advance(1000);
  assert.equal(await poll(), 'text', 'and the next poll past the second sees it');
});

test('a click is counted against a count that already holds a root attached without a mutation', async () => {
  let clock;
  const auto = makeAuto('<div id="host"></div><button>Go</button>', {
    setup(win) { plainInnerText(win); clock = fakeClock(win); },
  });
  const doc = winOf(auto).document;
  await auto.invoke('wait_check', { textContains: 'zzz' });           // a walk that has no root in it
  doc.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<i></i><i></i><i></i><i></i>';
  clock.advance(250);
  const click = await auto.invoke('click', { target: 'Go' });
  assert.equal(click.ok, true);
  assert.equal(click.nodesAtEnd - click.nodesAtStart, 0, 'the four elements of the new root are not nodes the click added');
});

// ---- slot fallback, nested slots, aria-readonly on a role-less control -------------------------

test('a slot with something assigned to it shows that, not its fallback content', async () => {
  const auto = makeAuto('<x-p id="p"><span>Real content</span></x-p><x-q id="q"></x-q>', {
    setup(win) {
      plainInnerText(win);
      win.document.getElementById('p').attachShadow({ mode: 'open' }).innerHTML = '<slot><span>Loading placeholder</span></slot>';
      win.document.getElementById('q').attachShadow({ mode: 'open' }).innerHTML = '<slot><span>Nothing here yet</span></slot>';
    },
  });
  const matched = async (t, gone) => (await auto.invoke('wait_check', { textContains: t, gone })).matched;
  assert.equal(await matched('Loading placeholder'), null, 'the fallback is not drawn while something is assigned');
  assert.equal(await matched('Loading placeholder', true), 'text', 'so a wait for it to go finishes');
  assert.equal(await matched('Nothing here yet'), 'text', 'with nothing assigned the fallback is what shows');
  assert.equal(await matched('Real content'), 'text');
});

test('a slot inside a display: contents wrapper is read the same way', async () => {
  const auto = makeAuto('<x-p id="p">Light words</x-p>', {
    setup(win) {
      plainInnerText(win);
      // an element that is display: contents has no box
      const boxes = win.Element.prototype.getClientRects;
      win.Element.prototype.getClientRects = function () {
        return win.getComputedStyle(this).display === 'contents' ? [] : boxes.call(this);
      };
      win.document.getElementById('p').attachShadow({ mode: 'open' }).innerHTML =
        '<div style="display:contents"><slot><i>wrapped fallback</i></slot> own words</div>';
    },
  });
  const matched = async (t) => (await auto.invoke('wait_check', { textContains: t })).matched;
  assert.equal(await matched('wrapped fallback'), null);
  assert.equal(await matched('own words'), 'text');
});

test('aria-readonly on a contenteditable with no role attribute counts, as the snapshot calls it a textbox', async () => {
  const auto = makeAuto('<div id="ce" contenteditable="true" aria-readonly="true" tabindex="0">fixed</div><div id="free" contenteditable="true" tabindex="0">free</div>', {
    setup(win) {
      // jsdom has no isContentEditable
      Object.defineProperty(win.HTMLElement.prototype, 'isContentEditable', {
        configurable: true, get() { return this.getAttribute('contenteditable') === 'true'; },
      });
    },
  });
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const byId = Object.fromEntries(snap.elements.map(e => [e.selector, e]));
  assert.equal(byId['#ce'].role, 'textbox');
  assert.equal(byId['#ce'].readonly, true);
  assert.equal(byId['#free'].readonly, undefined);
  const fill = await auto.invoke('fill', { target: '#ce', value: 'x' });
  assert.equal(fill.ok, false);
  assert.match(fill.error, /aria-readonly/);
});

test('a slot that is the child of another host is drawn where the slot it is assigned to is', async () => {
  const page = (mode) => makeAuto('<x-outer id="o"><button>L</button></x-outer>', {
    closedApi: mode === 'closed' ? 'gecko' : undefined,
    setup(win) {
      const r1 = win.document.getElementById('o').attachShadow({ mode });
      r1.innerHTML = '<x-inner id="i"><slot></slot></x-inner><button>outer-own</button>';
      r1.getElementById('i').attachShadow({ mode }).innerHTML =
        '<button>inner-before</button><slot></slot><button>inner-after</button>';
    },
  });
  const open = await page('open').invoke('snapshot', { dedupe: false });
  assert.deepEqual(names(open), ['inner-before', 'L', 'inner-after', 'outer-own'],
    'L goes into the inner slot that the outer slot is forwarded to');
  // a closed root does not say where its slots are assigned (assignedSlot is null): L stays after
  // the inner root's own elements, as before, and nothing throws
  const closed = await page('closed').invoke('snapshot', { dedupe: false });
  assert.deepEqual(names(closed), ['inner-before', 'inner-after', 'L', 'outer-own']);
});
