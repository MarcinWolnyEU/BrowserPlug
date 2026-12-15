// The popup's Usage tab (extension-gecko/popup/usage-pane.js) under jsdom, drawn from
// the real view modules with a fixed clock. What it pins: one card per provider, a card
// that says something in EVERY state it is drawn in (waiting, failed, numbers), the
// meters carrying the percentages the views report, and the peak clocks agreeing with
// the views' own peakInfo. Two things draw NOTHING: a provider turned off, and an OpenAI,
// Copilot, Mistral or Gemini account this browser is signed out of. A signed-out Anthropic card keeps
// its peak clock, and Copilot on another GitHub account than the editor draws a card
// without numbers that says so; popup.js takes the whole tab away when every provider
// is off. All shared files, so one run covers both trees.
// Run: node --test tests/js/usage-pane.test.mjs   (or: npm run test:js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(__dirname, '../../extension-gecko', rel), 'utf8');
const POPUP_HTML = read('popup/popup.html');
const VIEW_FILES = ['vendor/usage-chart.js', 'vendor/anthropic-view.js', 'vendor/openai-view.js', 'vendor/copilot-view.js',
  'vendor/mistral-view.js', 'vendor/gemini-view.js', 'vendor/deepseek-view.js'];
const VIEWS = Object.fromEntries(VIEW_FILES.map(f => [f, read(f)]));
const PANE_JS = read('popup/usage-pane.js');

// Fixed instants against the two schedules: Anthropic peaks weekdays 12:00-18:00 UTC,
// DeepSeek 01:00-04:00 and 06:00-10:00 UTC Monday to Friday. 2026-08-17 is a Monday.
const DS_PEAK = Date.UTC(2026, 7, 17, 2, 0, 0);        // DeepSeek in peak, Anthropic off-peak
const ANTHROPIC_PEAK = Date.UTC(2026, 7, 17, 14, 0, 0); // the other way round

function load(now, skip = []) {
  const dom = new JSDOM(POPUP_HTML, { runScripts: 'outside-only' });
  const { window } = dom;
  const Real = window.Date;
  window.Date = class extends Real {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  for (const f of VIEW_FILES) if (!skip.includes(f)) window.eval(VIEWS[f]);
  window.eval(PANE_JS);
  const host = window.document.getElementById('usagePane');
  return { window, document: window.document, host, render: (state) => window.UsagePane.render(host, state) };
}

const cards = (host) => [...host.querySelectorAll('.card')];
const cardTitled = (host, title) => cards(host).find(c => c.querySelector('h2').textContent === title);
const pill = (card) => card.querySelector('.card-head .state');
const meters = (card) => [...card.querySelectorAll('.meter')].map(m => ({
  label: m.querySelector('.lbl b').textContent,
  right: m.querySelector('.lbl span').textContent,
  width: m.querySelector('.fill').style.width,
  hot: m.querySelector('.fill').classList.contains('hot'),
  peak: m.querySelector('.fill').classList.contains('peak'),
}));

// A reading whose windows reset two hours and three days after `now`.
const usage = (session, weekly, now = DS_PEAK) => ({
  ok: true,
  session: { percent: session, resetsAt: new Date(now + 2 * 3600e3).toISOString() },
  weekly: weekly == null ? null : { percent: weekly, resetsAt: new Date(now + 3 * 86400e3).toISOString() },
});

test('one card per provider, in the order Anthropic, Google Gemini, OpenAI, GitHub Copilot, Mistral AI, DeepSeek', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: null, opts: {} },
             openai: { mode: 'client', usage: null, opts: {} },
             copilot: { mode: 'tab', usage: null, opts: {}, rows: [] },
             mistral: { mode: 'tab', usage: null, opts: {} },
             gemini: { mode: 'tab', usage: null, opts: {} },
             deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent),
      ['Anthropic', 'Google Gemini', 'OpenAI', 'GitHub Copilot', 'Mistral AI', 'DeepSeek']);
    for (const c of cards(host)) {
      assert.ok(c.textContent.trim().length > 20, `${c.querySelector('h2').textContent}: a card is never blank`);
    }
  } finally {
    window.close();
  }
});

test('a provider set to Disabled draws no card at all', () => {
  // Not an "off" card. A card whose only content is that it is off is furniture the
  // reader has to look past on every open; the setting hides it, the way it says it will.
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'disabled', usage: usage(34, 61), opts: {} },
             openai: { mode: 'client', usage: null, opts: {} },
             deepseek: { mode: 'disabled', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['OpenAI'],
      'only a provider that is on draws anything — a reading already in hand does not '
      + 'earn a disabled provider a card');
  } finally {
    window.close();
  }
});

test('every provider off leaves the pane empty, for popup.js to take the tab away', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'disabled', usage: null, opts: {} },
             openai: { mode: 'disabled', usage: null, opts: {} },
             copilot: { mode: 'disabled', usage: null, opts: {}, rows: [] },
             mistral: { mode: 'disabled', usage: mistralUsage(), opts: {} },
             gemini: { mode: 'disabled', usage: geminiUsage(), opts: {} },
             deepseek: { mode: 'disabled', opts: {} } });
    assert.equal(cards(host).length, 0);
  } finally {
    window.close();
  }
});

test('Anthropic: the two windows become meters, the week only when reported', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: usage(34, 61), opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'signed in');
    const m = meters(c);
    assert.deepEqual(m.map(x => [x.label, x.width, x.hot]), [['Session', '34%', false], ['Week', '61%', false]]);
    assert.match(m[0].right, /^34% · resets in 2h 00m$/);
    assert.match(m[1].right, /^61% · resets in 3d 0h$/);
    // Off-peak at 02:00 UTC: the next peak is today's 12:00, ten hours away.
    assert.match(c.textContent, /Off-peak · next PEAK in 10h 00m/);

    render({ anthropic: { mode: 'client', usage: usage(85, null), opts: {} } });
    const only = meters(cardTitled(host, 'Anthropic'));
    assert.deepEqual(only.map(x => [x.label, x.width, x.hot]), [['Session', '85%', true]],
      'no weekly window reported, no Week meter; 85% is past the red step');
  } finally {
    window.close();
  }
});

test('Anthropic: during peak hours the clock is a filling meter, and the chart follows a window', () => {
  const { window, host, render } = load(ANTHROPIC_PEAK);
  try {
    const u = { ...usage(10, 20, ANTHROPIC_PEAK),
      sessionWindow: { start: ANTHROPIC_PEAK - 3600e3, end: ANTHROPIC_PEAK + 4 * 3600e3 },
      history: [{ t: ANTHROPIC_PEAK - 1800e3, session: 5 }, { t: ANTHROPIC_PEAK, session: 10 }] };
    render({ anthropic: { mode: 'client', usage: u, opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    const peak = meters(c).find(m => m.label === 'Peak hours');
    assert.ok(peak, 'the peak clock is a meter while in peak');
    assert.ok(peak.peak, 'in the peak colour');
    // 14:00 into a 12:00-18:00 window is a third of the way.
    assert.ok(Math.abs(parseFloat(peak.width) - 100 / 3) < 0.01, peak.width);
    assert.match(peak.right, /^PEAK · 4:00:00 left$/);
    assert.ok(c.querySelector('svg'), 'the usage-since-reset chart rides the card when a window exists');
  } finally {
    window.close();
  }
});

test('Anthropic: a failed read still says what happened', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: { ok: false, error: 'HTTP 401' }, opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'unavailable');
    assert.match(c.textContent, /HTTP 401/);
    assert.match(c.textContent, /Sign in to claude\.ai/);
    assert.equal(meters(c).length, 0);
  } finally {
    window.close();
  }
});

test('a read that got no answer advises a browser restart, not a sign-in', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const stalled = { ok: false, stalled: true, error: 'claude.ai did not answer in 15 s' };
    render({ anthropic: { mode: 'client', usage: stalled, opts: {} } });
    let c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'no answer');
    assert.match(c.textContent, /claude\.ai did not answer in 15 s\. If claude\.ai opens normally in a tab/);
    assert.match(c.textContent, /restart the browser/);
    assert.doesNotMatch(c.textContent, /Sign in/);

    render({ openai: { mode: 'client', opts: {}, usage: {
      ok: true, stale: true, stalled: true, error: 'chatgpt.com did not answer in 15 s',
      session: { percent: 42, windowName: '5-hour' },
    } } });
    c = cardTitled(host, 'OpenAI');
    assert.equal(meters(c).length, 1, 'older numbers still draw');
    assert.match(c.textContent, /Last refresh: chatgpt\.com did not answer in 15 s; .*restart the browser/);
  } finally {
    window.close();
  }
});

test('OpenAI: the window names come from the payload; a failed read links to chatgpt.com', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ openai: { mode: 'client', opts: {}, usage: {
      ok: true, plan: 'plus',
      session: { percent: 42, windowName: '5-hour', resetsAt: new Date(DS_PEAK + 600e3).toISOString() },
      weekly: { percent: 9, windowName: '7-day' },
    } } });
    let c = cardTitled(host, 'OpenAI');
    assert.equal(pill(c).textContent, 'plus');
    assert.deepEqual(meters(c).map(x => [x.label, x.width]), [['5-hour', '42%'], ['7-day', '9%']]);
    assert.match(meters(c)[0].right, /resets in 10m 00s/);
    assert.match(c.textContent, /ChatGPT and Codex share this allowance/);
    assert.equal(c.querySelector('svg'), null, 'no weekly window yet: no chart');

    render({ openai: { mode: 'client', opts: {}, usage: { ok: false, error: 'HTTP 500' } } });
    c = cardTitled(host, 'OpenAI');
    assert.equal(pill(c).textContent, 'unavailable');
    const a = c.querySelector('a');
    assert.ok(a && new URL(a.href).hostname === 'chatgpt.com', 'the fix is a sign-in, so the card links to it');

    render({ openai: { mode: 'client', opts: {}, usage: {
      ok: true, limitReached: true, reachedType: 'primary_window',
      session: { percent: 100, windowName: '5-hour' },
    } } });
    c = cardTitled(host, 'OpenAI');
    assert.equal(pill(c).textContent, 'limit reached');
    assert.ok(meters(c)[0].hot, 'an exhausted window is red whatever its percentage');
    assert.match(c.textContent, /Limit reached \(primary_window\)/);
  } finally {
    window.close();
  }
});

// A Copilot Free reading and a connected VS Code window whose Copilot is `account`.
const copilotUsage = (login = 'octo-editor') => ({
  ok: true, login, plan: 'free', resetsAt: new Date(DS_PEAK + 2 * 86400e3).toISOString(),
  chat: { percent: 25, used: 50, total: 200, unlimited: false },
  completions: { percent: 5.2, used: 103, total: 2000, unlimited: false },
  premium: null,
});
const copilotRow = (account = 'octo-editor') => ({
  kind: 'mcp_client', friendly: 'GitHub Copilot Chat', model: 'gpt-6-luna',
  copilot: { model: 'gpt-6-luna', account, chat_title: 'fix the parser', chat_turns: 2,
             requests: 3, workspace: 'c:\work' },
});

test('GitHub Copilot: the monthly quotas become meters, with the account and the VS Code session', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ copilot: { mode: 'tab', usage: copilotUsage(), opts: {}, rows: [copilotRow()] } });
    const c = cardTitled(host, 'GitHub Copilot');
    assert.equal(pill(c).textContent, 'free');
    assert.deepEqual(meters(c).map(m => [m.label, m.right]),
      [['Chat', '25% · 50 of 200 · resets in 2d 0h'], ['Code completions', '5.2% · 103 of 2000 · resets in 2d 0h']]);
    // Nothing is wrong, so nothing is said about the account or the reset below the meters.
    assert.doesNotMatch(c.textContent, /github\.com account|monthly quotas reset|octo-editor/);
    assert.match(c.textContent, /VS Code \(c:\work\): Model: gpt-6-luna · Chat: "fix the parser" · 2 turns/);
    assert.doesNotMatch(c.textContent, /not the editor's/);
  } finally {
    window.close();
  }
});

test('GitHub Copilot: a browser on another account than the editor draws a card without numbers', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ copilot: { mode: 'tab', usage: copilotUsage('octo-personal'), opts: {}, rows: [copilotRow()] },
             deepseek: { mode: 'client', opts: {} } });
    const c = cardTitled(host, 'GitHub Copilot');
    assert.ok(c, "in 'tab' mode no row says \"other account\", so the card has to");
    assert.equal(pill(c).textContent, 'other account');
    assert.deepEqual(meters(c), [], "another account's quota is not the editor's, so no meters");
    assert.match(c.textContent, /signed in to github\.com as octo-personal, but VS Code's Copilot uses octo-editor/);
    assert.match(c.textContent, /Switch to octo-editor on github\.com/);
    assert.match(c.textContent, /VS Code \(c:\work\): Model: gpt-6-luna/);
    // Only a KNOWN difference changes it: with no VS Code window to compare against, the numbers stay.
    render({ copilot: { mode: 'tab', usage: copilotUsage('octo-personal'), opts: {}, rows: [] } });
    assert.equal(meters(cardTitled(host, 'GitHub Copilot')).length, 2);
  } finally {
    window.close();
  }
});

test('signed out draws no card for OpenAI, GitHub Copilot, Mistral or Gemini; Anthropic keeps only its peak clock', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: { ok: false, error: 'HTTP 401', signedOut: true }, opts: {} },
             openai: { mode: 'client', usage: { ok: false, signedOut: true }, opts: {} },
             copilot: { mode: 'tab', usage: { ok: false, signedOut: true }, opts: {}, rows: [copilotRow()] },
             mistral: { mode: 'tab', usage: { ok: false, signedOut: true }, opts: {} },
             gemini: { mode: 'tab', usage: { ok: false, signedOut: true }, opts: {} },
             deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['Anthropic', 'DeepSeek'],
      'the peak clocks need no account, so they stay');
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'signed out');
    assert.match(c.textContent, /Off-peak · next PEAK in/);
    assert.doesNotMatch(c.textContent, /Session|Account usage unavailable/);
  } finally {
    window.close();
  }
});

test('GitHub Copilot: a failed read (signed in) says so and still lists the VS Code session', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ copilot: { mode: 'tab', usage: { ok: false, error: 'HTTP 500' }, opts: {}, rows: [copilotRow()] } });
    const c = cardTitled(host, 'GitHub Copilot');
    assert.equal(pill(c).textContent, 'unavailable');
    assert.equal(c.querySelector('a').href, 'https://github.com/login');
    assert.match(c.textContent, /Model: gpt-6-luna/);
  } finally {
    window.close();
  }
});

// The live reading of 2026-11-26, with the reset five days and a bit after `now`.
const mistralUsage = (over = {}, now = DS_PEAK) => {
  const resetsAt = new Date(now + 5 * 86400e3 + 3600e3 + 60e3).toISOString();
  return {
    ok: true, accountId: 'abc', plan: 'Pro', percent: 0.13369414333333332, budget: 255, spent: 0.3409, currency: 'EUR',
    resetsAt,
    api: { percent: 0.010619, budget: 25.5, spent: 0.0027, currency: 'EUR', resetsAt },
    ...over,
  };
};

test('Mistral AI: a Vibe & Studio meter and an API meter, each with its money, percentage and reset', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ mistral: { mode: 'tab', usage: mistralUsage(), opts: {} } });
    const c = cardTitled(host, 'Mistral AI');
    assert.equal(pill(c).textContent, 'Pro', 'the plan, as OpenAI and Copilot show theirs');
    // jsdom 31's CSSOM rounds a style value to 6 decimals, jsdom 30 kept every digit: compare at 4.
    assert.deepEqual(meters(c).map(m => [m.label, m.right, `${parseFloat(m.width).toFixed(4)}%`, m.hot]), [
      ['Vibe & Studio', '€0.34 of €255 · 0.1% · resets in 5d 1h', '0.1337%', false],
      ['API', '€0.00 of €25.50 · 0% · resets in 5d 1h', '0.0106%', false],
    ]);
    const fills = [...c.querySelectorAll('.meter .fill')].map(f => f.style.background);
    assert.deepEqual(fills, ['rgb(142, 95, 208)', 'rgb(0, 137, 123)'], 'violet monthly, teal for the API line');
    assert.doesNotMatch(c.textContent, /Pay-as-you-go|over/i, 'nothing is wrong, so nothing is added');
    assert.equal(c.querySelector('svg'), null, 'no chart before a window exists');
  } finally {
    window.close();
  }
});

test('Mistral AI: the pill says "signed in" only while the plan is unknown, and the API meter is optional', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ mistral: { mode: 'tab', usage: mistralUsage({ plan: null, api: null }), opts: {} } });
    const c = cardTitled(host, 'Mistral AI');
    assert.equal(pill(c).textContent, 'signed in');
    assert.deepEqual(meters(c).map(m => m.label), ['Vibe & Studio'], 'no API allowance, no API meter');
    assert.equal(pill(c).className.includes('granted'), true);
    render({ mistral: { mode: 'tab', usage: mistralUsage({ plan: 'Team' }), opts: {} } });
    assert.equal(pill(cardTitled(host, 'Mistral AI')).textContent, 'Team');
    assert.deepEqual(meters(cardTitled(host, 'Mistral AI')).map(m => m.label), ['Vibe & Studio', 'API']);
  } finally {
    window.close();
  }
});

test('Mistral AI: over an allowance keeps its bar full, goes red and a note names which one', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ mistral: { mode: 'tab', opts: {},
      usage: mistralUsage({ percent: 121.6, spent: 310.08 }) } });
    let c = cardTitled(host, 'Mistral AI');
    assert.equal(pill(c).textContent, 'Pro', 'no "over budget" pill any more');
    const [vibe, api] = meters(c);
    assert.equal(vibe.width, '100%', 'clamped, not 121.6%');
    assert.equal(vibe.hot, true);
    assert.equal(api.hot, false);
    assert.match(vibe.right, /^€310\.08 of €255 · 121\.6% · over budget · resets in/);
    assert.match(c.textContent, /Vibe & Studio is over its included allowance; pay-as-you-go bills the excess\./);
    assert.doesNotMatch(c.textContent, /API usage is over/);

    const resetsAt = new Date(DS_PEAK + 86400e3).toISOString();
    render({ mistral: { mode: 'tab', opts: {}, usage: mistralUsage({
      api: { percent: 130, budget: 25.5, spent: 33.15, currency: 'EUR', resetsAt },
    }) } });
    c = cardTitled(host, 'Mistral AI');
    const [vibe2, api2] = meters(c);
    assert.deepEqual([vibe2.hot, api2.hot, api2.width], [false, true, '100%']);
    assert.match(api2.right, /^€33\.15 of €25\.50 · 130% · over budget/);
    assert.match(c.textContent, /API usage is over its included allowance; pay-as-you-go bills the excess\./);
    assert.doesNotMatch(c.textContent, /Vibe & Studio is over/);
    assert.doesNotMatch(c.textContent, /Pay-as-you-go is on/);
  } finally {
    window.close();
  }
});

test('Mistral AI: waiting, failed and stale readings each say something', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ mistral: { mode: 'tab', usage: null, opts: {} } });
    assert.equal(pill(cardTitled(host, 'Mistral AI')).textContent, 'waiting');
    assert.match(host.textContent, /Waiting for admin\.mistral\.ai/);

    render({ mistral: { mode: 'tab', usage: { ok: false, error: 'HTTP 500' }, opts: {} } });
    const c = cardTitled(host, 'Mistral AI');
    assert.equal(pill(c).textContent, 'unavailable');
    assert.equal(c.querySelector('a').href, 'https://chat.mistral.ai/');
    assert.match(c.textContent, /Usage unavailable: HTTP 500/);

    render({ mistral: { mode: 'tab', usage: mistralUsage({ stale: true }), opts: {} } });
    assert.match(cardTitled(host, 'Mistral AI').textContent, /Last refresh failed; these numbers are the previous reading\./);
    assert.equal(meters(cardTitled(host, 'Mistral AI')).length, 2, 'the old numbers still show');
  } finally {
    window.close();
  }
});

test('Mistral AI: the chart has a violet Vibe & Studio line and a teal API line on one axis, and the meters wear the same colours', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const end = DS_PEAK + 5 * 86400e3;
    const win = { start: end - 30 * 86400e3, end };
    const usage = mistralUsage({
      monthlyWindow: win, monthlyHistory: [{ t: DS_PEAK - 3600e3, monthly: 0.1 }, { t: DS_PEAK, monthly: 0.13 }],
      apiWindow: win, apiHistory: [{ t: DS_PEAK - 3600e3, api: 0.01 }, { t: DS_PEAK, api: 0.011 }],
    });
    render({ mistral: { mode: 'tab', usage, opts: {} } });
    const c = cardTitled(host, 'Mistral AI');
    assert.deepEqual([...c.querySelectorAll('polyline')].map(p => p.getAttribute('stroke')), ['#8e5fd0', '#00897b']);
    assert.equal(c.querySelectorAll('.usage-axis').length, 1);
    const head = c.querySelector('.usage-chart').firstChild.textContent;
    assert.match(head, /● Vibe & Studio/);
    assert.match(head, /● API/);
    assert.doesNotMatch(head, /Code completions/);
    assert.equal(c.querySelector('.meter .fill').style.background, 'rgb(142, 95, 208)', 'monthly: violet');
  } finally {
    window.close();
  }
});

test('Mistral AI: a redraw with a new number keeps the card and the meter, and changes the text in place', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ mistral: { mode: 'tab', usage: mistralUsage(), opts: {} } });
    const card = cardTitled(host, 'Mistral AI');
    const fill = card.querySelector('.meter .fill');
    render({ mistral: { mode: 'tab', usage: mistralUsage({ percent: 40, spent: 102 }), opts: {} } });
    assert.equal(cardTitled(host, 'Mistral AI'), card);
    assert.equal(card.querySelector('.meter .fill'), fill);
    assert.equal(fill.style.width, '40%');
    assert.match(card.querySelector('.meter .lbl span').textContent, /^€102\.00 of €255 · 40% /);
  } finally {
    window.close();
  }
});

// The reading gemini-data.js hands over (fixture account, never a real one), the 5-hour
// window ending two hours and the weekly one three days after `now`.
const geminiUsage = (over = {}, now = DS_PEAK) => ({
  ok: true, accountId: '100000000000000000001', accountEmail: 'user@example.org', plan: 'Pro', tier: 'TIER1',
  session: { percent: 12, windowName: '5-hour', windowSeconds: 18000,
    resetsAt: new Date(now + 2 * 3600e3).toISOString() },
  weekly: { percent: 3, windowName: 'weekly', windowSeconds: 604800,
    resetsAt: new Date(now + 3 * 86400e3).toISOString() },
  ...over,
});

test('Google Gemini: a 5-hour and a Week meter in their window colours, the plan as the pill, no account line', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: geminiUsage(), opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'Pro');
    assert.equal(pill(c).className.includes('granted'), true);
    assert.deepEqual(meters(c).map(m => [m.label, m.right, m.width, m.hot]), [
      ['5-hour', '12% · resets in 2h 00m', '12%', false],
      ['Week', '3% · resets in 3d 0h', '3%', false],
    ]);
    const fills = [...c.querySelectorAll('.meter .fill')].map(f => f.style.background);
    assert.equal(fills[0].includes('accent'), true, '5-hour: the session blue');
    assert.equal(fills[1], 'rgb(67, 160, 71)', 'week: the weekly green');
    assert.doesNotMatch(c.textContent, /Account:|account:|user@example/);
    assert.equal(c.querySelector('svg'), null, 'no window sampled yet: no chart');
    assert.doesNotMatch(c.textContent, /Last refresh/);
  } finally {
    window.close();
  }
});

test('Google Gemini: without a plan the pill says "signed in", a hot window goes red', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {},
      usage: geminiUsage({ plan: null, accountEmail: undefined,
        session: { percent: 85, windowName: '5-hour', windowSeconds: 18000 } }) } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'signed in');
    assert.doesNotMatch(c.textContent, /Account:/);
    const [five] = meters(c);
    assert.equal(five.hot, true);
    assert.equal(five.right, '85%', 'no reset date, no countdown');

    // A window the page did not report draws no meter.
    render({ gemini: { mode: 'tab', opts: {}, usage: geminiUsage({ session: null }) } });
    assert.deepEqual(meters(cardTitled(host, 'Google Gemini')).map(m => m.label), ['Week']);
  } finally {
    window.close();
  }
});

test('Google Gemini: waiting, failed, stalled and stale readings each say something', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: null, opts: {} } });
    assert.equal(pill(cardTitled(host, 'Google Gemini')).textContent, 'waiting');
    assert.match(host.textContent, /Waiting for gemini\.google\.com/);

    render({ gemini: { mode: 'tab', usage: { ok: false, error: 'HTTP 500' }, opts: {} } });
    let c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'unavailable');
    assert.match(c.textContent, /Usage unavailable: HTTP 500/);
    const a = c.querySelector('a');
    assert.equal(a.href, 'https://gemini.google.com/');
    assert.equal(a.target, '_blank');
    assert.equal(a.rel, 'noreferrer');
    assert.equal(meters(c).length, 0);

    render({ gemini: { mode: 'tab', opts: {}, usage: { ok: false, stalled: true,
      error: 'gemini.google.com did not answer in 15 s' } } });
    c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'no answer');
    assert.match(c.textContent, /gemini\.google\.com did not answer in 15 s\. If gemini\.google\.com opens normally in a tab/);
    assert.match(c.textContent, /restart the browser/);
    assert.doesNotMatch(c.textContent, /Sign in/);

    render({ gemini: { mode: 'tab', opts: {}, usage: geminiUsage({ stale: true, error: 'HTTP 502' }) } });
    c = cardTitled(host, 'Google Gemini');
    assert.equal(meters(c).length, 2, 'the old numbers still show');
    assert.match(c.textContent, /Last refresh failed; these numbers are the previous reading\./);
    assert.doesNotMatch(c.textContent, /restart the browser/);

    render({ gemini: { mode: 'tab', opts: {}, usage: geminiUsage({
      stale: true, stalled: true, error: 'gemini.google.com did not answer in 15 s' }) } });
    c = cardTitled(host, 'Google Gemini');
    assert.equal(meters(c).length, 2);
    assert.match(c.textContent, /Last refresh: gemini\.google\.com did not answer in 15 s; these numbers are the previous reading\. If gemini\.google\.com opens normally/);
  } finally {
    window.close();
  }
});

test('Google Gemini: a signed-in account with no usage page says so, and never claims numbers', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {},
      usage: { ok: true, noLimits: true, session: null, weekly: null, accountId: null, plan: null } } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'no limits');
    assert.match(c.textContent, /None of the Google accounts signed in to this browser has Gemini usage limits to show/);
    assert.match(c.textContent, /Workspace accounts have no usage page/);
    assert.equal(meters(c).length, 0);
    assert.doesNotMatch(c.textContent, /Account:|No usage data yet|unavailable/);
  } finally {
    window.close();
  }
});

test('Google Gemini: the chart has a 5-hour and a weekly line, each on its own axis', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const end = DS_PEAK + 3 * 86400e3;
    const base = geminiUsage({
      weeklyWindow: { start: end - 7 * 86400e3, end },
      weeklyHistory: [{ t: DS_PEAK - 3600e3, weekly: 2 }, { t: DS_PEAK, weekly: 3 }],
    });
    render({ gemini: { mode: 'tab', opts: {}, usage: base } });
    let c = cardTitled(host, 'Google Gemini');
    assert.equal(c.querySelectorAll('polyline').length, 1, 'no 5-hour window yet: the weekly line only');
    assert.ok(c.querySelector('.usage-chart'), 'the chart wears the pane class');

    render({ gemini: { mode: 'tab', opts: {}, usage: { ...base,
      sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
      history: [{ t: DS_PEAK - 1800e3, session: 10 }, { t: DS_PEAK, session: 12 }] } } });
    c = cardTitled(host, 'Google Gemini');
    assert.deepEqual([...c.querySelectorAll('polyline')].map(p => p.getAttribute('stroke')).sort(),
      ['#43a047', 'var(--accent, #2b6cb0)'].sort(), 'session blue and weekly green, as on the meters');
    assert.equal(c.querySelectorAll('.usage-axis').length, 2);
  } finally {
    window.close();
  }
});

test('Google Gemini: a redraw with a new number keeps the card and the meter, and changes the text in place', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: geminiUsage(), opts: {} } });
    const card = cardTitled(host, 'Google Gemini');
    const fill = card.querySelector('.meter .fill');
    render({ gemini: { mode: 'tab', usage: geminiUsage({
      session: { percent: 40, windowName: '5-hour', resetsAt: new Date(DS_PEAK + 3600e3).toISOString() } }), opts: {} } });
    assert.equal(cardTitled(host, 'Google Gemini'), card);
    assert.equal(card.querySelector('.meter .fill'), fill, 'the bar is resized, not replaced');
    assert.equal(fill.style.width, '40%');
    assert.equal(card.querySelector('.meter .lbl span').textContent, '40% · resets in 1h 00m');
  } finally {
    window.close();
  }
});

test('a Gemini view module that did not load is reported by name, not as a sign-out', () => {
  const { window, host, render } = load(DS_PEAK, ['vendor/gemini-view.js']);
  try {
    render({ gemini: { mode: 'tab', usage: geminiUsage(), opts: {} },
             deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['DeepSeek']);
    assert.match(host.textContent, /The Google Gemini panel did not load/);
    assert.doesNotMatch(host.textContent, /signed out/);
  } finally {
    window.close();
  }
});

test('DeepSeek: peak is a filling meter at double price, off-peak names the next window', () => {
  let { window, host, render } = load(DS_PEAK);
  try {
    render({ deepseek: { mode: 'client', opts: {} } });
    const c = cardTitled(host, 'DeepSeek');
    assert.equal(pill(c).textContent, 'peak');
    const m = meters(c)[0];
    assert.equal(m.label, 'Peak window');
    // 02:00 into 01:00-04:00 is a third of the way.
    assert.ok(Math.abs(parseFloat(m.width) - 100 / 3) < 0.01, m.width);
    assert.match(m.right, /^double price · 2:00:00 left$/);
    assert.match(c.textContent, /01:00–04:00 and 06:00–10:00 UTC, Monday to Friday/);
  } finally {
    window.close();
  }
  ({ window, host, render } = load(ANTHROPIC_PEAK));
  try {
    render({ deepseek: { mode: 'client', opts: {} } });
    const c = cardTitled(host, 'DeepSeek');
    assert.equal(pill(c).textContent, 'off-peak');
    assert.equal(meters(c).length, 0);
    // 14:00 UTC Monday: the next window is Tuesday 01:00, eleven hours away.
    assert.match(c.textContent, /Half price · next PEAK in 11h 00m/);
  } finally {
    window.close();
  }
});

test('a provider missing from the state draws no card, and an empty state still says something', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['DeepSeek']);
    render({});
    assert.equal(cards(host).length, 0);
    assert.match(host.textContent, /No usage sources are loaded/);
  } finally {
    window.close();
  }
});

test('when every enabled provider is signed out the pane says why instead of going blank', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ openai: { mode: 'client', usage: { ok: false, signedOut: true }, opts: {} } });
    assert.equal(cards(host).length, 0);
    assert.match(host.textContent, /every enabled provider is signed out in this browser/);
  } finally {
    window.close();
  }
});

test('a Mistral view module that did not load is reported by name, not as a sign-out', () => {
  const { window, host, render } = load(DS_PEAK, ['vendor/mistral-view.js']);
  try {
    render({ mistral: { mode: 'tab', usage: mistralUsage(), opts: {} },
             deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['DeepSeek']);
    assert.match(host.textContent, /The Mistral AI panel did not load/);
    assert.doesNotMatch(host.textContent, /signed out/);
  } finally {
    window.close();
  }
});

test('a view module that did not load is reported as such, not as a sign-out', () => {
  const { window, host, render } = load(DS_PEAK, ['vendor/copilot-view.js']);
  try {
    render({ copilot: { mode: 'tab', usage: copilotUsage(), opts: {}, rows: [] } });
    assert.equal(cards(host).length, 0);
    assert.match(host.textContent, /The GitHub Copilot panel did not load/);
    assert.doesNotMatch(host.textContent, /signed out/);
    // Next to a card that did draw, it is still said.
    render({ copilot: { mode: 'tab', usage: copilotUsage(), opts: {}, rows: [] },
             deepseek: { mode: 'client', opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['DeepSeek']);
    assert.match(host.textContent, /The GitHub Copilot panel did not load/);
  } finally {
    window.close();
  }
});

test('OpenAI: the 5-hour trace and the weekly one share the chart, each on its own axis', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const end = DS_PEAK + 2 * 86400e3;
    const base = {
      ok: true, plan: 'plus',
      session: { percent: 42, windowName: '5-hour' },
      weekly: { percent: 9, windowName: 'weekly', resetsAt: new Date(end).toISOString() },
      weeklyWindow: { start: DS_PEAK - 86400e3, end },
      weeklyHistory: [{ t: DS_PEAK - 3600e3, weekly: 8 }, { t: DS_PEAK, weekly: 9 }],
    };
    render({ openai: { mode: 'client', opts: {}, usage: base } });
    let c = cardTitled(host, 'OpenAI');
    assert.equal(c.querySelectorAll('polyline').length, 1, 'no session window yet: the weekly line only');

    render({ openai: { mode: 'client', opts: {}, usage: { ...base,
      sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
      history: [{ t: DS_PEAK - 1800e3, session: 40 }, { t: DS_PEAK, session: 42 }] } } });
    c = cardTitled(host, 'OpenAI');
    assert.equal(c.querySelectorAll('polyline').length, 2, 'the 5-hour trace joins the weekly one');
    assert.equal(c.querySelectorAll('.usage-axis').length, 2);
    assert.match(c.textContent, /Session/);
    assert.match(c.textContent, /Weekly/);

    // A session window alone is enough for a chart, e.g. a plan with no weekly window.
    render({ openai: { mode: 'client', opts: {}, usage: { ok: true, session: base.session,
      sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
      history: [{ t: DS_PEAK, session: 42 }] } } });
    assert.equal(cardTitled(host, 'OpenAI').querySelectorAll('polyline').length, 1);
  } finally {
    window.close();
  }
});

test('GitHub Copilot: the chart carries the quota the bar follows and code completions, on one month axis', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const end = DS_PEAK + 2 * 86400e3;
    const win = { start: DS_PEAK - 28 * 86400e3, end };
    const usage = Object.assign(copilotUsage(), {
      monthlyWindow: win,
      monthlyHistory: [{ t: DS_PEAK - 3600e3, monthly: 24 }, { t: DS_PEAK, monthly: 25 }],
      completionsWindow: win,
      completionsHistory: [{ t: DS_PEAK - 3600e3, completions: 5 }, { t: DS_PEAK, completions: 5.2 }],
    });
    render({ copilot: { mode: 'tab', usage, opts: {}, rows: [] } });
    const c = cardTitled(host, 'GitHub Copilot');
    assert.deepEqual([...c.querySelectorAll('polyline')].map(p => p.getAttribute('stroke')),
      ['#8e5fd0', '#00897b'], 'the charted quota in violet, code completions in teal');
    assert.equal(c.querySelectorAll('.usage-axis').length, 1, 'both quotas share the month, so one axis row');
    assert.equal(c.querySelectorAll('svg line[stroke-dasharray="2 2"]').length, 1, 'and one "now" marker');
    const legend = c.querySelector('.usage-chart').firstChild.textContent;
    assert.match(legend, /● Chat/, 'the line is named for the quota, not just "Monthly"');
    assert.match(legend, /● Code completions/);
    // The meter of each quota wears its line's colour.
    const [m1, m2] = [...c.querySelectorAll('.meter .fill')];
    assert.equal(m1.style.background, 'rgb(142, 95, 208)');
    assert.equal(m2.style.background, 'rgb(0, 137, 123)');

    // Completions alone (nothing else capped) still draw; so does the quota alone.
    render({ copilot: { mode: 'tab', opts: {}, rows: [], usage: { ...usage, chat: null, monthlyWindow: undefined } } });
    assert.equal(cardTitled(host, 'GitHub Copilot').querySelectorAll('polyline').length, 1);
    render({ copilot: { mode: 'tab', opts: {}, rows: [], usage: { ...usage, completions: { unlimited: true } } } });
    assert.equal(cardTitled(host, 'GitHub Copilot').querySelectorAll('polyline').length, 1);
    render({ copilot: { mode: 'tab', usage, opts: {}, rows: [] } });

    // Without a window (nothing sampled yet), or with nothing capped, there is no chart.
    render({ copilot: { mode: 'tab', usage: copilotUsage(), opts: {}, rows: [] } });
    assert.equal(cardTitled(host, 'GitHub Copilot').querySelector('svg'), null);
  } finally {
    window.close();
  }
});

test('meters wear the colour of the chart line of their window; hot stays red', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const copilot = Object.assign(copilotUsage(), {});
    render({ anthropic: { mode: 'client', usage: usage(34, 85), opts: {} },
             copilot: { mode: 'tab', usage: copilot, opts: {}, rows: [] } });
    const fills = (title) => [...cardTitled(host, title).querySelectorAll('.meter .fill')];
    const [session, week] = fills('Anthropic');
    assert.equal(session.style.background.includes('accent'), true, 'session: the accent blue');
    assert.equal(week.classList.contains('hot'), true);
    assert.equal(week.style.background, '', 'a hot meter keeps the red, not the window colour');
    const [premium] = fills('GitHub Copilot');
    assert.equal(premium.style.background, 'rgb(142, 95, 208)', 'monthly: violet');

    render({ anthropic: { mode: 'client', usage: usage(34, 40), opts: {} } });
    assert.equal(fills('Anthropic')[1].style.background, 'rgb(67, 160, 71)', 'weekly: the logo green');
  } finally {
    window.close();
  }
});

test('a redraw touches only what changed: unchanged nodes, chart included, stay the same objects', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const end = DS_PEAK + 2 * 86400e3;
    const reading = (sessionPct, weeklyHistory) => ({
      ok: true, plan: 'plus',
      session: { percent: sessionPct, windowName: '5-hour', resetsAt: new Date(DS_PEAK + 3600e3).toISOString() },
      weekly: { percent: 9, windowName: 'weekly', resetsAt: new Date(end).toISOString() },
      weeklyWindow: { start: DS_PEAK - 86400e3, end }, weeklyHistory,
      sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
      history: [{ t: DS_PEAK - 1800e3, session: 40 }, { t: DS_PEAK, session: sessionPct }],
    });
    const state = (u) => ({ openai: { mode: 'client', opts: {}, usage: u },
      deepseek: { mode: 'client', opts: {} } });
    render(state(reading(42, [{ t: DS_PEAK, weekly: 9 }])));
    const before = {
      card: cardTitled(host, 'OpenAI'), svg: host.querySelector('svg'),
      weekMeter: host.querySelectorAll('.meter')[1], deepseek: cardTitled(host, 'DeepSeek'),
      session: host.querySelector('.meter .fill'),
    };
    assert.equal(host.querySelector('.meter .lbl span').textContent, '42% · resets in 1h 00m');

    // The same reading again, and then one where only a number moved.
    render(state(reading(42, [{ t: DS_PEAK, weekly: 9 }])));
    render(state(reading(55, [{ t: DS_PEAK, weekly: 9 }])));
    assert.equal(cardTitled(host, 'OpenAI'), before.card, 'the card is not rebuilt');
    assert.equal(host.querySelector('svg'), before.svg, 'nor is the chart');
    assert.equal(host.querySelectorAll('.meter')[1], before.weekMeter);
    assert.equal(cardTitled(host, 'DeepSeek'), before.deepseek);
    assert.equal(host.querySelector('.meter .fill'), before.session, 'the bar is resized, not replaced');
    assert.equal(host.querySelector('.meter .fill').style.width, '55%');
    assert.equal(host.querySelector('.meter .lbl span').textContent, '55% · resets in 1h 00m');
    assert.equal(host.querySelectorAll('polyline').length, 2);

    // A new chart sample changes the polyline's points in place.
    const line = host.querySelector('polyline[stroke="#43a047"]');
    render(state(reading(55, [{ t: DS_PEAK - 3600e3, weekly: 8 }, { t: DS_PEAK, weekly: 9 }])));
    assert.equal(host.querySelector('polyline[stroke="#43a047"]'), line);
    assert.equal(line.getAttribute('points').split(' ').length, 2);

    // A different shape still comes out right: a card leaves, a note appears, a card changes kind.
    render({ openai: { mode: 'client', opts: {}, usage: { ok: false, error: 'HTTP 500' } } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent), ['OpenAI']);
    assert.equal(pill(cardTitled(host, 'OpenAI')).textContent, 'unavailable');
    assert.equal(host.querySelector('svg'), null);
    assert.ok(host.querySelector('a'), 'the sign-in link is drawn');
    render({});
    assert.equal(cards(host).length, 0);
    assert.match(host.textContent, /No usage sources are loaded/);
    assert.equal(host.childNodes.length, 1);
  } finally {
    window.close();
  }
});

// Ultra reports only a weekly limit. The card shows the Week meter, not "No usage data yet."
test('Anthropic: a weekly-only reading (no 5-hour session) still draws the Week meter', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const u = usage(0, 12);
    u.session = null;
    render({ anthropic: { mode: 'client', usage: u, opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'signed in');
    assert.deepEqual(meters(c).map(x => [x.label, x.width]), [['Week', '12%']]);
    assert.doesNotMatch(c.textContent, /No usage data yet/);
  } finally {
    window.close();
  }
});

// A Free plan answers 200 with no limits: say what it means, not "No usage data yet."
test('Anthropic: a signed-in reading with noLimits names the account and its Free plan', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: { ok: true, session: null, weekly: null, noLimits: true, plan: 'free', accountEmail: 'me@example.org' }, opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'free');
    assert.match(c.textContent, /Account me@example\.org reports a Free plan, which has no usage limits\./);
    assert.match(c.textContent, /with the account Claude Code uses/);
    assert.doesNotMatch(c.textContent, /No usage data yet/);
  } finally {
    window.close();
  }
});

// A stale no-limits reading is an old identity: the card says the refresh failed and names nobody.
test('Anthropic: a stale noLimits reading does not claim a current sign-in or an email', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ anthropic: { mode: 'client', usage: { ok: true, session: null, weekly: null, noLimits: true, plan: 'free',
      accountEmail: 'old@example.org', stale: true, error: 'HTTP 404' }, opts: {} } });
    const c = cardTitled(host, 'Anthropic');
    assert.equal(pill(c).textContent, 'last refresh failed');
    assert.doesNotMatch(c.textContent, /old@example\.org|Free plan/);
  } finally {
    window.close();
  }
});

// The same weekly-only shape from OpenAI: a Week meter, not "unavailable".
test('OpenAI: a weekly-only reading (no 5-hour window) still draws the weekly meter', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const u = usage(0, 12);
    u.session = null;
    u.weekly.windowName = 'weekly';
    render({ openai: { mode: 'client', usage: u, opts: {} } });
    const c = cardTitled(host, 'OpenAI');
    assert.deepEqual(meters(c).map(x => [x.label, x.width]), [['Weekly', '12%']]);
    assert.doesNotMatch(c.textContent, /unavailable/);
  } finally {
    window.close();
  }
});

// A plan that caps only code completions: they are the card's one meter, not a main figure
// plus the same quota again.
test('GitHub Copilot: completions as the only capped quota draw one meter', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const usage = copilotUsage();
    usage.chat = { percent: 0, used: 0, total: 0, unlimited: true };
    render({ copilot: { mode: 'tab', usage, opts: {}, rows: [] } });
    const c = cardTitled(host, 'GitHub Copilot');
    assert.deepEqual(meters(c).map(x => x.label), ['Code completions']);
    assert.doesNotMatch(c.textContent, /no metered Copilot quota/);
  } finally {
    window.close();
  }
});

test('Copilot and Mistral: a read that got no answer advises a browser restart, with or without older numbers', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ copilot: { mode: 'tab', opts: {}, rows: [], usage: { ok: false, stalled: true,
      error: 'github.com did not answer in 15 s' } } });
    let c = cardTitled(host, 'GitHub Copilot');
    assert.equal(pill(c).textContent, 'no answer');
    assert.match(c.textContent, /github\.com did not answer in 15 s\. If github\.com opens normally in a tab/);
    assert.match(c.textContent, /restart the browser/);
    assert.doesNotMatch(c.textContent, /Sign in/);

    render({ mistral: { mode: 'tab', opts: {}, usage: { ok: false, stalled: true,
      error: 'admin.mistral.ai did not answer in 15 s' } } });
    c = cardTitled(host, 'Mistral AI');
    assert.equal(pill(c).textContent, 'no answer');
    assert.match(c.textContent, /admin\.mistral\.ai did not answer in 15 s\. If admin\.mistral\.ai opens normally/);
    assert.doesNotMatch(c.textContent, /Sign in/);

    render({ copilot: { mode: 'tab', opts: {}, rows: [], usage: Object.assign(copilotUsage(), {
      stale: true, stalled: true, error: 'github.com did not answer in 15 s' }) } });
    c = cardTitled(host, 'GitHub Copilot');
    assert.ok(meters(c).length >= 1, 'older numbers still draw');
    assert.match(c.textContent, /Last refresh: github\.com did not answer in 15 s; these numbers are the previous reading\. If github\.com opens normally/);

    render({ mistral: { mode: 'tab', opts: {}, usage: Object.assign(mistralUsage(), {
      stale: true, stalled: true, error: 'admin.mistral.ai did not answer in 15 s' }) } });
    c = cardTitled(host, 'Mistral AI');
    assert.ok(meters(c).length >= 1);
    assert.match(c.textContent, /Last refresh: admin\.mistral\.ai did not answer in 15 s; these numbers are the previous reading\./);

    // an ordinary failed refresh keeps its short note
    render({ mistral: { mode: 'tab', opts: {}, usage: Object.assign(mistralUsage(), { stale: true, error: 'HTTP 502' }) } });
    c = cardTitled(host, 'Mistral AI');
    assert.match(c.textContent, /Last refresh failed; these numbers are the previous reading\./);
    assert.doesNotMatch(c.textContent, /restart the browser/);
  } finally {
    window.close();
  }
});

// ---- Google Gemini, round 2: Antigravity as a source ---------------------------------------
//
// GeminiView.cardModel decides what the card has (gemini-view.test.mjs pins that); these tests
// pin what the pane makes of it: the headings, the meters and their colours, the notes and the
// sign-in anchor, the chart, and that a redraw keeps the nodes. Fixtures are a user@example.org
// account, never a real one.

const agIn = (ms) => new Date(DS_PEAK + ms).toISOString();
const agWnd = (percent, resetsAt, windowName) => ({
  percent, resetsAt, windowName, windowSeconds: windowName === 'weekly' ? 604800 : 18000,
});
// The Antigravity leg as gemini-data.js builds it, good: both pools, no samples yet.
const agLeg = (over = {}) => Object.assign({
  state: 'ok', ok: true, stale: false, stalled: false, error: null, fetchedAt: DS_PEAK,
  plan: 'Google AI Pro', accountId: '0123456789abcdef', label: 'user@example.org',
  models: {
    session: agWnd(40, agIn(3600e3), '5-hour'), weekly: agWnd(25, agIn(2 * 86400e3), 'weekly'),
    history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null,
  },
  other: { session: agWnd(77.5, agIn(3 * 3600e3), '5-hour'), weekly: agWnd(5, agIn(4 * 86400e3), 'weekly') },
}, over);
// An Antigravity leg with nothing to show.
const agNone = (state, error = null, over = {}) => agLeg(Object.assign({
  state, ok: false, error, plan: null, accountId: null, label: null,
  models: { session: null, weekly: null, history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null },
  other: { session: null, weekly: null },
}, over));
// The same leg with the samples and windows the chart needs.
const agCharted = () => {
  const m = agLeg().models;
  return agLeg({ models: Object.assign(m, {
    history: [{ t: DS_PEAK - 3600e3, session: 30 }, { t: DS_PEAK, session: 40 }],
    sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
    weeklyHistory: [{ t: DS_PEAK - 3600e3, weekly: 20 }, { t: DS_PEAK, weekly: 25 }],
    weeklyWindow: { start: DS_PEAK - 4 * 86400e3, end: DS_PEAK + 3 * 86400e3 },
  }) });
};
const agFlags = (over = {}) => Object.assign({
  ok: true, signedOut: false, stalled: false, stale: false, error: null, noLimits: false,
}, over);
const agOnly = (leg = agLeg(), over = {}) => Object.assign({
  ok: leg.ok, fetchedAt: DS_PEAK, source: 'antigravity', signedOut: leg.state === 'signed_out',
  stale: leg.stale, stalled: false, error: leg.error, app: null, antigravity: leg,
}, over);
// source 'both': the app good (its fields at the top level, its flags in `app`), or, with `appOver`,
// in that state instead (only its flags).
const agBoth = (leg = agLeg(), appOver = null, appExtra = {}) => (appOver
  ? { ok: leg.ok, fetchedAt: DS_PEAK, source: 'both', signedOut: false, stale: false,
      stalled: !!appOver.stalled, error: appOver.error || null,
      app: agFlags(Object.assign({ ok: false }, appOver)), antigravity: leg }
  : Object.assign(geminiUsage(appExtra), { source: 'both', app: agFlags(), stale: false, stalled: false,
      antigravity: leg }));

// A colour as the browser stores it on a style, so a meter's fill and a chart line's stroke
// (a var() or a hex) compare equal.
const painted = (window, color) => {
  const probe = window.document.createElement('div');
  probe.style.background = color;
  return probe.style.background;
};
const fills = (c) => [...c.querySelectorAll('.meter .fill')].map(f => f.style.background);
const subs = (c) => [...c.querySelectorAll('.usage-sub')].map(n => n.textContent);
const COL = (window) => window.UsageChart.COLORS;

test('Google Gemini, Antigravity alone: two headed pools, the Gemini models in the window colours, no account line', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: agOnly(), opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'Google AI Pro');
    assert.equal(pill(c).className.includes('granted'), true);
    assert.deepEqual(subs(c), ['Antigravity · Gemini models', 'Antigravity · Claude and GPT models']);
    assert.doesNotMatch(c.textContent, /Gemini app/);
    assert.deepEqual(meters(c).map(m => [m.label, m.right, m.width]), [
      ['5-hour', '40% · resets in 1h 00m', '40%'],
      ['Week', '25% · resets in 2d 0h', '25%'],
      ['5-hour', '77.5% · resets in 3h 00m', '77.5%'],
      ['Week', '5% · resets in 4d 0h', '5%'],
    ]);
    const f = fills(c);
    assert.equal(f[0], painted(window, COL(window).session), 'Gemini models 5-hour: the session colour');
    assert.equal(f[1], painted(window, COL(window).weekly), 'Gemini models week: the weekly colour');
    assert.equal(f[2], '', 'the Claude and GPT pool has no chart line, so no colour of its own');
    assert.equal(f[3], '');
    // The heading precedes its meters; nothing follows the last meter.
    const order = [...c.children].map(n => n.className.split(' ')[0]);
    assert.deepEqual(order, ['card-head', 'usage-sub', 'meter', 'meter', 'usage-sub', 'meter', 'meter']);
    assert.doesNotMatch(c.textContent, /Account:|account:|user@example/);
    assert.equal(c.querySelector('svg'), null, 'no window sampled yet: no chart');
    assert.doesNotMatch(c.textContent, /previous reading|Last refresh/);
  } finally {
    window.close();
  }
});

test('Google Gemini, Antigravity alone: one pool draws one heading, and a hot window goes red', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const leg = agLeg({ plan: null, label: null,
      models: Object.assign(agLeg().models, { session: agWnd(85, null, '5-hour') }),
      other: { session: null, weekly: null } });
    render({ gemini: { mode: 'tab', usage: agOnly(leg), opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'signed in');
    assert.deepEqual(subs(c), ['Antigravity · Gemini models'], 'an empty pool draws no heading');
    assert.doesNotMatch(c.textContent, /Account:/);
    const [five] = meters(c);
    assert.equal(five.hot, true);
    assert.equal(five.right, '85%');
  } finally {
    window.close();
  }
});

test('Google Gemini, Antigravity alone: the chart has a 5-hour and a weekly line in the meters\' colours', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: agOnly(agCharted()), opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    const chart = c.querySelector('.usage-chart');
    assert.ok(chart, 'the chart wears the pane class');
    assert.equal(c.lastChild, chart, 'and closes the card');
    const strokes = [...c.querySelectorAll('polyline')].map(p => painted(window, p.getAttribute('stroke')));
    assert.deepEqual(strokes.sort(), fills(c).slice(0, 2).sort(), 'each Gemini models meter shares its line\'s colour');
  } finally {
    window.close();
  }
});

test('Google Gemini, Antigravity alone: each state with no numbers says one short thing, in its own pill', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const cases = [
      ['not_running', null, 'not running', 'unknown', /^Antigravity is not running on the computer BrowserPlug's server runs on\.$/],
      ['signed_out', null, 'signed out', 'unknown', /^Antigravity is running, but nobody is signed in to it\.$/],
      ['unreadable', 'HTTP 500', 'unavailable', 'denied', /^Antigravity's usage could not be read \(HTTP 500\)\.$/],
      ['pending', null, 'waiting', 'unknown', /^Reading Antigravity…$/],
      ['no_server', 'not connected', 'no server', 'denied', /not connected to it\.$/],
      ['server_no_answer', 'timed out', 'no answer', 'denied', /older than this extension/],
    ];
    for (const [state, error, text, tone, re] of cases) {
      render({ gemini: { mode: 'tab', usage: agOnly(agNone(state, error)), opts: {} } });
      const c = cardTitled(host, 'Google Gemini');
      assert.ok(c, `${state}: the card is drawn, even for a signed-out Antigravity`);
      assert.equal(pill(c).textContent, text, state);
      assert.equal(pill(c).className.includes(tone), true, `${state}: ${tone}`);
      assert.deepEqual(subs(c), ['Antigravity'], state);
      assert.equal(meters(c).length, 0, state);
      const notes = [...c.querySelectorAll('.usage-note')];
      assert.equal(notes.length, 1, `${state}: one note`);
      assert.match(notes[0].textContent, re, state);
      assert.equal(c.querySelector('a'), null, `${state}: Antigravity has no sign-in link`);
    }
  } finally {
    window.close();
  }
});

const HELD_AT = new Date(2026, 11, 15, 9, 5).getTime();   // the same wall time on every machine
const agHeldLeg = (over = {}) => agLeg(Object.assign({ state: 'not_running', held: true, stale: true, asOf: HELD_AT }, over));

test('Google Gemini, Antigravity alone: a held reading draws dimmed with "as of" in the heading and no note', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {},
      usage: agOnly(agHeldLeg({ error: 'connection refused' })) } });
    let c = cardTitled(host, 'Google Gemini');
    assert.equal(meters(c).length, 4, 'the old numbers still draw');
    assert.equal(pill(c).textContent, 'Google AI Pro');
    assert.equal(c.querySelector('.usage-note'), null, 'no stale note line any more');
    assert.doesNotMatch(c.textContent, /previous reading|did not answer the latest/);
    assert.equal(subs(c)[0].endsWith('as of 09:05') || /as of (\d{2}:\d{2}|\d+ \w{3} \d{2}:\d{2})$/.test(subs(c)[0]), true, subs(c)[0]);
    const dim = [...c.querySelectorAll('.usage-dim')];
    assert.equal(dim.length, 2, 'both pools are dimmed');
    assert.ok(dim.every(d => d.querySelector('.meter')), 'a dimmed block holds its meters');
    assert.match(c.querySelector('.usage-dim .usage-sub').title, /Antigravity is not running on the computer BrowserPlug's server runs on\. Showing the reading from /);

    // A live reading has nothing dimmed.
    render({ gemini: { mode: 'tab', opts: {}, usage: agOnly(agLeg()) } });
    assert.equal(cardTitled(host, 'Google Gemini').querySelector('.usage-dim'), null);

    // The server's own stale reading is drawn the same way.
    render({ gemini: { mode: 'tab', opts: {}, usage: agOnly(agLeg({ held: true, asOf: HELD_AT, stale: true, error: 'HTTP 502' })) } });
    c = cardTitled(host, 'Google Gemini');
    assert.equal(c.querySelector('.usage-note'), null);
    assert.equal(c.querySelectorAll('.usage-dim').length, 2);
  } finally {
    window.close();
  }
});

test('Google Gemini, Antigravity alone: not installed is one quiet note, nothing dimmed', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {}, usage: agOnly(agNone('not_installed', 'Antigravity is not installed')) } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'not installed');
    assert.deepEqual(subs(c), ['Antigravity']);
    const notes = [...c.querySelectorAll('.usage-note')];
    assert.equal(notes.length, 1);
    assert.equal(notes[0].textContent, 'Antigravity is not installed on the computer BrowserPlug\'s server runs on.');
    assert.equal(c.querySelector('.usage-dim'), null);
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: one leg failing leaves the other drawn, each with its own note', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    // Antigravity signed out, the app fine: its note is kept (those numbers may be another account's).
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agNone('signed_out')) } });
    let c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'Pro');
    assert.deepEqual(subs(c), ['Gemini app', 'Antigravity']);
    assert.deepEqual(meters(c).map(m => m.width), ['12%', '3%'], 'the app\'s meters draw');
    assert.match(c.textContent, /Antigravity is running, but nobody is signed in to it\./);
    assert.equal(c.querySelector('a'), null);

    // Not running, nothing held: the card is the app's alone, with no word about Antigravity.
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agNone('not_running')) } });
    c = cardTitled(host, 'Google Gemini');
    assert.deepEqual(subs(c), [], 'no headings at all, as for the app alone');
    assert.deepEqual(meters(c).map(m => m.width), ['12%', '3%']);
    assert.equal(c.querySelector('.usage-note'), null);
    assert.doesNotMatch(c.textContent, /Antigravity/);

    // The app failing (an error with the sign-in anchor), Antigravity fine.
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agLeg(), { error: 'HTTP 500' }) } });
    c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'Google AI Pro', 'the plan of the leg that has numbers');
    assert.deepEqual(subs(c), ['Gemini app', 'Antigravity · Gemini models', 'Antigravity · Claude and GPT models']);
    assert.deepEqual(meters(c).map(m => m.width), ['40%', '25%', '77.5%', '5%']);
    const links = [...c.querySelectorAll('a')];
    assert.equal(links.length, 1);
    assert.equal(links[0].textContent, 'gemini.google.com');
    assert.equal(links[0].href, 'https://gemini.google.com/');
    assert.equal(links[0].target, '_blank');
    assert.equal(links[0].rel, 'noreferrer');
    const appNote = links[0].parentNode;
    assert.equal(appNote.textContent, 'Usage unavailable: HTTP 500. Sign in at gemini.google.com in this browser '
      + 'to see the 5-hour and weekly limits here.', 'the sentence is whole around its anchor');
    assert.equal(appNote.previousSibling.textContent, 'Gemini app', 'the note sits under the app\'s heading');
    // With the app's fields gone, the Antigravity meters take the chart colours of the Both layout.
    assert.equal(fills(c)[0], painted(window, COL(window).monthly));
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: the app signed out still draws the card, with the link; the app alone draws none', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agLeg(), { signedOut: true }) } });
    let c = cardTitled(host, 'Google Gemini');
    assert.ok(c, 'Antigravity has numbers, so the card shows');
    assert.match(c.textContent, /Not signed in to gemini\.google\.com in this browser\. Sign in there/);
    assert.equal(c.querySelectorAll('a').length, 1);
    assert.equal(meters(c).length, 4);

    // Both legs failing: still a card, the two notes, no numbers.
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agNone('signed_out'), { signedOut: true }) } });
    c = cardTitled(host, 'Google Gemini');
    assert.ok(c);
    assert.equal(meters(c).length, 0);
    assert.equal(c.querySelectorAll('.usage-note').length, 2);

    // Antigravity quiet and the app signed out: as the app alone, no card at all.
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agNone('not_installed'), { signedOut: true }) } });
    assert.equal(cardTitled(host, 'Google Gemini'), undefined);

    render({ gemini: { mode: 'tab', opts: {}, usage: { ok: false, signedOut: true, source: 'app' } } });
    assert.equal(cardTitled(host, 'Google Gemini'), undefined);
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: a stalled or Workspace app leg keeps its round-1 wording beside Antigravity', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {},
      usage: agBoth(agLeg(), { stalled: true, error: 'gemini.google.com did not answer in 15 s' }) } });
    let c = cardTitled(host, 'Google Gemini');
    assert.match(c.textContent, /gemini\.google\.com did not answer in 15 s\. If gemini\.google\.com opens normally in a tab/);
    assert.equal(c.querySelector('a'), null, 'a stall is not a sign-in problem');
    assert.equal(meters(c).length, 4);

    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agLeg(), { ok: true, noLimits: true }) } });
    c = cardTitled(host, 'Google Gemini');
    assert.match(c.textContent, /None of the Google accounts signed in to this browser has Gemini usage limits to show/);
    assert.equal(meters(c).length, 4);
  } finally {
    window.close();
  }
});

// ---- Google Gemini, round 3: source Both draws two columns --------------------------------
//
// With both legs holding numbers the model carries `columns` (gemini-view.test.mjs pins its
// shape); the pane paints Antigravity on the left and the app on the right, then only the
// sections' account lines and notes. The Antigravity track is one bar cut in half (top: Gemini
// models, bottom: Claude and GPT models, dimmed); the app's is a plain bar.

const colsOf = (c) => [...c.querySelectorAll('.usage-cols > .usage-col')];
const rowsOf = (col) => [...col.querySelectorAll('.meter')].map(m => ({
  el: m,
  label: m.querySelector('.lbl b').textContent,
  right: m.querySelector('.lbl span').textContent,
  title: m.getAttribute('title'),
  split: m.querySelector('.track').classList.contains('split'),
  fills: [...m.querySelectorAll('.fill')],
}));
const chartedBoth = () => {
  const end = DS_PEAK + 3 * 86400e3;
  return agBoth(agCharted(), null, {
    sessionWindow: { start: DS_PEAK - 3600e3, end: DS_PEAK + 4 * 3600e3 },
    history: [{ t: DS_PEAK - 1800e3, session: 10 }, { t: DS_PEAK, session: 12 }],
    weeklyWindow: { start: end - 7 * 86400e3, end },
    weeklyHistory: [{ t: DS_PEAK - 3600e3, weekly: 2 }, { t: DS_PEAK, weekly: 3 }],
  });
};

test('Google Gemini, both sources: two columns, Antigravity left with split tracks, the app right, no key line, a grouped chart', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', usage: chartedBoth(), opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'Pro', 'with both, the app\'s plan names the card');
    // The columns come first, then the chart: no account line between them.
    assert.deepEqual([...c.children].map(n => n.className.split(' ')[0]),
      ['card-head', 'usage-cols', 'usage-chart']);
    assert.equal(c.querySelector('.usage-cols .usage-cols'), null);
    assert.deepEqual(subs(c), ['Antigravity', 'Gemini app'], 'one heading per column, none per pool');
    const [left, right] = colsOf(c);
    assert.equal(colsOf(c).length, 2);
    assert.deepEqual([...left.children].map(n => n.className.split(' ')[0]), ['usage-sub', 'meter', 'meter']);
    assert.deepEqual([...right.children].map(n => n.className.split(' ')[0]), ['usage-sub', 'meter', 'meter']);
    assert.equal(c.querySelector('.usage-note'), null, 'no key line, no account line');
    assert.doesNotMatch(c.textContent, /Account:|account:|Top: Gemini models|user@example/);

    const col = COL(window);
    const [ag5, agW] = rowsOf(left);
    assert.deepEqual([ag5.label, ag5.right, agW.label, agW.right], ['5-hour', '40% · 78%', 'Weekly', '25% · 5%']);
    assert.equal(ag5.split, true);
    assert.equal(ag5.title, 'Gemini models 40% used, resets in 1h 00m\nClaude and GPT models 78% used, resets in 3h 00m');
    assert.equal(agW.title, 'Gemini models 25% used, resets in 2d 0h\nClaude and GPT models 5% used, resets in 4d 0h');
    // Two fills in one track: widths per pool, one colour (the window's chart line), the bottom dimmed.
    assert.deepEqual(ag5.fills.map(f => f.style.width), ['40%', '77.5%']);
    assert.deepEqual(agW.fills.map(f => f.style.width), ['25%', '5%']);
    assert.deepEqual(ag5.fills.map(f => f.style.background), Array(2).fill(painted(window, col.monthly)));
    assert.deepEqual(agW.fills.map(f => f.style.background), Array(2).fill(painted(window, col.completions)));
    assert.deepEqual(ag5.fills.map(f => f.classList.contains('dim')), [false, true]);
    assert.deepEqual(ag5.fills.map(f => f.classList.contains('top') ? 'top' : f.classList.contains('bot') ? 'bot' : ''), ['top', 'bot']);
    assert.equal(ag5.el.querySelector('.track .sep') !== null, true, 'a thin divider between the halves');

    const [app5, appW] = rowsOf(right);
    assert.deepEqual([app5.label, app5.right, appW.label, appW.right], [
      '5-hour', '12%', 'Weekly', '3%']);
    assert.equal(app5.split, false);
    assert.equal(app5.title, '5-hour 12% used, resets in 2h 00m');
    assert.equal(appW.title, 'Weekly 3% used, resets in 3d 0h');
    assert.deepEqual([app5.fills.length, app5.fills[0].style.width, appW.fills[0].style.width], [1, '12%', '3%']);
    assert.equal(app5.fills[0].style.background, painted(window, col.session));
    assert.equal(appW.fills[0].style.background, painted(window, col.weekly));
    assert.equal(new Set([ag5.fills[0], agW.fills[0], app5.fills[0], appW.fills[0]].map(f => f.style.background)).size, 4,
      'four windows, four colours');

    // Right-hand text is short enough for a column about half the popup wide.
    for (const r of [...rowsOf(left), ...rowsOf(right)]) assert.ok(r.right.length <= 12, r.right);

    // The chart is the one grouped legend: Gemini's two entries, then Antigravity's.
    const chart = c.querySelector('.usage-chart');
    assert.equal(c.lastChild, chart);
    // Spacing between entries is flex gap, so the text carries none.
    const legend = chart.firstChild.textContent;
    assert.equal(legend, 'Usage since resetGemini● 5-hour● WeeklyAntigravity● 5-hour● Weekly');
    assert.equal(chart.querySelectorAll('.usage-legend-group').length, 2);
    const strokes = [...chart.querySelectorAll('polyline')].map(p => painted(window, p.getAttribute('stroke')));
    assert.deepEqual(strokes.sort(), [col.session, col.weekly, col.monthly, col.completions].map(x => painted(window, x)).sort());
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: the columns cannot overflow at the popup width (grid of two shrinkable tracks, one-line rows)', () => {
  // jsdom has no layout, so the stylesheet is what is checked: two equal tracks that may shrink
  // below their text, and a label row that never wraps.
  assert.match(POPUP_HTML, /\.usage-cols\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/);
  assert.match(POPUP_HTML, /\.usage-col\s*\{[^}]*min-width:\s*0/);
  assert.match(POPUP_HTML, /\.usage-col \.meter \.lbl\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(POPUP_HTML, /\.usage-col \.usage-sub\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/,
    'a column heading stays on one line, so the two columns\' rows line up');
  assert.match(POPUP_HTML, /\.meter \.track\.split \.fill\.top\s*\{[^}]*top:\s*0/);
  assert.match(POPUP_HTML, /\.meter \.track\.split \.fill\.bot\s*\{[^}]*bottom:\s*0/);
  assert.match(POPUP_HTML, /\.meter \.track\.split \.fill\.dim:not\(\.hot\)\s*\{[^}]*opacity/,
    'the bottom half is dimmed unless hot: a hot half is the same red as the app column\'s bar');
  assert.doesNotMatch(POPUP_HTML, /\.fill\.dim\s*\{/, 'no rule dims a hot half on top of its red');
  // The colours come from the pane's theme variables, never a literal that one theme would lose.
  const block = POPUP_HTML.slice(POPUP_HTML.indexOf('.usage-cols {'), POPUP_HTML.indexOf('/* ---- Footer'));
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,6}\b/);
});

test('Google Gemini: no layout paints an account line or the split-bar key', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const states = {
      'two columns, one address': chartedBoth(),
      'two columns, two addresses': agBoth(agLeg({ label: 'work@corp.example' }), null, { accountEmail: 'me@gmail.example' }),
      'stacked, Antigravity not running': agBoth(agNone('not_running'), null, { accountEmail: 'me@gmail.example' }),
      'stacked, app failing': agBoth(agLeg({ label: 'work@corp.example' }), { error: 'HTTP 500' }),
      'Antigravity only': agOnly(),
      'Gemini app only': geminiUsage(),
    };
    for (const [name, usage] of Object.entries(states)) {
      render({ gemini: { mode: 'tab', opts: {}, usage } });
      const c = cardTitled(host, 'Google Gemini');
      assert.ok(c.querySelector('.meter'), `${name}: the card has numbers to show`);
      assert.doesNotMatch(c.textContent, /Account:|account:|Top: Gemini models|@example|@corp|@gmail/, name);
      assert.equal(c.querySelector('.usage-key'), null, name);
    }
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: an unknown pool leaves its half empty and prints a dash', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const leg = agLeg({ other: { session: null, weekly: agWnd(5, agIn(4 * 86400e3), 'weekly') } });
    render({ gemini: { mode: 'tab', usage: agBoth(leg), opts: {} } });
    const [left] = colsOf(cardTitled(host, 'Google Gemini'));
    const [r5, rW] = rowsOf(left);
    assert.equal(r5.right, '40% · –');
    assert.equal(r5.title, 'Gemini models 40% used, resets in 1h 00m\nClaude and GPT models: no figure');
    assert.deepEqual(r5.fills.map(f => f.style.width), ['40%', '0%'], 'the half is there, empty');
    assert.equal(rW.right, '25% · 5%');

    // The top pool unknown instead: the dash comes first.
    const leg2 = agLeg({ models: Object.assign(agLeg().models, { weekly: null }) });
    render({ gemini: { mode: 'tab', usage: agBoth(leg2), opts: {} } });
    const rows = rowsOf(colsOf(cardTitled(host, 'Google Gemini'))[0]);
    assert.equal(rows[1].right, '– · 5%');
    assert.equal(rows[1].fills[0].style.width, '0%');
    assert.equal(rows[1].fills[1].style.width, '5%');

    // A row with both pools unknown is not drawn at all.
    const leg3 = agLeg({ models: Object.assign(agLeg().models, { weekly: null }),
      other: { session: agWnd(77.5, agIn(3 * 3600e3), '5-hour'), weekly: null } });
    render({ gemini: { mode: 'tab', usage: agBoth(leg3), opts: {} } });
    const [l3, r3] = colsOf(cardTitled(host, 'Google Gemini'));
    assert.deepEqual(rowsOf(l3).map(r => r.label), ['5-hour']);
    assert.deepEqual(rowsOf(r3).map(r => r.label), ['5-hour', 'Weekly'], 'the columns are independent');
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: a half at 80% or more, and an app meter at 80%, go red; the figure printed decides', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const leg = agLeg({
      models: Object.assign(agLeg().models, { session: agWnd(85, agIn(3600e3), '5-hour'), weekly: agWnd(79.4, agIn(86400e3), 'weekly') }),
      other: { session: agWnd(79.6, agIn(3600e3), '5-hour'), weekly: agWnd(10, agIn(86400e3), 'weekly') },
    });
    render({ gemini: { mode: 'tab', usage: agBoth(leg, null, { session: { percent: 90, windowName: '5-hour',
      resetsAt: agIn(3600e3) } }), opts: {} } });
    const [left, right] = colsOf(cardTitled(host, 'Google Gemini'));
    const [r5, rW] = rowsOf(left);
    const hot = (r) => r.fills.map(f => f.classList.contains('hot'));
    assert.deepEqual(hot(r5), [true, true], '85 and 79.6 (printed 80%) are hot');
    assert.deepEqual(hot(rW), [false, false], '79.4 prints 79%');
    assert.equal(r5.fills[0].style.background, '', 'a hot half takes the red from the class, not a window colour');
    assert.equal(r5.fills[1].classList.contains('dim'), true, 'the bottom stays dimmed when hot');
    assert.equal(rW.fills[0].style.background, painted(window, COL(window).completions));
    const [a5, aW] = rowsOf(right);
    assert.deepEqual([hot(a5), hot(aW)], [[true], [false]]);
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: with one leg lacking numbers, or one source picked, the round 2 layout stays (no columns)', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const states = {
      'Antigravity signed out': agBoth(agNone('signed_out')),
      'app failing': agBoth(agLeg(), { error: 'HTTP 500' }),
      'app signed out': agBoth(agLeg(), { signedOut: true }),
      'Antigravity alone': agOnly(),
      'app alone': geminiUsage(),
    };
    for (const [name, usage] of Object.entries(states)) {
      render({ gemini: { mode: 'tab', opts: {}, usage } });
      const c = cardTitled(host, 'Google Gemini');
      assert.equal(c.querySelector('.usage-cols'), null, name);
      assert.equal(c.querySelector('.track.split'), null, name);
      assert.equal(c.querySelector('.usage-key'), null, name);
    }
    // The "signed out" note keeps its full-width place beside the app's meters.
    render({ gemini: { mode: 'tab', opts: {}, usage: states['Antigravity signed out'] } });
    const c = cardTitled(host, 'Google Gemini');
    assert.deepEqual([...c.children].map(n => n.className.split(' ')[0]),
      ['card-head', 'usage-sub', 'meter', 'meter', 'usage-sub', 'usage-note']);
    assert.match(c.lastChild.textContent, /nobody is signed in/);
  } finally {
    window.close();
  }
});

test('Google Gemini, both sources: a held leg still draws the columns, the Antigravity one dimmed, with "as of" and no note', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(agHeldLeg({ error: 'HTTP 502' })) } });
    const c = cardTitled(host, 'Google Gemini');
    const [left, right] = colsOf(c);
    assert.equal(colsOf(c).length, 2);
    assert.ok(left.classList.contains('usage-dim'));
    assert.ok(!right.classList.contains('usage-dim'));
    assert.match(left.querySelector('.usage-sub').textContent, /^Antigravity · (as of )?(\d{2}:\d{2}|\d+ \w{3} \d{2}:\d{2})$/);
    assert.equal(right.querySelector('.usage-sub').textContent, 'Gemini app');
    assert.match(left.querySelector('.usage-sub').title, /Showing the reading from/);
    assert.equal(c.querySelector('.usage-note'), null, 'no note line for a held leg');
    assert.equal(left.querySelectorAll('.meter').length, 2);
    // A window that had reset reads 0 % with a plain figure.
    const reset = Object.assign(agWnd(0, null, '5-hour'), { reset: true });
    const leg = agHeldLeg({ models: Object.assign(agLeg().models, { session: reset }) });
    render({ gemini: { mode: 'tab', opts: {}, usage: agBoth(leg) } });
    const row = rowsOf(colsOf(cardTitled(host, 'Google Gemini'))[0])[0];
    assert.equal(row.right, '0% · 78%');
  } finally {
    window.close();
  }
});

test('Google Gemini: the dim class keeps held figures legible (dimmed, not faint)', () => {
  const m = POPUP_HTML.match(/\.usage-dim\s*\{[^}]*opacity:\s*([0-9.]+)/);
  assert.ok(m, 'one CSS class dims a held reading');
  assert.ok(Number(m[1]) >= 0.5 && Number(m[1]) < 1, `opacity ${m[1]}`);
});

test('Google Gemini, both sources: a redraw with a new percentage keeps the card, columns, bars and notes, and changes numbers in place', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ gemini: { mode: 'tab', opts: {}, usage: chartedBoth() } });
    const card = cardTitled(host, 'Google Gemini');
    const grab = () => ({
      cols: card.querySelector('.usage-cols'),
      subs: [...card.querySelectorAll('.usage-sub')],
      meters: [...card.querySelectorAll('.meter')],
      fills: [...card.querySelectorAll('.meter .fill')],
      seps: [...card.querySelectorAll('.sep')],
      notes: [...card.querySelectorAll('.usage-note')],
      chart: card.querySelector('.usage-chart'),
    });
    const before = grab();
    assert.equal(before.fills.length, 6, 'two split tracks of two fills, two plain bars');
    const leg = agCharted();
    leg.models.session = agWnd(55, agIn(1800e3), '5-hour');
    const next = chartedBoth();
    next.antigravity = leg;
    render({ gemini: { mode: 'tab', opts: {}, usage: next } });
    assert.equal(cardTitled(host, 'Google Gemini'), card);
    const after = grab();
    for (const k of ['subs', 'meters', 'fills', 'seps', 'notes']) assert.deepEqual(after[k], before[k], k);
    assert.equal(after.cols, before.cols);
    assert.equal(after.chart, before.chart, 'the chart stays too');
    assert.equal(before.fills[0].style.width, '55%', 'the top half of the 5-hour track is resized');
    assert.equal(card.querySelectorAll('.meter .lbl span')[0].textContent, '55% · 78%');
    assert.equal(card.querySelector('.meter').getAttribute('title').split('\n')[0],
      'Gemini models 55% used, resets in 30m 00s');

    // A pool turning unknown keeps the same nodes too (an empty half, a dash).
    const gone = chartedBoth();
    gone.antigravity = agCharted();
    gone.antigravity.other = { session: null, weekly: agWnd(5, agIn(4 * 86400e3), 'weekly') };
    render({ gemini: { mode: 'tab', opts: {}, usage: gone } });
    assert.deepEqual(grab().fills, before.fills);
    assert.equal(before.fills[1].style.width, '0%');
    assert.equal(card.querySelectorAll('.meter .lbl span')[0].textContent, '40% · –');
  } finally {
    window.close();
  }
});

test('Google Gemini: the pane paints the model it is given, and decides nothing itself', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    const w = agWnd(61, agIn(3600e3), '5-hour');
    window.GeminiView.cardModel = () => ({
      source: 'both', hidden: false, pill: { tone: 'unknown', text: 'odd' }, signIn: true, chart: false,
      sections: [
        { key: 'app', heading: 'First', meters: [{ label: 'Zed', percent: 61, window: w, slot: 'completions' }],
          notes: [{ kind: 'info', text: 'Open the door and sign in.', link: { label: 'door', href: 'https://example.org/x' } }] },
        { key: 'antigravity', heading: null, meters: [],
          notes: [{ kind: 'error', text: 'plain words', link: null }] },
      ],
    });
    render({ gemini: { mode: 'tab', usage: { ok: true }, opts: {} } });
    const c = cardTitled(host, 'Google Gemini');
    assert.equal(pill(c).textContent, 'odd');
    assert.deepEqual([...c.children].map(n => n.textContent), ['Google Geminiodd',
      'First', 'Zed61% · resets in 1h 00m', 'Open the door and sign in.', 'plain words']);
    assert.equal(fills(c)[0], painted(window, COL(window).completions));
    const a = c.querySelector('a');
    assert.equal(a.textContent, 'door');
    assert.equal(a.href, 'https://example.org/x');
    assert.equal(c.querySelector('svg'), null, 'chart: false draws none');

    // hidden: no card.
    window.GeminiView.cardModel = () => ({ source: 'app', hidden: true, pill: null, sections: [], signIn: false, chart: false });
    render({ gemini: { mode: 'tab', usage: { ok: true }, opts: {} } });
    assert.equal(cardTitled(host, 'Google Gemini'), undefined);
  } finally {
    window.close();
  }
});

test('the cards keep their order with Gemini reading Antigravity: Anthropic, Google Gemini, OpenAI, GitHub Copilot, Mistral AI, DeepSeek', () => {
  const { window, host, render } = load(DS_PEAK);
  try {
    render({ deepseek: { mode: 'client', opts: {} },
             mistral: { mode: 'tab', usage: null, opts: {} },
             copilot: { mode: 'tab', usage: null, opts: {}, rows: [] },
             openai: { mode: 'client', usage: null, opts: {} },
             gemini: { mode: 'tab', usage: agBoth(), opts: {} },
             anthropic: { mode: 'client', usage: null, opts: {} } });
    assert.deepEqual(cards(host).map(c => c.querySelector('h2').textContent),
      ['Anthropic', 'Google Gemini', 'OpenAI', 'GitHub Copilot', 'Mistral AI', 'DeepSeek'],
      'the order is the pane\'s, not the order of the state\'s keys');
  } finally {
    window.close();
  }
});
