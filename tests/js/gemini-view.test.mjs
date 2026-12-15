// Unit tests for extension-gecko/vendor/gemini-view.js (jsdom, no browser).
// Run: node --test tests/js/gemini-view.test.mjs   (or: npm run test:js)
//
// There is no client row for Gemini, so this covers the one text line (usageText), the
// two-window chart, the Options sign-in line (authState, including the stalled wording
// usage-stall.test.mjs pins for the other providers) and the no-limits text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/gemini-view.js'), 'utf8');
const CHART_SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/usage-chart.js'), 'utf8');

// `chart` also loads usage-chart.js, as popup.html does before the view files.
function loadModule({ chart = false } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = dom.window;
  g.globalThis = g;
  // eslint-disable-next-line no-new-func
  if (chart) new Function('window', 'document', 'globalThis', CHART_SRC)(g, g.document, g);
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', SRC)(g, g.document, g);
  return g.GeminiView;
}

const HOUR = 3600e3;
const DAY = 24 * HOUR;
// Countdowns are (resetsAt - Date.now()): a fixture a little past a boundary keeps the
// rendered text stable while the test runs.
const IN = (ms) => new Date(Date.now() + ms + 30e3).toISOString();
const win = (percent, resetsAt, windowName) => ({ percent, resetsAt, windowName });
const usage = (over = {}) => Object.assign({
  ok: true, accountId: '100000000000000000001', accountEmail: 'user@example.org', plan: 'Pro', tier: 'TIER1',
  session: win(12, IN(2 * HOUR + 10 * 60e3), '5-hour'),
  weekly: win(3, IN(3 * DAY + 4 * HOUR), 'weekly'),
}, over);

test('fmtLeft counts down in the largest two units', () => {
  const GV = loadModule();
  assert.equal(GV.fmtLeft(3 * DAY + 4 * HOUR), '3d 4h');
  assert.equal(GV.fmtLeft(2 * HOUR + 5 * 60e3), '2h 05m');
  assert.equal(GV.fmtLeft(-5), '0s');
});

test('usageText: both windows, with the 5-hour reset', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(usage()), '5-hour 12% · weekly 3% · resets in 2h 10m');
});

test('usageText: weekly only counts down the weekly reset', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(usage({ session: null })), 'weekly 3% · resets in 3d 4h');
});

test('usageText: session only', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(usage({ weekly: null })), '5-hour 12% · resets in 2h 10m');
});

test('usageText: no reset time, or one that does not parse, prints no countdown', () => {
  const GV = loadModule();
  const none = usage({ session: win(12, null, '5-hour'), weekly: win(3, null, 'weekly') });
  assert.equal(GV.usageText(none), '5-hour 12% · weekly 3%');
  const bad = usage({ session: win(12, 'soon', '5-hour'), weekly: win(3, undefined, 'weekly') });
  assert.equal(GV.usageText(bad), '5-hour 12% · weekly 3%');
  // The session has no date: the weekly one is the countdown.
  assert.equal(GV.usageText(usage({ session: win(12, null, '5-hour') })), '5-hour 12% · weekly 3% · resets in 3d 4h');
});

test('usageText: percentages are clamped, and a reading with no window is empty', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(usage({ session: win(140, null, '5-hour'), weekly: win(-4, null, 'weekly') })),
    '5-hour 100% · weekly 0%');
  assert.equal(GV.usageText(usage({ session: null, weekly: null })), '');
  assert.equal(GV.usageText(null), '');
});

test('buildUsageChart: null without the chart module or without a window', () => {
  const end = Date.now() + 2 * HOUR;
  const sessionWindow = { start: end - 5 * HOUR, end };
  const withWindow = usage({ sessionWindow, history: [{ t: Date.now(), session: 12 }] });
  assert.equal(loadModule().buildUsageChart(withWindow), null, 'without the chart module');
  const GV = loadModule({ chart: true });
  assert.equal(GV.buildUsageChart(usage()), null, 'a reading with no window draws no chart');
  assert.equal(GV.buildUsageChart(null), null);
  // A weekly window counts only while the reading has a weekly figure.
  const weeklyWindow = { start: Date.now() - DAY, end: Date.now() + 6 * DAY };
  assert.equal(GV.buildUsageChart(usage({ weekly: null, weeklyWindow })), null);
});

test('buildUsageChart: a session line and a weekly line', () => {
  const GV = loadModule({ chart: true });
  const now = Date.now();
  const sessionWindow = { start: now - 3 * HOUR, end: now + 2 * HOUR };
  const weeklyWindow = { start: now - DAY, end: now + 6 * DAY };
  const chart = GV.buildUsageChart(usage({
    sessionWindow, history: [{ t: now - HOUR, session: 5 }, { t: now, session: 12 }],
    weeklyWindow, weeklyHistory: [{ t: now - HOUR, weekly: 2 }, { t: now, weekly: 3 }],
  }));
  assert.equal(chart.querySelectorAll('polyline').length, 2);
  const legend = chart.firstChild.textContent;
  assert.match(legend, /● Session/);
  assert.match(legend, /● Weekly/);
  // Session alone still draws.
  const only = GV.buildUsageChart(usage({ weekly: null, sessionWindow, history: [{ t: now, session: 12 }] }));
  assert.equal(only.querySelectorAll('polyline').length, 1);
});

test('authState: signed in names the plan and the account read', () => {
  const GV = loadModule();
  const ok = GV.authState(usage(), null);
  assert.equal(ok.tone, 'ok');
  assert.equal(ok.signIn, false);
  assert.equal(ok.text, 'Signed in to gemini.google.com in this browser (Pro plan, user@example.org)');
  assert.equal(ok.help, 'Your Gemini usage is readable, so the settings below apply. Right now: '
    + '5-hour 12% · weekly 3% · resets in 2h 10m. They are the limits gemini.google.com/usage shows for the account named above.');
  assert.equal(GV.authState(usage({ accountEmail: null }), null).text,
    'Signed in to gemini.google.com in this browser (Pro plan)');
  assert.equal(GV.authState(usage({ plan: null }), null).text,
    'Signed in to gemini.google.com in this browser (user@example.org)');
  assert.equal(GV.authState(usage({ plan: null, accountEmail: null }), null).text,
    'Signed in to gemini.google.com in this browser');
});

test('authState: a Workspace-only profile is signed in, with the no-limits note as help', () => {
  const GV = loadModule();
  const r = GV.authState({ ok: true, noLimits: true, session: null, weekly: null, accountId: null, plan: null }, null);
  assert.deepEqual(r, {
    tone: 'ok', signIn: false,
    text: 'Signed in to gemini.google.com in this browser',
    help: GV.noLimitsText().note,
  });
});

test('authState: stale keeps the numbers and offers the sign-in button', () => {
  const GV = loadModule();
  const r = GV.authState(usage({ stale: true, error: 'HTTP 502' }), null);
  assert.deepEqual(r, {
    tone: 'warn', signIn: true,
    text: 'Signed in to gemini.google.com, but the last refresh failed.',
    help: 'gemini.google.com did not answer the latest usage read (HTTP 502). The popup keeps showing the '
      + 'last numbers it got until a refresh succeeds.',
  });
});

test('authState: no answer is a stuck connection, with no sign-in button', () => {
  const GV = loadModule();
  const none = GV.authState({ ok: false, stalled: true, error: 'gemini.google.com did not answer in 15 s' }, null);
  assert.equal(none.tone, 'bad');
  assert.equal(none.signIn, false);
  assert.equal(none.text, 'gemini.google.com is not answering BrowserPlug.');
  assert.equal(none.help, 'gemini.google.com did not answer in 15 s. If gemini.google.com opens normally in a tab, '
    + 'the browser is holding a stuck connection for BrowserPlug\'s requests; restart the browser to clear it. '
    + 'Until then the popup shows no Gemini usage.');
  const older = GV.authState({ ok: true, stalled: true, stale: true, error: 'gemini.google.com did not answer in 15 s',
    session: win(1, null, '5-hour') }, null);
  assert.equal(older.signIn, false);
  assert.match(older.help, /keeps showing the last numbers it got\.$/);
});

test('authState: signed out and any other failure offer the sign-in button', () => {
  const GV = loadModule();
  assert.deepEqual(GV.authState({ ok: false, signedOut: true }, null), {
    tone: 'warn', signIn: true,
    text: 'Not signed in to gemini.google.com in this browser.',
    help: 'Gemini usage can only be read with a Google session. Until you sign in, the Usage tab draws no '
      + 'Gemini card. Sign in to gemini.google.com in THIS browser, then Re-check.',
  });
  const bad = GV.authState({ ok: false, error: 'HTTP 500' }, null);
  assert.equal(bad.tone, 'bad');
  assert.equal(bad.signIn, true);
  assert.equal(bad.text, 'Could not read your Gemini usage.');
  assert.match(bad.help, /^The usage read from gemini\.google\.com failed \(HTTP 500\)\./);
  // No reading at all: the failure the caller saw is quoted.
  const none = GV.authState(null, 'the extension did not answer');
  assert.equal(none.tone, 'bad');
  assert.match(none.help, /\(the extension did not answer\)/);
  assert.doesNotMatch(GV.authState(null, null).help, /\(\)/);
});

test('noLimitsText: the pill and the note', () => {
  const GV = loadModule();
  assert.deepEqual(GV.noLimitsText({ ok: true, noLimits: true }), {
    pill: 'no limits',
    note: 'None of the Google accounts signed in to this browser has Gemini usage limits to show '
      + '(Workspace accounts have no usage page).',
  });
});

// ---- round 2: Antigravity as a second source -----------------------------------------
//
// A reading carries `source`. For 'app' (or none) every test above holds; for 'antigravity' and
// 'both' the app leg is `usage.app` plus the top-level app fields and the other leg is
// `usage.antigravity` (the shape gemini-data.js builds). cardModel is the card's whole logic.

const wnd = (percent, resetsAt, windowName) => ({
  percent, resetsAt, windowName, windowSeconds: windowName === 'weekly' ? 604800 : 18000,
});
// The Antigravity leg, good: both pools, no samples yet.
const agLeg = (over = {}) => Object.assign({
  state: 'ok', ok: true, stale: false, stalled: false, error: null, fetchedAt: Date.now(),
  plan: 'Google AI Pro', accountId: '0123456789abcdef', label: 'user@example.org',
  models: {
    session: wnd(40, IN(HOUR), '5-hour'), weekly: wnd(25, IN(2 * DAY), 'weekly'),
    history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null,
  },
  other: { session: wnd(77.5, IN(3 * HOUR), '5-hour'), weekly: wnd(5, IN(4 * DAY), 'weekly') },
}, over);
// An Antigravity leg with nothing: no numbers, and the pools empty.
const agNone = (state, error = null, over = {}) => agLeg(Object.assign({
  state, ok: false, error, plan: null, accountId: null, label: null,
  models: { session: null, weekly: null, history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null },
  other: { session: null, weekly: null },
}, over));
const appFlags = (over = {}) => Object.assign({
  ok: true, signedOut: false, stalled: false, stale: false, error: null, noLimits: false,
}, over);
// source 'antigravity'
const agOnly = (leg = agLeg(), over = {}) => Object.assign({
  ok: leg.ok, fetchedAt: Date.now(), source: 'antigravity', signedOut: leg.state === 'signed_out',
  stale: leg.stale, stalled: false, error: leg.error, app: null, antigravity: leg,
}, over);
// source 'both', the app good: its fields at the top level, its flags in `app`. With `appOver`
// the app leg is in that state instead: no app fields at the top level, only the flags.
const both = (leg = agLeg(), appOver = null, over = {}) => {
  const base = appOver
    ? { ok: leg.ok, fetchedAt: Date.now(), signedOut: false, stale: false, stalled: !!appOver.stalled,
        error: appOver.error || null, app: appFlags(Object.assign({ ok: false }, appOver)) }
    : Object.assign(usage(), { source: 'both', app: appFlags(), stale: false, stalled: false });
  return Object.assign(base, { source: 'both', antigravity: leg }, over);
};
// Round 4: a held leg (the store's `held` / `asOf`): the last reading, kept while Antigravity cannot
// be read. A fixed clock keeps "as of" the same text on every machine.
const NOW = new Date(2026, 11, 15, 12, 0, 0).getTime();
const AS_OF = new Date(2026, 11, 15, 9, 5, 0).getTime();
const agHeld = (over = {}) => agLeg(Object.assign({
  state: 'not_running', held: true, asOf: AS_OF, stale: true, error: null,
}, over));
const APP_LINK = { label: 'gemini.google.com', href: 'https://gemini.google.com/' };
const NOT_RUNNING = 'Antigravity is not running on the computer BrowserPlug\'s server runs on.';
const STALL = 'If gemini.google.com opens normally in a tab, the browser is holding a stuck connection '
  + 'for BrowserPlug\'s requests; restart the browser to clear it.';
const labels = (section) => section.meters.map((m) => m.label);

function loadStubChart() {
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = dom.window;
  g.globalThis = g;
  const calls = [];
  g.UsageChart = { build: (shown, opts) => { calls.push({ shown, opts }); return g.document.createElement('div'); } };
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', SRC)(g, g.document, g);
  return { GV: g.GeminiView, calls };
}

// ---- usageText -------------------------------------------------------------------------

test('usageText: a reading with source app, or none, is round 1\'s text', () => {
  const GV = loadModule();
  const text = '5-hour 12% · weekly 3% · resets in 2h 10m';
  assert.equal(GV.usageText(usage({ source: 'app' })), text);
  assert.equal(GV.usageText(usage()), text);
});

test('usageText: Antigravity alone reads its Gemini models pool, not the Claude and GPT one', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(agOnly()), '5-hour 40% · weekly 25% · resets in 1h 00m');
  assert.equal(GV.usageText(agOnly(agNone('not_running', NOT_RUNNING))), '');
  // The kept numbers of a failed refresh still print.
  assert.equal(GV.usageText(agOnly(agLeg({ state: 'not_running', stale: true }))), '5-hour 40% · weekly 25% · resets in 1h 00m');
});

test('usageText: Both names each source, and a failing leg is left out', () => {
  const GV = loadModule();
  assert.equal(GV.usageText(both()),
    'Gemini app: 5-hour 12% · weekly 3% · resets in 2h 10m; Antigravity: 5-hour 40% · weekly 25% · resets in 1h 00m');
  assert.equal(GV.usageText(both(agNone('not_running', NOT_RUNNING))),
    'Gemini app: 5-hour 12% · weekly 3% · resets in 2h 10m');
  assert.equal(GV.usageText(both(agLeg(), { ok: false, error: 'HTTP 500' })),
    'Antigravity: 5-hour 40% · weekly 25% · resets in 1h 00m');
  assert.equal(GV.usageText(both(agNone('not_running'), { ok: false, error: 'HTTP 500' })), '');
  // A Workspace app leg has no numbers to print.
  assert.equal(GV.usageText(both(agLeg(), { ok: true, noLimits: true })),
    'Antigravity: 5-hour 40% · weekly 25% · resets in 1h 00m');
});

// ---- buildUsageChart ---------------------------------------------------------------------

test('buildUsageChart: source app keeps round 1\'s call exactly', () => {
  const { GV, calls } = loadStubChart();
  const now = Date.now();
  const u = usage({ sessionWindow: { start: now - HOUR, end: now + HOUR }, source: 'app' });
  GV.buildUsageChart(u);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shown, u, 'the reading itself, not a copy');
  assert.deepEqual(calls[0].opts, { session: true, weekly: true });
  assert.equal(GV.buildUsageChart(usage({ source: 'app' })), null, 'no window, no chart');
  assert.equal(calls.length, 1);
});

// A pool with samples and windows, as the store attaches them.
const agWithWindows = (now = Date.now()) => agLeg({
  models: {
    session: wnd(40, IN(HOUR), '5-hour'), weekly: wnd(25, IN(2 * DAY), 'weekly'),
    history: [{ t: now - HOUR, session: 10 }, { t: now, session: 40 }],
    sessionWindow: { start: now - 4 * HOUR, end: now + HOUR },
    weeklyHistory: [{ t: now - HOUR, weekly: 20 }, { t: now, weekly: 25 }],
    weeklyWindow: { start: now - 5 * DAY, end: now + 2 * DAY },
  },
});

test('buildUsageChart: Antigravity alone feeds the session and weekly slots from its Gemini models', () => {
  const { GV, calls } = loadStubChart();
  const leg = agWithWindows();
  GV.buildUsageChart(agOnly(leg));
  assert.equal(calls.length, 1);
  const { shown, opts } = calls[0];
  assert.deepEqual(opts, { session: true, weekly: true });
  assert.equal(shown.sessionWindow, leg.models.sessionWindow);
  assert.equal(shown.weeklyWindow, leg.models.weeklyWindow);
  assert.equal(shown.history, leg.models.history);
  assert.equal(shown.weeklyHistory, leg.models.weeklyHistory);
  assert.equal(shown.weekly, leg.models.weekly, 'the chart needs the weekly figure for its slot');
});

test('buildUsageChart: Antigravity alone passes a flag only for a window it has', () => {
  const { GV, calls } = loadStubChart();
  const leg = agWithWindows();
  leg.models.weeklyWindow = null;
  GV.buildUsageChart(agOnly(leg));
  assert.deepEqual(calls[0].opts, { session: true, weekly: false });
  const none = agLeg();   // numbers, but no window yet
  assert.equal(GV.buildUsageChart(agOnly(none)), null);
  assert.equal(GV.buildUsageChart(agOnly(agNone('not_running'))), null);
  assert.equal(calls.length, 1);
});

test('buildUsageChart: Both gives the app the session and weekly slots and Antigravity the other two', () => {
  const { GV, calls } = loadStubChart();
  const now = Date.now();
  const leg = agWithWindows(now);
  const u = both(leg);
  u.sessionWindow = { start: now - 3 * HOUR, end: now + 2 * HOUR };
  u.weeklyWindow = { start: now - DAY, end: now + 6 * DAY };
  u.history = [{ t: now, session: 12 }];
  u.weeklyHistory = [{ t: now, weekly: 3 }];
  GV.buildUsageChart(u);
  assert.equal(calls.length, 1);
  const { shown, opts } = calls[0];
  assert.deepEqual(opts, {
    session: true, weekly: true,
    sessionLabel: '5-hour', sessionGroup: 'Gemini', weeklyLabel: 'Weekly', weeklyGroup: 'Gemini',
    monthly: true, monthlyLabel: '5-hour', monthlyAxis: 'time', monthlyGroup: 'Antigravity',
    completions: true, completionsLabel: 'Weekly', completionsAxis: 'day', completionsGroup: 'Antigravity',
  });
  // The app's fields stay where they were; the Antigravity samples are filed under the slots' names.
  assert.equal(shown.sessionWindow, u.sessionWindow);
  assert.equal(shown.history, u.history);
  assert.equal(shown.monthlyWindow, leg.models.sessionWindow);
  assert.equal(shown.completionsWindow, leg.models.weeklyWindow);
  assert.deepEqual(shown.monthlyHistory, [{ t: now - HOUR, monthly: 10 }, { t: now, monthly: 40 }]);
  assert.deepEqual(shown.completionsHistory, [{ t: now - HOUR, completions: 20 }, { t: now, completions: 25 }]);
});

test('buildUsageChart: Both passes a slot flag only when its leg has a window', () => {
  const { GV, calls } = loadStubChart();
  const now = Date.now();
  // The app has a 5-hour window but no weekly one; Antigravity has only its weekly one.
  const leg = agWithWindows(now);
  leg.models.sessionWindow = null;
  const u = both(leg);
  u.sessionWindow = { start: now - 3 * HOUR, end: now + 2 * HOUR };
  GV.buildUsageChart(u);
  const o = calls[0].opts;
  assert.equal(o.session, true);
  assert.equal(o.weekly, false);
  assert.equal(o.monthly, false);
  assert.equal(o.completions, true);
  // The app leg failing: the app flags are off and none of its fields leak in.
  GV.buildUsageChart(both(agWithWindows(now), { ok: false, error: 'HTTP 500' }));
  const o2 = calls[1].opts;
  assert.deepEqual([o2.session, o2.weekly, o2.monthly, o2.completions], [false, false, true, true]);
  assert.equal(calls[1].shown.sessionWindow, undefined);
  // Neither leg has a window: no chart, no call.
  assert.equal(GV.buildUsageChart(both(agLeg())), null);
  assert.equal(calls.length, 2);
});

// Round 3 (SPEC-3 section 3): the legend names each source once and the entries are short, which
// saves a row. The old test here pinned the four long names ("Gemini app 5-hour" ...).
test('buildUsageChart: Both with four windows draws four lines under two group names (real chart)', () => {
  const GV = loadModule({ chart: true });
  const now = Date.now();
  const u = both(agWithWindows(now));
  u.sessionWindow = { start: now - 3 * HOUR, end: now + 2 * HOUR };
  u.weeklyWindow = { start: now - DAY, end: now + 6 * DAY };
  u.history = [{ t: now - HOUR, session: 5 }, { t: now, session: 12 }];
  u.weeklyHistory = [{ t: now - HOUR, weekly: 2 }, { t: now, weekly: 3 }];
  const chart = GV.buildUsageChart(u);
  assert.equal(chart.querySelectorAll('polyline').length, 4);
  const legend = chart.firstChild.textContent;
  // Series order keeps each group contiguous: Gemini 5-hour, Gemini weekly, Antigravity 5-hour, weekly.
  // Flex gaps, not spaces, separate the pieces: read the leaf spans in order.
  const leaves = [...chart.firstChild.querySelectorAll('span')].filter((n) => !n.firstElementChild).map((n) => n.textContent);
  assert.equal(leaves.join(' '), 'Usage since reset Gemini ● 5-hour ● Weekly Antigravity ● 5-hour ● Weekly');
  assert.equal(chart.querySelectorAll('.usage-legend-group').length, 2);
  assert.ok(!legend.includes('Gemini app'), 'the group name carries the source');
  // The Antigravity pair alone, with the app gone, still draws its two lines.
  const only = GV.buildUsageChart(both(agWithWindows(now), { ok: false, error: 'HTTP 500' }));
  assert.equal(only.querySelectorAll('polyline').length, 2);
});

// ---- cardModel ---------------------------------------------------------------------------

test('cardModel: no reading yet is round 1\'s waiting card', () => {
  const GV = loadModule();
  assert.deepEqual(GV.cardModel(null), {
    source: 'app', hidden: false, pill: { tone: 'unknown', text: 'waiting' }, signIn: false, chart: false,
    sections: [{
      key: 'app', heading: null, meters: [],
      notes: [{ kind: 'info', text: 'Waiting for gemini.google.com… the first reading arrives with the next refresh.', link: null }],
    }],
  });
});

test('cardModel: app only, signed in: two meters in their window colours, no account, a chart when there is one', () => {
  const GV = loadModule();
  const u = usage();
  const m = GV.cardModel(u);
  assert.equal(m.source, 'app');
  assert.equal(m.hidden, false);
  assert.deepEqual(m.pill, { tone: 'granted', text: 'Pro' });
  assert.equal(m.sections.length, 1);
  const s = m.sections[0];
  assert.equal(s.key, 'app');
  assert.equal(s.heading, null, 'no heading while the app is the only source');
  assert.deepEqual(s.meters, [
    { label: '5-hour', percent: 12, window: u.session, slot: 'session' },
    { label: 'Week', percent: 3, window: u.weekly, slot: 'weekly' },
  ]);
  assert.equal('account' in s, false, 'the card names no account');
  assert.deepEqual(s.notes, []);
  assert.equal(m.signIn, false);
  assert.equal(m.chart, false, 'no window yet');
  const now = Date.now();
  assert.equal(GV.cardModel(usage({ sessionWindow: { start: now - HOUR, end: now + HOUR } })).chart, true);
  // The same with source 'app' spelled out.
  assert.deepEqual(GV.cardModel(Object.assign({}, u, { source: 'app' })).sections, m.sections);
});

test('cardModel: app only, a plan-less and account-less reading', () => {
  const GV = loadModule();
  const m = GV.cardModel(usage({ plan: null, accountEmail: null, weekly: null }));
  assert.deepEqual(m.pill, { tone: 'granted', text: 'signed in' });
  assert.deepEqual(labels(m.sections[0]), ['5-hour']);
  assert.equal('account' in m.sections[0], false);
});

test('cardModel: app only, signed out draws no card', () => {
  const GV = loadModule();
  const m = GV.cardModel({ ok: false, signedOut: true, source: 'app' });
  assert.equal(m.hidden, true);
  assert.deepEqual(m.sections, []);
  assert.equal(m.pill, null);
  assert.equal(GV.cardModel({ ok: false, signedOut: true }).hidden, true);
});

test('cardModel: app only, a failed read names the error and offers the sign-in link', () => {
  const GV = loadModule();
  const m = GV.cardModel({ ok: false, error: 'HTTP 500', signedOut: false, source: 'app' });
  assert.deepEqual(m.pill, { tone: 'denied', text: 'unavailable' });
  assert.deepEqual(m.sections[0].notes, [{
    kind: 'error', link: APP_LINK,
    text: 'Usage unavailable: HTTP 500. Sign in at gemini.google.com in this browser to see the 5-hour and weekly limits here.',
  }]);
  assert.equal(m.signIn, true);
  assert.equal(m.chart, false);
  assert.match(GV.cardModel({ ok: false }).sections[0].notes[0].text, /^Usage unavailable: fetch failed\./);
  // The link label occurs once in the text, so the pane can turn it into an anchor.
  assert.equal(m.sections[0].notes[0].text.split(APP_LINK.label).length, 2);
});

test('cardModel: app only, no answer is a stuck connection and has no sign-in link', () => {
  const GV = loadModule();
  const m = GV.cardModel({ ok: false, stalled: true, error: 'gemini.google.com did not answer in 15 s', source: 'app' });
  assert.deepEqual(m.pill, { tone: 'denied', text: 'no answer' });
  assert.deepEqual(m.sections[0].notes, [
    { kind: 'error', link: null, text: `gemini.google.com did not answer in 15 s. ${STALL}` },
  ]);
  assert.equal(m.signIn, false);
});

test('cardModel: app only, a Workspace account has no limits to show', () => {
  const GV = loadModule();
  const ws = { ok: true, noLimits: true, session: null, weekly: null, accountId: null, plan: null, source: 'app' };
  const m = GV.cardModel(ws);
  assert.deepEqual(m.pill, { tone: 'unknown', text: 'no limits' });
  assert.deepEqual(m.sections[0].notes, [{ kind: 'info', text: GV.noLimitsText().note, link: null }]);
  assert.deepEqual(m.sections[0].meters, []);
  assert.equal(m.chart, false);
  // A stale one adds the stale note.
  const stale = GV.cardModel(Object.assign({}, ws, { stale: true }));
  assert.deepEqual(stale.sections[0].notes.map((n) => n.kind), ['info', 'stale']);
});

test('cardModel: app only, stale numbers stay and say so; a stall adds its advice', () => {
  const GV = loadModule();
  const m = GV.cardModel(usage({ stale: true, error: 'HTTP 502' }));
  assert.deepEqual(m.pill, { tone: 'granted', text: 'Pro' });
  assert.equal(m.sections[0].meters.length, 2);
  assert.deepEqual(m.sections[0].notes, [
    { kind: 'stale', link: null, text: 'Last refresh failed; these numbers are the previous reading.' },
  ]);
  const stalled = GV.cardModel(usage({ stale: true, stalled: true, error: 'gemini.google.com did not answer in 15 s' }));
  assert.deepEqual(stalled.sections[0].notes, [{
    kind: 'stale', link: null,
    text: `Last refresh: gemini.google.com did not answer in 15 s; these numbers are the previous reading. ${STALL}`,
  }]);
});

test('cardModel: Antigravity alone, good: two sections with headings, no colour override for the other pool', () => {
  const GV = loadModule();
  const leg = agLeg();
  const m = GV.cardModel(agOnly(leg));
  assert.equal(m.source, 'antigravity');
  assert.equal(m.hidden, false);
  assert.deepEqual(m.pill, { tone: 'granted', text: 'Google AI Pro' });
  assert.deepEqual(m.sections.map((s) => [s.key, s.heading]), [
    ['antigravity-models', 'Antigravity · Gemini models'],
    ['antigravity-other', 'Antigravity · Claude and GPT models'],
  ]);
  assert.deepEqual(m.sections[0].meters, [
    { label: '5-hour', percent: 40, window: leg.models.session, slot: 'session' },
    { label: 'Week', percent: 25, window: leg.models.weekly, slot: 'weekly' },
  ]);
  assert.deepEqual(m.sections[1].meters, [
    { label: '5-hour', percent: 77.5, window: leg.other.session, slot: null },
    { label: 'Week', percent: 5, window: leg.other.weekly, slot: null },
  ]);
  assert.equal(m.sections.some((s) => 'account' in s), false, 'no section carries an account');
  assert.deepEqual(m.sections.flatMap((s) => s.notes), []);
  assert.equal(m.signIn, false, 'no browser sign-in for Antigravity');
  assert.equal(m.chart, false);
  assert.equal(GV.cardModel(agOnly(agWithWindows())).chart, true);
});

test('cardModel: Antigravity alone, one pool and no label or plan', () => {
  const GV = loadModule();
  const leg = agLeg({ plan: null, label: null, other: { session: null, weekly: null } });
  const m = GV.cardModel(agOnly(leg));
  assert.deepEqual(m.pill, { tone: 'granted', text: 'signed in' });
  assert.deepEqual(m.sections.map((s) => s.key), ['antigravity-models']);
  assert.equal('account' in m.sections[0], false);
  // Only the Claude and GPT pool has numbers: one section, no empty heading above it.
  const none = { session: null, weekly: null, history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null };
  const other = agLeg({ models: none });
  assert.deepEqual(GV.cardModel(agOnly(other)).sections.map((s) => s.key), ['antigravity-other']);
});

test('cardModel: Antigravity alone, every state without numbers is one short note under one heading', () => {
  const GV = loadModule();
  const cases = [
    ['not_running', null, { tone: 'unknown', text: 'not running' }, 'info', NOT_RUNNING],
    ['signed_out', null, { tone: 'unknown', text: 'signed out' }, 'info', 'Antigravity is running, but nobody is signed in to it.'],
    ['unreadable', 'rejected the local token', { tone: 'denied', text: 'unavailable' }, 'error',
      'Antigravity\'s usage could not be read (rejected the local token).'],
    ['pending', null, { tone: 'unknown', text: 'waiting' }, 'info', 'Reading Antigravity…'],
    ['no_server', 'not connected to the BrowserPlug server', { tone: 'denied', text: 'no server' }, 'error',
      'Antigravity is read by the BrowserPlug server, and this browser is not connected to it.'],
    ['server_no_answer', 'the BrowserPlug server did not answer (it may be older than this extension)',
      { tone: 'denied', text: 'no answer' }, 'error',
      'The BrowserPlug server did not answer. It may be older than this extension: update and restart it.'],
  ];
  for (const [state, error, pill, kind, text] of cases) {
    const m = GV.cardModel(agOnly(agNone(state, error)));
    assert.equal(m.hidden, false, state);
    assert.deepEqual(m.pill, pill, state);
    assert.deepEqual(m.sections.map((s) => [s.key, s.heading, s.meters.length]), [['antigravity', 'Antigravity', 0]], state);
    assert.deepEqual(m.sections[0].notes, [{ kind, text, link: null }], state);
    assert.equal(m.signIn, false, state);
    assert.equal(m.chart, false, state);
  }
  // An unreadable one with no error text still says something.
  assert.equal(GV.cardModel(agOnly(agNone('unreadable'))).sections[0].notes[0].text, 'Antigravity\'s usage could not be read.');
});

test('cardModel: Antigravity alone, a held reading is dimmed, says "as of" and adds no note line', () => {
  const GV = loadModule();
  const m = GV.cardModel(agOnly(agHeld()), NOW);
  assert.deepEqual(m.pill, { tone: 'granted', text: 'Google AI Pro' });
  assert.equal(m.sections.length, 2, 'the numbers are still there');
  assert.deepEqual(m.sections.flatMap((s) => s.notes), [], 'no stale note any more');
  assert.deepEqual(m.sections.map((s) => s.heading),
    ['Antigravity \u00b7 Gemini models \u00b7 as of 09:05', 'Antigravity \u00b7 Claude and GPT models']);
  assert.deepEqual(m.sections.map((s) => s.dim), [true, true]);
  assert.equal(m.sections[0].title, `${NOT_RUNNING} Showing the reading from 09:05.`);
  // A live reading is not dimmed and has no title.
  const live = GV.cardModel(agOnly(), NOW);
  assert.deepEqual(live.sections.map((s) => [s.dim, s.title]), [[undefined, undefined], [undefined, undefined]]);
  // The server's own stale reading (state ok, held by the store) is drawn the same way, its error in the title.
  const server = GV.cardModel(agOnly(agLeg({ held: true, asOf: AS_OF, stale: true, error: 'rejected the local token' })), NOW);
  assert.deepEqual(server.sections.flatMap((s) => s.notes), []);
  assert.equal(server.sections[0].title,
    'Antigravity did not answer the latest read (rejected the local token). Showing the reading from 09:05.');
  // Every holding state gives its own sentence as the reason.
  const reason = GV.cardModel(agOnly(agHeld({ state: 'no_server' })), NOW).sections[0].title;
  assert.match(reason, /^Antigravity is read by the BrowserPlug server, and this browser is not connected to it\. Showing/);
  // From another day the heading carries the date.
  const old = GV.cardModel(agOnly(agHeld({ asOf: new Date(2026, 11, 14, 23, 31).getTime() })), NOW);
  assert.equal(old.sections[0].heading, 'Antigravity \u00b7 Gemini models \u00b7 as of 14 Dec 23:31');
});

test('cardModel: Antigravity alone, not installed is one quiet note; nothing held and not running keeps today\'s note', () => {
  const GV = loadModule();
  const m = GV.cardModel(agOnly(agNone('not_installed', 'Antigravity is not installed')));
  assert.deepEqual(m.pill, { tone: 'unknown', text: 'not installed' });
  assert.deepEqual(m.sections.map((s) => [s.key, s.heading, s.meters.length]), [['antigravity', 'Antigravity', 0]]);
  assert.deepEqual(m.sections[0].notes, [{
    kind: 'info', link: null, text: 'Antigravity is not installed on the computer BrowserPlug\'s server runs on.',
  }]);
  assert.equal(m.chart, false);
  assert.equal(m.sections[0].dim, undefined);
});

test('cardModel: Both, every good: three sections, the app\'s plan on the pill, the chart colours on Antigravity', () => {
  const GV = loadModule();
  const m = GV.cardModel(both());
  assert.equal(m.source, 'both');
  assert.deepEqual(m.pill, { tone: 'granted', text: 'Pro' }, 'the app\'s plan, not Antigravity\'s');
  assert.deepEqual(m.sections.map((s) => [s.key, s.heading]), [
    ['app', 'Gemini app'],
    ['antigravity-models', 'Antigravity · Gemini models'],
    ['antigravity-other', 'Antigravity · Claude and GPT models'],
  ]);
  assert.deepEqual(m.sections[0].meters.map((x) => x.slot), ['session', 'weekly']);
  assert.deepEqual(m.sections[1].meters.map((x) => x.slot), ['monthly', 'completions']);
  assert.deepEqual(m.sections[2].meters.map((x) => x.slot), [null, null]);
  assert.deepEqual(m.sections[0].meters.map((x) => x.percent), [12, 3]);
  assert.equal(m.sections.some((s) => 'account' in s), false);
  assert.equal(m.signIn, false);
  assert.equal(m.chart, false, 'no window on either leg yet');
  // Both legs have windows: the chart.
  const now = Date.now();
  const w = both(agWithWindows(now));
  w.sessionWindow = { start: now - HOUR, end: now + HOUR };
  assert.equal(GV.cardModel(w).chart, true);
});

test('cardModel: Both, the app has no plan: Antigravity\'s names the pill', () => {
  const GV = loadModule();
  assert.deepEqual(GV.cardModel(both(agLeg(), null, { plan: null })).pill, { tone: 'granted', text: 'Google AI Pro' });
  assert.deepEqual(GV.cardModel(both(agLeg({ plan: null }), null, { plan: null })).pill, { tone: 'granted', text: 'signed in' });
});

test('cardModel: Both, Antigravity with nothing to show and nothing held is drawn exactly as the app alone', () => {
  const GV = loadModule();
  const reading = usage();       // one reading for both, so no countdown differs by a millisecond
  const alone = GV.cardModel(reading);
  for (const state of ['not_installed', 'not_running', 'unreadable', 'pending', 'no_server', 'server_no_answer']) {
    const m = GV.cardModel(both(agNone(state, state === 'unreadable' ? 'unexpected response' : null), null, reading), NOW);
    assert.deepEqual(m, alone, state);
    assert.ok(!JSON.stringify(m).includes('Antigravity'), state);
  }
  // Signed out is not quiet: those numbers may belong to another account, the card says so.
  const out = GV.cardModel(both(agNone('signed_out')));
  assert.deepEqual(out.pill, { tone: 'granted', text: 'Pro' });
  assert.deepEqual(out.sections.map((s) => s.key), ['app', 'antigravity']);
  assert.equal(out.sections[1].notes.length, 1);
  assert.equal(out.sections[1].heading, 'Antigravity');
});

test('cardModel: Both, the app failing in each state leaves the Antigravity meters whole', () => {
  const GV = loadModule();
  const signedOut = GV.cardModel(both(agLeg(), { signedOut: true }));
  assert.deepEqual(signedOut.pill, { tone: 'granted', text: 'Google AI Pro' });
  assert.deepEqual(signedOut.sections.map((s) => s.key), ['app', 'antigravity-models', 'antigravity-other']);
  assert.equal(signedOut.sections[0].heading, 'Gemini app');
  assert.deepEqual(signedOut.sections[0].notes, [{
    kind: 'info', link: APP_LINK,
    text: 'Not signed in to gemini.google.com in this browser. Sign in there to see the app\'s limits here.',
  }]);
  assert.equal(signedOut.signIn, true);
  assert.equal(signedOut.hidden, false, 'with Antigravity on the card stays');

  const failed = GV.cardModel(both(agLeg(), { error: 'HTTP 500' }));
  assert.deepEqual(failed.sections[0].notes, [{
    kind: 'error', link: APP_LINK,
    text: 'Usage unavailable: HTTP 500. Sign in at gemini.google.com in this browser to see the 5-hour and weekly limits here.',
  }]);
  assert.equal(failed.sections[1].meters.length, 2);

  const stalled = GV.cardModel(both(agLeg(), { stalled: true, error: 'gemini.google.com did not answer in 15 s' }));
  assert.deepEqual(stalled.sections[0].notes, [
    { kind: 'error', link: null, text: `gemini.google.com did not answer in 15 s. ${STALL}` },
  ]);
  assert.equal(stalled.signIn, false);

  const workspace = GV.cardModel(both(agLeg(), { ok: true, noLimits: true }));
  assert.deepEqual(workspace.sections[0].notes, [{ kind: 'info', text: GV.noLimitsText().note, link: null }]);
  assert.deepEqual(workspace.sections[0].meters, []);
  assert.deepEqual(workspace.pill, { tone: 'granted', text: 'Google AI Pro' });
  assert.equal(workspace.chart, false);
});

test('cardModel: Both with the app stale: its note stays in the app section', () => {
  const GV = loadModule();
  const u = both();
  u.stale = true; u.app = appFlags({ stale: true, error: 'HTTP 502' });
  const m = GV.cardModel(u);
  assert.deepEqual(m.sections[0].notes, [
    { kind: 'stale', link: null, text: 'Last refresh failed; these numbers are the previous reading.' },
  ]);
  assert.deepEqual(m.sections[1].notes, []);
});

test('cardModel: Both, neither leg has numbers: one pill from the two', () => {
  const GV = loadModule();
  const none = (leg, app) => GV.cardModel(both(leg, app));
  // The same words from both: that word.
  assert.deepEqual(none(agNone('signed_out'), { signedOut: true }).pill, { tone: 'unknown', text: 'signed out' });
  // Different words: the worse tone, in general terms.
  assert.deepEqual(none(agNone('signed_out'), { error: 'HTTP 500' }).pill, { tone: 'denied', text: 'unavailable' });
  assert.deepEqual(none(agNone('signed_out'), { stalled: true, error: 'x' }).pill, { tone: 'denied', text: 'unavailable' });
  assert.deepEqual(none(agNone('pending'), { signedOut: true }).pill, null, 'a quiet leg: the app alone, signed out, is no card');
  // Round 4: a quiet Antigravity leg takes no part: the pill is the app's alone.
  assert.deepEqual(none(agNone('not_running'), { error: 'HTTP 500' }).pill, { tone: 'denied', text: 'unavailable' });
  assert.deepEqual(none(agNone('server_no_answer', 'x'), { stalled: true, error: 'x' }).pill, { tone: 'denied', text: 'no answer' });
  const m = none(agNone('signed_out'), { error: 'HTTP 500' });
  assert.deepEqual(m.sections.map((s) => s.key), ['app', 'antigravity']);
  assert.equal(m.chart, false);
  assert.equal(none(agNone('not_running'), { signedOut: true }).hidden, true);
});

// ---- authState legs ----------------------------------------------------------------------

test('authState: a reading for source app, or none, has no legs (round 1\'s object)', () => {
  const GV = loadModule();
  assert.equal('legs' in GV.authState(usage(), null), false);
  assert.equal('legs' in GV.authState(usage({ source: 'app' }), null), false);
  assert.equal('legs' in GV.authState(null, 'the extension did not answer'), false);
});

test('authState: Antigravity alone, good', () => {
  const GV = loadModule();
  const r = GV.authState(agOnly(), null);
  assert.deepEqual(r.legs, [{
    key: 'antigravity', tone: 'ok', signIn: false,
    text: 'Antigravity is running and signed in (Google AI Pro plan, user@example.org)',
    help: 'Its usage is readable, so the settings below apply. Right now: Gemini models 5-hour 40% · weekly 25% · '
      + 'resets in 1h 00m; Claude and GPT models 5-hour 77.5% · weekly 5% · resets in 3h 00m. '
      + 'The BrowserPlug server reads them from the Antigravity app on its own computer.',
  }]);
  assert.equal(r.tone, 'ok');
  assert.equal(r.text, r.legs[0].text);
  assert.equal(r.help, r.legs[0].help);
  assert.equal(r.signIn, false);
  // No plan or label: no brackets.
  assert.equal(GV.authState(agOnly(agLeg({ plan: null, label: null })), null).legs[0].text,
    'Antigravity is running and signed in');
});

test('authState: Antigravity alone, each failing state', () => {
  const GV = loadModule();
  const leg = (l) => GV.authState(agOnly(l), null).legs[0];
  assert.deepEqual(leg(agNone('not_running')), {
    key: 'antigravity', tone: 'warn', signIn: false, text: 'Antigravity is not running.',
    help: 'The BrowserPlug server reads Antigravity on the computer it runs on, and found no running Antigravity '
      + 'there. Start it, then Re-check.',
  });
  assert.deepEqual(leg(agNone('signed_out')), {
    key: 'antigravity', tone: 'warn', signIn: false, text: 'Antigravity is not signed in.',
    help: 'Antigravity is running, but nobody is signed in to it. Sign in there, then Re-check.',
  });
  assert.deepEqual(leg(agNone('pending')), {
    key: 'antigravity', tone: 'warn', signIn: false, text: 'Reading Antigravity…',
    help: 'The BrowserPlug server is reading Antigravity for the first time. Re-check in a few seconds.',
  });
  assert.deepEqual(leg(agNone('unreadable', 'rejected the local token')), {
    key: 'antigravity', tone: 'bad', signIn: false, text: 'Could not read Antigravity usage.',
    help: 'The BrowserPlug server could not read Antigravity (rejected the local token). While it keeps failing, the '
      + 'Antigravity numbers are missing from the Usage tab; the rest of BrowserPlug is unaffected.',
  });
  assert.deepEqual(leg(agNone('no_server', 'not connected to the BrowserPlug server')), {
    key: 'antigravity', tone: 'bad', signIn: false, text: 'This browser is not connected to the BrowserPlug server.',
    help: 'Antigravity is read by the BrowserPlug server, not by the extension. Start the server '
      + '(or press Reconnect in the popup), then Re-check.',
  });
  assert.deepEqual(leg(agNone('server_no_answer', 'the BrowserPlug server did not answer (it may be older than this extension)')), {
    key: 'antigravity', tone: 'bad', signIn: false, text: 'The BrowserPlug server did not answer.',
    help: 'the BrowserPlug server did not answer (it may be older than this extension). The server is probably older '
      + 'than this extension and does not know the Antigravity read: update and restart it, then Re-check.',
  });
});

test('authState: Antigravity alone, a held reading names its time, and a stale one warns', () => {
  const GV = loadModule();
  const kept = GV.authState(agOnly(agHeld()), null, NOW).legs[0];
  assert.equal(kept.tone, 'warn');
  assert.match(kept.help, / The card shows the numbers from 09:05\.$/);
  assert.deepEqual(GV.authState(agOnly(agLeg({ held: true, asOf: AS_OF, stale: true, error: 'HTTP 502' })), null, NOW).legs[0], {
    key: 'antigravity', tone: 'warn', signIn: false,
    text: 'Antigravity is readable, but the last refresh failed.',
    help: 'The BrowserPlug server could not refresh Antigravity\'s usage (HTTP 502). The card shows the numbers from 09:05.',
  });
  // A reading with no Antigravity leg at all.
  const none = GV.authState({ source: 'antigravity', ok: false, antigravity: null }, null).legs[0];
  assert.equal(none.tone, 'bad');
  assert.equal(none.text, 'Could not read Antigravity usage.');
});

test('authState: not installed, with Both and with Antigravity alone', () => {
  const GV = loadModule();
  const text = 'Antigravity is not installed on the computer BrowserPlug\'s server runs on.';
  const withBoth = GV.authState(both(agNone('not_installed')), null).legs[1];
  assert.deepEqual(withBoth, { key: 'antigravity', tone: 'warn', signIn: false, text, help: 'The card shows the Gemini app only.' });
  const alone = GV.authState(agOnly(agNone('not_installed')), null).legs[0];
  assert.equal(alone.tone, 'warn');
  assert.equal(alone.signIn, false);
  assert.equal(alone.text, text);
  assert.match(alone.help, /^Install it there/);
});

test('authState: a service that does not answer says so, and suggests restarting Antigravity', () => {
  const GV = loadModule();
  const err = 'Antigravity\'s local service is not answering';
  const leg = GV.authState(agOnly(agNone('unreadable', err)), null).legs[0];
  assert.equal(leg.tone, 'bad');
  assert.match(leg.help, /\(Antigravity's local service is not answering\)\. Restarting Antigravity usually fixes it\./);
  // Any other unreadable error does not promise that.
  assert.ok(!GV.authState(agOnly(agNone('unreadable', 'unrecognised quota answer')), null).legs[0].help.includes('Restarting'));
  // The card's sentence for it.
  const card = GV.cardModel(agOnly(agNone('unreadable', err)));
  assert.equal(card.sections[0].notes[0].text, `${err}.`);
  // Held, the Options line adds the time as well.
  const held = GV.authState(agOnly(agHeld({ state: 'unreadable', error: err })), null, NOW).legs[0];
  assert.match(held.help, /Restarting Antigravity usually fixes it\./);
  assert.match(held.help, /The card shows the numbers from 09:05\./);
  // Stale ok with the same error also suggests restarting Antigravity.
  const staleOk = GV.authState(agOnly(agLeg({ held: true, asOf: AS_OF, stale: true, error: err })), null, NOW).legs[0];
  assert.match(staleOk.help, /Restarting Antigravity usually fixes it\./);
  assert.match(staleOk.help, /The card shows the numbers from 09:05\./);
});

test('asOfText: HH:MM today, "14 Dec 23:31" any other day, and the midnight edges', () => {
  const GV = loadModule();
  const at = (d, h, m, sec = 0) => new Date(2026, 11, d, h, m, sec).getTime();
  assert.equal(GV.asOfText(at(15, 9, 5), at(15, 12, 0)), '09:05');
  assert.equal(GV.asOfText(at(14, 23, 31), at(15, 12, 0)), '14 Dec 23:31');
  // One second after midnight, 23:59:59 the evening before is yesterday; 00:00:00 is today.
  assert.equal(GV.asOfText(at(14, 23, 59, 59), at(15, 0, 0, 1)), '14 Dec 23:59');
  assert.equal(GV.asOfText(at(15, 0, 0, 0), at(15, 0, 0, 1)), '00:00');
  // Just before the next midnight it is still today; one second later it is not.
  assert.equal(GV.asOfText(at(15, 23, 59, 59), at(15, 23, 59, 59)), '23:59');
  assert.equal(GV.asOfText(at(15, 23, 59, 59), at(16, 0, 0, 0)), '15 Dec 23:59');
  // The same day of another month or year is another day.
  assert.equal(GV.asOfText(new Date(2025, 11, 15, 9, 5).getTime(), at(15, 12, 0)), '15 Dec 09:05');
  assert.equal(GV.asOfText(new Date(2026, 10, 15, 9, 5).getTime(), at(15, 12, 0)), '15 Nov 09:05');
  // Not a time: nothing.
  assert.equal(GV.asOfText(null, NOW), '');
  assert.equal(GV.asOfText(NaN, NOW), '');
  assert.equal(GV.asOfText('x', NOW), '');
});

test('authState: Both has the app leg first, with round 1\'s wording, and Antigravity second', () => {
  const GV = loadModule();
  const r = GV.authState(both(), null);
  assert.deepEqual(r.legs.map((l) => l.key), ['app', 'antigravity']);
  const app = r.legs[0];
  assert.equal(app.tone, 'ok');
  assert.equal(app.signIn, false);
  assert.equal(app.text, 'Signed in to gemini.google.com in this browser (Pro plan, user@example.org)');
  // The app's help names only the app's numbers, not Antigravity's.
  assert.equal(app.help, 'Your Gemini usage is readable, so the settings below apply. Right now: '
    + '5-hour 12% · weekly 3% · resets in 2h 10m. They are the limits gemini.google.com/usage shows for the account named above.');
  assert.equal(r.legs[1].key, 'antigravity');
  assert.equal(r.legs[1].tone, 'ok');
  assert.equal(r.tone, 'ok');
  assert.equal(r.signIn, false);
});

test('authState: Both, one leg failing never hides the other, and the top level mirrors the worst', () => {
  const GV = loadModule();
  // The app signed out, Antigravity fine.
  const out = GV.authState(both(agLeg(), { signedOut: true }), null);
  assert.deepEqual(out.legs[0], {
    key: 'app', tone: 'warn', signIn: true,
    text: 'Not signed in to gemini.google.com in this browser.',
    help: 'Gemini usage can only be read with a Google session. Until you sign in, the Usage tab draws no '
      + 'Gemini card. Sign in to gemini.google.com in THIS browser, then Re-check.',
  });
  assert.equal(out.legs[1].tone, 'ok');
  assert.equal(out.tone, 'warn');
  assert.equal(out.text, out.legs[0].text);
  assert.equal(out.signIn, true, 'the button shows while the app leg asks for it');
  // The app failing, Antigravity not running: the worse tone is the app's.
  const bad = GV.authState(both(agNone('not_running'), { error: 'HTTP 500' }), null);
  assert.equal(bad.legs[0].tone, 'bad');
  assert.equal(bad.legs[0].text, 'Could not read your Gemini usage.');
  assert.match(bad.legs[0].help, /^The usage read from gemini\.google\.com failed \(HTTP 500\)\./);
  assert.equal(bad.legs[1].tone, 'warn');
  assert.equal(bad.tone, 'bad');
  // Antigravity worse than the app.
  const ag = GV.authState(both(agNone('no_server', 'x')), null);
  assert.equal(ag.legs[0].tone, 'ok');
  assert.equal(ag.tone, 'bad');
  assert.equal(ag.text, 'This browser is not connected to the BrowserPlug server.');
  assert.equal(ag.signIn, false);
});

test('authState: Both, the app leg keeps round 1\'s stall, stale and no-limits wording', () => {
  const GV = loadModule();
  const stalled = GV.authState(both(agLeg(), { stalled: true, error: 'gemini.google.com did not answer in 15 s' }), null);
  assert.equal(stalled.legs[0].tone, 'bad');
  assert.equal(stalled.legs[0].signIn, false);
  assert.equal(stalled.legs[0].text, 'gemini.google.com is not answering BrowserPlug.');
  assert.match(stalled.legs[0].help, /shows no Gemini usage\.$/);
  const u = both();
  u.app = appFlags({ stale: true, error: 'HTTP 502' });
  const stale = GV.authState(u, null).legs[0];
  assert.equal(stale.tone, 'warn');
  assert.equal(stale.text, 'Signed in to gemini.google.com, but the last refresh failed.');
  assert.match(stale.help, /\(HTTP 502\)/);
  const ws = GV.authState(both(agLeg(), { ok: true, noLimits: true }), null).legs[0];
  assert.deepEqual(ws, {
    key: 'app', tone: 'ok', signIn: false,
    text: 'Signed in to gemini.google.com in this browser', help: GV.noLimitsText().note,
  });
});

// ---- review round 3: an app leg the popup's read did not wait for -------------------------------

test('cardModel: Both with the app leg still reading shows Antigravity\'s numbers and a "reading" note, not an error', () => {
  const GV = loadModule();
  const u = both(agLeg(), { ok: false, pending: true });
  u.app.pending = true;
  const card = GV.cardModel(u);
  const app = card.sections[0];
  assert.equal(app.key, 'app');
  assert.deepEqual(app.notes, [{ kind: 'info', text: 'Reading gemini.google.com…', link: null }]);
  assert.equal(card.signIn, false, 'no sign-in link for a read that is merely under way');
  assert.equal(card.pill.tone, 'granted', 'Antigravity has numbers');
  assert.ok(card.sections.some((s) => s.key === 'antigravity-models' && s.meters.length === 2));
});

test('authState: an app leg that is still reading is a warning without a sign-in button', () => {
  const GV = loadModule();
  const u = both(agLeg(), { ok: false, pending: true });
  u.app.pending = true;
  const leg = GV.authState(u, null).legs[0];
  assert.deepEqual([leg.key, leg.tone, leg.signIn, leg.text], ['app', 'warn', false, 'Reading gemini.google.com…']);
  assert.match(leg.help, /Re-check in a few seconds/);
});

// ---- round 3: Both draws two columns (SPEC-3 section 2) -----------------------------------
//
// `columns` appears only for Both with numbers on both legs; every other model is round 2's,
// key for key (no `columns` entry at all, which the deepEqual on the waiting card relies on).

const half = (row, i) => row.halves[i];

test('cardModel: Both, columns: Antigravity left with split rows, the app right with single bars', () => {
  const GV = loadModule();
  const m = GV.cardModel(both(agLeg({
    models: Object.assign(agLeg().models, { session: wnd(0, IN(HOUR), '5-hour'), weekly: wnd(14, IN(6 * DAY + 18 * HOUR), 'weekly') }),
    other: { session: wnd(0, IN(3 * HOUR), '5-hour'), weekly: wnd(0, IN(4 * DAY), 'weekly') },
  })));
  assert.equal(m.columns.length, 2);
  const [ag, app] = m.columns;
  assert.deepEqual([ag.key, ag.heading], ['antigravity', 'Antigravity']);
  assert.deepEqual([app.key, app.heading], ['app', 'Gemini app']);
  assert.equal('legend' in ag || 'legend' in app, false, 'no key line under a column');
  assert.deepEqual(ag.rows.map((r) => [r.key, r.kind, r.label, r.text]), [
    ['session', 'split', '5-hour', '0% · 0%'], ['weekly', 'split', 'Weekly', '14% · 0%'],
  ]);
  // Top half: the Gemini models pool in the colour of that window's Antigravity chart line; bottom:
  // the Claude and GPT pool, the same slot, dimmed.
  const weekly = ag.rows[1];
  assert.deepEqual(weekly.halves.map((h) => [h.pool, h.percent, h.slot, h.dim, h.hot]), [
    ['models', 14, 'completions', false, false], ['other', 0, 'completions', true, false],
  ]);
  assert.deepEqual(ag.rows[0].halves.map((h) => h.slot), ['monthly', 'monthly']);
  assert.equal(half(weekly, 0).window.percent, 14, 'the store\'s window rides along');
  assert.equal(weekly.title, 'Gemini models 14% used, resets in 6d 18h\nClaude and GPT models 0% used, resets in 4d 0h');
  // The app keeps its own chart colours and shows one figure.
  assert.deepEqual(app.rows.map((r) => [r.key, r.kind, r.label, r.percent, r.slot, r.hot, r.text]), [
    ['session', 'meter', '5-hour', 12, 'session', false, '12%'], ['weekly', 'meter', 'Weekly', 3, 'weekly', false, '3%'],
  ]);
  assert.equal(app.rows[0].title, '5-hour 12% used, resets in 2h 10m');
  // The round 2 sections are still there, whole: their notes are painted below.
  assert.deepEqual(m.sections.map((s) => s.key), ['app', 'antigravity-models', 'antigravity-other']);
});

test('cardModel: no layout carries an account or the split-bar key, so the card cannot paint them', () => {
  const GV = loadModule();
  const models = [
    GV.cardModel(both()),
    GV.cardModel(both(agLeg({ label: 'work@corp.example' }), null, { accountEmail: 'me@gmail.example' })),
    GV.cardModel(both(agLeg(), { error: 'x' })),
    GV.cardModel(agOnly(agWithWindows())),
    GV.cardModel(usage()),
  ];
  assert.ok(models[0].columns && !models[2].columns, 'columns and stacked layouts are both covered');
  for (const m of models) {
    const text = JSON.stringify(m);
    assert.doesNotMatch(text, /[Aa]ccount:|account":|accounts":|legend":|Top: Gemini models/);
    assert.doesNotMatch(text, /@(example|corp|gmail)/);
  }
});

test('cardModel: Both, columns: the half of an unknown pool is empty and prints a dash', () => {
  const GV = loadModule();
  const leg = agLeg();
  leg.other = { session: null, weekly: wnd(5, IN(4 * DAY), 'weekly') };
  leg.models = Object.assign(leg.models, { session: wnd(40, IN(HOUR), '5-hour'), weekly: null });
  const [ag] = GV.cardModel(both(leg)).columns;
  const [s, w] = ag.rows;
  assert.equal(s.text, '40% · –');
  assert.deepEqual(half(s, 1), { pool: 'other', percent: null, window: null, slot: 'monthly', dim: true, hot: false });
  assert.match(s.title, /\nClaude and GPT models: no figure$/);
  assert.equal(w.text, '– · 5%');
  assert.deepEqual([half(w, 0).percent, half(w, 0).window, half(w, 0).hot], [null, null, false]);
  assert.equal(w.title, 'Gemini models: no figure\nClaude and GPT models 5% used, resets in 4d 0h');
});

test('cardModel: Both, columns: a row whose pools are both unknown is left out', () => {
  const GV = loadModule();
  const leg = agLeg();
  leg.models = Object.assign(leg.models, { weekly: null });
  leg.other = { session: wnd(10, null, '5-hour'), weekly: null };
  const m = GV.cardModel(both(leg));
  assert.deepEqual(m.columns[0].rows.map((r) => r.key), ['session']);
  // The app column keeps both of its rows: the two columns are independent.
  assert.deepEqual(m.columns[1].rows.map((r) => r.key), ['session', 'weekly']);
  // The app without a weekly window: one row on the right.
  assert.deepEqual(GV.cardModel(both(agLeg(), null, { weekly: null })).columns[1].rows.map((r) => r.key), ['session']);
});

test('cardModel: Both, columns: 80% and more is hot, judged on the printed figure, in either half', () => {
  const GV = loadModule();
  const leg = agLeg();
  leg.models = Object.assign(leg.models, { session: wnd(85, IN(HOUR), '5-hour'), weekly: wnd(79.4, IN(DAY), 'weekly') });
  leg.other = { session: wnd(79.6, IN(HOUR), '5-hour'), weekly: wnd(100, IN(DAY), 'weekly') };
  const u = both(leg);
  u.session = wnd(80, IN(HOUR), '5-hour');
  u.weekly = wnd(79, IN(DAY), 'weekly');
  const m = GV.cardModel(u);
  const [s, w] = m.columns[0].rows;
  assert.deepEqual(s.halves.map((h) => h.hot), [true, true], '79.6 prints as 80%');
  assert.equal(s.text, '85% · 80%');
  assert.deepEqual(w.halves.map((h) => h.hot), [false, true], '79.4 prints as 79%');
  assert.deepEqual(m.columns[1].rows.map((r) => r.hot), [true, false]);
  // The raw figure stays for the bar's width.
  assert.equal(w.halves[0].percent, 79.4);
});

test('cardModel: Both, columns: a window with no reset time has no countdown in its title', () => {
  const GV = loadModule();
  const leg = agLeg();
  leg.models = Object.assign(leg.models, { session: wnd(40, null, '5-hour') });
  leg.other = { session: wnd(10, 'soon', '5-hour'), weekly: wnd(5, IN(4 * DAY), 'weekly') };
  const u = both(leg);
  u.session = wnd(12, null, '5-hour');
  const m = GV.cardModel(u);
  assert.equal(m.columns[0].rows[0].title, 'Gemini models 40% used\nClaude and GPT models 10% used');
  assert.equal(m.columns[1].rows[0].title, '5-hour 12% used');
});

test('cardModel: Both without numbers on a leg keeps round 2\'s model, with no columns entry', () => {
  const GV = loadModule();
  const gone = [
    ['Antigravity signed out', both(agNone('signed_out'))],
    ['Antigravity answered with no pool', both(agLeg({
      models: { session: null, weekly: null, history: [], sessionWindow: null, weeklyHistory: [], weeklyWindow: null },
      other: { session: null, weekly: null },
    }))],
    ['app failing', both(agLeg(), { ok: false, error: 'HTTP 500' })],
    ['app signed out', both(agLeg(), { ok: false, signedOut: true })],
    ['app without limits', both(agLeg(), { ok: true, noLimits: true })],
    ['app still reading', both(agLeg(), { ok: false, pending: true })],
  ];
  for (const [name, u] of gone) {
    const m = GV.cardModel(u);
    assert.ok(!('columns' in m), name);
    assert.ok(m.sections.length >= 2, `${name}: the round 2 sections`);
  }
  // The full-width note of a leg without numbers keeps its place.
  const m = GV.cardModel(both(agNone('signed_out')));
  assert.equal(m.sections.flatMap((s) => s.notes).some((n) => /nobody is signed in/.test(n.text)), true);
});

test('cardModel: one source selected never has columns, whatever the legs hold', () => {
  const GV = loadModule();
  assert.ok(!('columns' in GV.cardModel(usage())));
  assert.ok(!('columns' in GV.cardModel(usage({ source: 'app' }))));
  assert.ok(!('columns' in GV.cardModel(agOnly())));
  assert.ok(!('columns' in GV.cardModel(null)));
  // A reading that is Antigravity's with app fields left over is still one source.
  assert.ok(!('columns' in GV.cardModel(agOnly(agLeg(), usage()))));
  // And round 2's sections of the one-source cards are untouched.
  assert.deepEqual(GV.cardModel(agOnly()).sections.map((s) => s.key), ['antigravity-models', 'antigravity-other']);
});

test('cardModel: Both, columns: a held leg dims its column and names the time; the app\'s own stale note stays below', () => {
  const GV = loadModule();
  const u = both(agHeld());
  u.stale = true;
  u.app.stale = true;
  const m = GV.cardModel(u, NOW);
  assert.equal(m.columns.length, 2, 'kept numbers still draw');
  assert.equal(m.columns[0].heading, 'Antigravity \u00b7 as of 09:05');
  assert.equal(m.columns[0].dim, true);
  assert.equal(m.columns[0].title, `${NOT_RUNNING} Showing the reading from 09:05.`);
  assert.equal(m.columns[1].heading, 'Gemini app');
  assert.equal(m.columns[1].dim, undefined);
  assert.deepEqual(m.sections.flatMap((s) => s.notes).map((n) => n.kind), ['stale'], 'only the app\'s note');
  // A live leg has the plain heading and no dim.
  const live = GV.cardModel(both(), NOW).columns[0];
  assert.deepEqual([live.heading, live.dim, live.title], ['Antigravity', undefined, undefined]);
});

test('cardModel: Both, columns: a window that has reset is shown as 0 % with no countdown', () => {
  const GV = loadModule();
  const reset = Object.assign(wnd(0, null, '5-hour'), { reset: true });
  const leg = agHeld({ models: Object.assign({}, agLeg().models, { session: reset }) });
  const row = GV.cardModel(both(leg), NOW).columns[0].rows[0];
  assert.equal(row.halves[0].percent, 0);
  assert.equal(row.title.split('\n')[0], 'Gemini models 0% used (the window has reset)');
  assert.equal(row.halves[0].hot, false);
});

test('buildUsageChart: Both with a quiet Antigravity leg is the app\'s own chart, ungrouped; a held leg keeps its lines', () => {
  const { GV, calls } = loadStubChart();
  const now = Date.now();
  const sessionWindow = { start: now - HOUR, end: now + HOUR };
  GV.buildUsageChart(both(agNone('not_installed'), null, { sessionWindow }));
  assert.deepEqual(Object.keys(calls[0].opts).sort(), ['session', 'weekly']);
  assert.ok(!JSON.stringify(calls[0].opts).includes('Antigravity'));
  // Held: Antigravity's lines are still passed, grouped as for a live leg.
  const heldLeg = agHeld({ models: agWithWindows(now).models });
  GV.buildUsageChart(both(heldLeg, null, { sessionWindow }));
  const o = calls[1].opts;
  assert.deepEqual([o.monthly, o.completions, o.monthlyGroup], [true, true, 'Antigravity']);
});

test('buildUsageChart: Both passes the group names and short labels; one source passes none', () => {
  const { GV, calls } = loadStubChart();
  const now = Date.now();
  // Only Antigravity has windows: its group stays, the Gemini slots are not enabled.
  GV.buildUsageChart(both(agWithWindows(now), { ok: false, error: 'HTTP 500' }));
  const o = calls[0].opts;
  assert.deepEqual([o.session, o.weekly, o.monthly, o.completions], [false, false, true, true]);
  assert.deepEqual([o.monthlyLabel, o.monthlyGroup, o.completionsLabel, o.completionsGroup],
    ['5-hour', 'Antigravity', 'Weekly', 'Antigravity']);
  // Antigravity alone and the app alone keep round 2's and round 1's calls, with no group at all.
  GV.buildUsageChart(agOnly(agWithWindows(now)));
  GV.buildUsageChart(usage({ sessionWindow: { start: now - HOUR, end: now + HOUR } }));
  for (const c of calls.slice(1)) {
    assert.ok(!Object.keys(c.opts).some((k) => /Group$/.test(k)), JSON.stringify(c.opts));
  }
});

test('cardModel: a column heading from another day drops "as of" to stay on one line; the tooltip keeps the sentence', () => {
  const GV = loadModule();
  const old = new Date(2026, 11, 14, 23, 31).getTime();
  const m = GV.cardModel(both(agHeld({ asOf: old })), NOW);
  assert.equal(m.columns[0].heading, 'Antigravity · 14 Dec 23:31');
  assert.match(m.columns[0].title, /Showing the reading from 14 Dec 23:31\.$/);
  // Today's reading keeps the words.
  assert.equal(GV.cardModel(both(agHeld()), NOW).columns[0].heading, 'Antigravity · as of 09:05');
});
