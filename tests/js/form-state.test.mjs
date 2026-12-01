/*
 * Whether a control can be driven: disabled through a <fieldset>, and read-only fields.
 *
 * A check of only el.disabled and aria-disabled reports enabled:true for a control inside
 * <fieldset disabled>, and a click on it goes through the motions on a control the browser
 * never activates. Likewise a fill into a readonly input with the native setter dispatches
 * input and change, sees the value stick, and reports success on a field the page does not
 * let anyone edit. Drives the SHARED
 * automation.js under jsdom, so one run covers both trees.
 * Run with: npm run test:js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const AUTOMATION_SRC = fs.readFileSync(
  new URL('../../extension-gecko/automation.js', import.meta.url), 'utf-8');

function makeAuto(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`,
    { runScripts: 'outside-only', url: 'http://localhost/test' });
  const win = dom.window;
  const rects = () => [{ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0 }];
  win.Element.prototype.getClientRects = rects;
  win.Element.prototype.getBoundingClientRect = () => rects()[0];
  win.HTMLElement.prototype.scrollIntoView = function () {};
  win.eval(AUTOMATION_SRC);
  return { auto: win.__browserplugAuto, win };
}

const byId = (snap, id) => snap.elements.find(e => e.selector === '#' + id);

// ---- disabled -----------------------------------------------------------------------------

test('a control inside a disabled fieldset is disabled, outside its first legend too', async () => {
  const { auto } = makeAuto(`
    <fieldset disabled id="fs">
      <legend><input id="in-legend" type="text"></legend>
      <input id="plain" type="text">
      <fieldset><input id="nested" type="text"><button id="nested-btn" type="button">Nested</button></fieldset>
      <select id="sel"><option>a</option></select>
      <textarea id="ta"></textarea>
    </fieldset>
    <input id="free" type="text">`);
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.equal(byId(snap, 'plain').enabled, false, 'the platform says :disabled, and so does the snapshot');
  assert.equal(byId(snap, 'nested').enabled, false, 'a fieldset nested in a disabled one inherits it');
  assert.equal(byId(snap, 'nested-btn').enabled, false);
  assert.equal(byId(snap, 'sel').enabled, false);
  assert.equal(byId(snap, 'ta').enabled, false);
  assert.equal(byId(snap, 'in-legend').enabled, true, 'the first legend is the one exception');
  assert.equal(byId(snap, 'free').enabled, true);
});

test('a click on a control in a disabled fieldset is refused as disabled', async () => {
  const { auto, win } = makeAuto(`
    <fieldset disabled><button id="b" type="button">Pay</button></fieldset>`);
  let clicked = 0;
  win.document.getElementById('b').addEventListener('click', () => { clicked++; });
  const res = await auto.invoke('click', { target: 'Pay' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Element is disabled');
  assert.equal(clicked, 0, 'no event was dispatched at it');
});

test('enabled_only drops a control the fieldset disables', async () => {
  const { auto } = makeAuto(`
    <fieldset disabled><button type="button">Save</button></fieldset>
    <button type="button" id="live">Save</button>`);
  const all = auto.resolveAll({ text: 'Save' });
  assert.equal(all.length, 2);
  const live = auto.resolveAll({ text: 'Save', enabled_only: true });
  assert.equal(live.length, 1);
  assert.equal(live[0].id, 'live');
});

test('fill and select refuse a control the fieldset disables', async () => {
  const { auto, win } = makeAuto(`
    <fieldset disabled>
      <input id="t" type="text" value="old">
      <select id="s"><option value="a">A</option><option value="b">B</option></select>
    </fieldset>`);
  const fill = await auto.invoke('fill', { selector: '#t', value: 'new' });
  assert.equal(fill.ok, false);
  assert.equal(fill.error, 'disabled');
  assert.equal(win.document.getElementById('t').value, 'old');
  const sel = await auto.invoke('select', { selector: '#s', value: 'b' });
  assert.equal(sel.ok, false);
  assert.equal(sel.error, 'disabled');
});

test('aria-disabled and the disabled attribute are still honoured', async () => {
  const { auto } = makeAuto(`
    <button id="attr" type="button" disabled>A</button>
    <div id="aria" role="button" aria-disabled="true" tabindex="0">B</div>
    <button id="ok" type="button">C</button>`);
  const snap = await auto.invoke('snapshot', { dedupe: false });
  assert.equal(byId(snap, 'attr').enabled, false);
  assert.equal(byId(snap, 'aria').enabled, false);
  assert.equal(byId(snap, 'ok').enabled, true);
});

// ---- read-only ----------------------------------------------------------------------------

test('fill into a readonly input fails instead of reporting a write the page does not allow', async () => {
  const { auto, win } = makeAuto(`<input id="ro" type="text" value="fixed" readonly>`);
  const input = win.document.getElementById('ro');
  const events = [];
  for (const t of ['input', 'change', 'keydown']) input.addEventListener(t, () => events.push(t));
  const res = await auto.invoke('fill', { selector: '#ro', value: 'changed' });
  assert.equal(res.ok, false);
  assert.match(res.error, /^read-only/);
  assert.equal(res.target.selector, '#ro', 'the failure names the field, like disabled does');
  assert.equal(input.value, 'fixed');
  assert.deepEqual(events, [], 'nothing was dispatched at a field nobody may edit');
});

test('a readonly textarea and the text-like input types are refused; a checkbox with the attribute is not', async () => {
  const { auto, win } = makeAuto(`
    <textarea id="ta" readonly>keep</textarea>
    <input id="num" type="number" value="1" readonly>
    <input id="email" type="email" value="a@b.c" readonly>
    <input id="box" type="checkbox" readonly>
    <input id="range" type="range" readonly>`);
  for (const id of ['ta', 'num', 'email']) {
    const res = await auto.invoke('fill', { selector: '#' + id, value: '7' });
    assert.equal(res.ok, false, id);
    assert.match(res.error, /^read-only/, id);
  }
  assert.equal(win.document.getElementById('ta').value, 'keep');
  // the platform ignores readonly on a checkbox, so a user can still tick it
  const box = await auto.invoke('check', { selector: '#box', value: true });
  assert.equal(box.ok, true);
  assert.equal(win.document.getElementById('box').checked, true);
});

test('a batch fill fails only the readonly field and keeps going when asked to', async () => {
  const { auto, win } = makeAuto(`
    <input id="a" type="text">
    <input id="b" type="text" readonly value="locked">
    <input id="c" type="text">`);
  const res = await auto.invoke('fill', { fields: [
    { selector: '#a', value: '1' }, { selector: '#b', value: '2' }, { selector: '#c', value: '3' }] });
  assert.equal(res.ok, false);
  assert.equal(res.filled, 2);
  assert.equal(res.failed, 1);
  assert.match(res.results[1].error, /^read-only/);
  assert.equal(win.document.getElementById('b').value, 'locked');
  assert.equal(win.document.getElementById('c').value, '3');
});

test('readonly is not disabled: the field is enabled, readable and flagged', async () => {
  const { auto } = makeAuto(`<input id="ro" type="text" value="fixed" readonly><input id="rw" type="text">`);
  const snap = await auto.invoke('snapshot', { dedupe: false });
  const ro = byId(snap, 'ro');
  assert.equal(ro.enabled, true, 'a click and a read still work on it');
  assert.equal(ro.readonly, true);
  assert.equal(ro.value, 'fixed');
  assert.equal(byId(snap, 'rw').readonly, undefined, 'only the field that has it says so');
  const forms = await auto.invoke('snapshot', { mode: 'forms' });
  assert.equal(forms.inputs.find(i => i.value === 'fixed').readonly, true);
  assert.equal(forms.inputs.find(i => i.value === '').readonly, undefined);
});

test('an ordinary input is untouched by the readonly rule', async () => {
  const { auto, win } = makeAuto(`<input id="t" type="text"><textarea id="ta"></textarea>`);
  const a = await auto.invoke('fill', { selector: '#t', value: 'hello' });
  assert.equal(a.ok, true);
  assert.equal(win.document.getElementById('t').value, 'hello');
  const b = await auto.invoke('fill', { selector: '#ta', value: 'world' });
  assert.equal(b.ok, true);
  assert.equal(win.document.getElementById('ta').value, 'world');
});
