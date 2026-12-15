// Unit tests for extension-gecko/vendor/anthropic-view.js (jsdom, no Firefox).
// Run: node --test tests/js/anthropic-view.test.mjs   (or: npm run test:js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/anthropic-view.js'), 'utf8');
const CHART_SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/usage-chart.js'), 'utf8');

// Freeze the clock: the module reads the ambient `Date`, so overriding the global
// makes its internal `new Date()` / `Date.now()` deterministic.
function withFakeNow(iso, fn) {
  const RealDate = Date;
  const fixed = new RealDate(iso).getTime();
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
    static now() { return fixed; }
  }
  globalThis.Date = FakeDate;
  try { return fn(); } finally { globalThis.Date = RealDate; }
}

function loadModule() {
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = dom.window;
  g.globalThis = g;
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', CHART_SRC)(g, g.document, g);
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', SRC)(g, g.document, g);
  return g.AnthropicView;
}

test('peakInfo: mid-peak weekday is inPeak at 50%', () => {
  const AU = loadModule();
  const p = AU.peakInfo(new Date('2026-07-02T15:00:00Z'), 0); // Thu 15:00 UTC
  assert.equal(p.inPeak, true);
  assert.equal(p.visible, true);
  assert.ok(Math.abs(p.frac - 0.5) < 1e-9);
});

test('peakInfo: off-peak hidden with lead 0, shown with a big lead', () => {
  const AU = loadModule();
  const at = new Date('2026-07-02T19:00:00Z');
  assert.equal(AU.peakInfo(at, 0).visible, false);
  assert.equal(AU.peakInfo(at, 20 * 60).visible, true);
  assert.equal(AU.peakInfo(at, 0).inPeak, false);
});

test('peakInfo: lead window just before peak is visible but not inPeak', () => {
  const AU = loadModule();
  const p = AU.peakInfo(new Date('2026-07-02T11:30:00Z'), 60);
  assert.equal(p.inPeak, false);
  assert.equal(p.visible, true);
});

test('peakInfo: weekend skips to Monday for the next peak', () => {
  const AU = loadModule();
  const p = AU.peakInfo(new Date('2026-07-04T15:00:00Z'), 0); // Saturday
  assert.equal(p.inPeak, false);
  assert.equal(p.start.getUTCDay(), 1); // Monday
});

test('buildUsageBars: usage bar + peak bar during peak; null when no data', () => {
  const AU = loadModule();
  const usage = { session: { percent: 47, resetsAt: '2026-07-02T15:50:00Z' }, weekly: { percent: 10 } };
  withFakeNow('2026-07-02T15:00:00Z', () => {
    const el = AU.buildUsageBars(usage, { showWeekly: false, peakLeadMinutes: 0 });
    assert.ok(el);
    assert.equal(el.children.length, 2);   // usage + peak
  });
  withFakeNow('2026-07-02T19:00:00Z', () => {
    const el = AU.buildUsageBars(usage, { showWeekly: false, peakLeadMinutes: 0 });
    assert.equal(el.children.length, 1);   // usage only
    // no usage data AND off-peak -> nothing to render at all
    assert.equal(AU.buildUsageBars(null, { peakLeadMinutes: 0 }), null);
    assert.equal(AU.buildUsageBars({}, { peakLeadMinutes: 0 }), null);
  });
});

test('buildUsageBars: PEAK renders without usage data (signed-out profile)', () => {
  // Peak hours are pure local-clock math — a profile that cannot fetch usage
  // (not signed in to claude.ai) must still get the PEAK indicator (issue 5).
  const AU = loadModule();
  withFakeNow('2026-07-02T15:00:00Z', () => {
    for (const usage of [null, {}, { ok: false, error: 'HTTP 403' }]) {
      const el = AU.buildUsageBars(usage, { peakLeadMinutes: 0 });
      assert.ok(el, `expected a peak-only bar for ${JSON.stringify(usage)}`);
      assert.equal(el.children.length, 1);           // just the peak bar
      assert.match(el.children[0].title, /^PEAK /);  // it IS the peak bar
    }
  });
});

test('buildUsageBars: showWeekly splits the bar into two fills', () => {
  const AU = loadModule();
  const el = AU.buildUsageBars({ session: { percent: 47 }, weekly: { percent: 10 } }, { showWeekly: true, peakLeadMinutes: 0 });
  const bar = el.children[0];
  assert.equal(bar.children.length, 3);    // top + bottom + divider
  assert.match(bar.title, /Session 47%/);
  assert.match(bar.title, /Weekly 10%/);
});

test('usageSummaryText mirrors the bar as text', () => {
  const AU = loadModule();
  const usage = { session: { percent: 47, resetsAt: '2030-01-01T00:00:00Z' }, weekly: { percent: 10 } };
  const s = AU.usageSummaryText(usage, { showWeekly: true, peakLeadMinutes: 0 });
  assert.match(s, /^session 47%/);
  assert.match(s, /weekly 10%/);
});

test('usageSummaryText: a signed-in account without limits says so', () => {
  const AU = loadModule();
  withFakeNow('2026-07-02T19:00:00Z', () => {  // off-peak
    assert.equal(AU.usageSummaryText({ ok: true, session: null, weekly: null, noLimits: true }, { peakLeadMinutes: 0 }),
      'no plan limits (this claude.ai account reports none)');
    assert.equal(AU.usageSummaryText({ ok: true, session: null, weekly: null, noLimits: true, plan: 'free' }, { peakLeadMinutes: 0 }),
      'free plan (no usage limits)');
  });
});

test('usageSummaryText: a stale no-limits reading names no account', () => {
  const AU = loadModule();
  withFakeNow('2026-07-02T19:00:00Z', () => {
    assert.equal(AU.usageSummaryText({ ok: true, noLimits: true, plan: 'free', stale: true }, { peakLeadMinutes: 0 }), '');
  });
});

test('noLimitsText: Free with an email, Free without, and not Free', () => {
  const AU = loadModule();
  const TAIL = " Claude Code's usage appears only when this browser is signed in to claude.ai with the account Claude Code uses. "
    + "Sign in with that account (claude.ai's account switcher, or sign out and in), then Re-check.";
  const free = AU.noLimitsText({ plan: 'free', accountEmail: 'me@example.org' });
  assert.deepEqual(free, {
    pill: 'free', marker: 'free', summary: 'free plan (no usage limits)',
    note: 'Account me@example.org reports a Free plan, which has no usage limits.' + TAIL,
    optionsTitle: 'Signed in to claude.ai as me@example.org (Free plan).',
  });
  const anon = AU.noLimitsText({ plan: 'free' });
  assert.equal(anon.note, "This browser's claude.ai account reports a Free plan, which has no usage limits." + TAIL);
  assert.equal(anon.optionsTitle, 'Signed in to claude.ai with a Free account.');
  const other = AU.noLimitsText({ accountEmail: 'me@example.org' });
  assert.deepEqual(other, {
    pill: 'no plan limits', marker: 'no plan', summary: 'no plan limits (this claude.ai account reports none)',
    note: 'Account me@example.org reports no usage limits.' + TAIL,
    optionsTitle: 'Signed in to claude.ai, but this account has no usage limits.',
  });
});

test('usageSummaryText: "usage n/a" on a failed fetch; PEAK survives without data', () => {
  const AU = loadModule();
  withFakeNow('2026-07-02T15:00:00Z', () => {  // Thu, mid-peak
    // fetch failed (e.g. signed out) -> the copy text says so, marker first
    const s = AU.usageSummaryText({ ok: false, error: 'HTTP 403' }, { peakLeadMinutes: 0 });
    assert.match(s, /^usage n\/a \(HTTP 403\) · PEAK /);
    // no usage object at all -> peak-only text
    assert.match(AU.usageSummaryText(null, { peakLeadMinutes: 0 }), /^PEAK /);
  });
  withFakeNow('2026-07-02T19:00:00Z', () => {  // off-peak, lead 0
    assert.equal(AU.usageSummaryText(null, { peakLeadMinutes: 0 }), '');
    assert.equal(AU.usageSummaryText({ ok: false, error: 'x' }, { peakLeadMinutes: 0 }), 'usage n/a (x)');
  });
});

test('buildUsageChart renders an svg with a window; placeholder without one', () => {
  const AU = loadModule();
  const end = Date.parse('2026-07-02T15:50:00Z');
  const usage = {
    session: { percent: 47 },
    sessionWindow: { start: end - 5 * 3600e3, end },
    history: [
      { t: end - 5 * 3600e3 + 1000, session: 5 },
      { t: end - 60e3, session: 47 },
    ],
  };
  const el = AU.buildUsageChart(usage, { showWeekly: true });
  assert.equal(el.querySelectorAll('svg').length, 1, 'no weekly data: only the session chart');
  assert.ok(el.querySelectorAll('polyline').length >= 1);
  const empty = AU.buildUsageChart({ session: { percent: 1 }, history: [] }, {});
  assert.equal(empty.querySelectorAll('svg').length, 0);
});

test('buildUsageChart: session and weekly share one plot, each line on its own time axis', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const AU = loadModule();
  const end = Date.parse('2026-07-02T15:50:00Z');
  const weekEnd = Date.parse('2026-07-06T09:00:00Z');
  const usage = {
    session: { percent: 47 },
    weekly: { percent: 10 },
    sessionWindow: { start: end - 5 * 3600e3, end },
    history: [{ t: end - 60e3, session: 47 }],
    weeklyWindow: { start: weekEnd - 7 * 24 * 3600e3, end: weekEnd },
    weeklyHistory: [{ t: end - 3600e3, weekly: 9 }, { t: end - 60e3, weekly: 10 }],
  };
  const el = AU.buildUsageChart(usage, { showWeekly: true });
  assert.equal(el.querySelectorAll('svg').length, 1, 'one plot');
  const lines = [...el.querySelectorAll('polyline')];
  assert.equal(lines.length, 2);
  const blue = lines.find(l => l.getAttribute('stroke').includes('accent'));
  const green = lines.find(l => l.getAttribute('stroke') === '#43a047');
  assert.ok(blue && green, 'session in blue, week in the logo green');
  const weekly = green.getAttribute('points').split(' ');
  // 1 h apart on a 7-day axis is ~0.6% of the width; on the 5-hour axis it would be 20%.
  const dx = Number(weekly[1].split(',')[0]) - Number(weekly[0].split(',')[0]);
  assert.ok(dx > 0 && dx < 3, `weekly samples spread over the 7-day axis, dx=${dx}`);
  const axes = [...el.querySelectorAll('.usage-axis')];
  assert.equal(axes.length, 2, 'one axis row per line');
  assert.match(axes[0].firstChild.textContent, /^\d{1,2}:\d{2}/, 'session labels read HH:MM');
  assert.match(axes[1].firstChild.textContent, /^\w{3} \d{1,2}:\d{2}/, 'week labels read Day HH:MM');
  assert.equal(AU.buildUsageChart(usage, { showWeekly: false }).querySelectorAll('polyline').length, 1);
}));

test('buildUsageChart: axes print "-" and drop the now marker while now is outside the window', () => {
  const end = Date.parse('2026-07-02T15:50:00Z');
  const weekEnd = Date.parse('2026-07-06T09:00:00Z');
  const usage = {
    session: { percent: 0 },
    weekly: { percent: 10 },
    sessionWindow: { start: end - 5 * 3600e3, end },
    history: [{ t: end - 60e3, session: 47 }],
    weeklyWindow: { start: weekEnd - 7 * 24 * 3600e3, end: weekEnd },
    weeklyHistory: [{ t: end - 3600e3, weekly: 9 }],
  };
  // Session ended 8 h ago and no new one started; the week is still running.
  withFakeNow('2026-07-02T23:50:00Z', () => {
    const AU = loadModule();
    const el = AU.buildUsageChart(usage, { showWeekly: true });
    const axes = [...el.querySelectorAll('.usage-axis')];
    assert.equal(axes.length, 2);
    assert.equal(axes[0].firstChild.textContent, '-');
    assert.equal(axes[0].lastChild.textContent, '-');
    assert.match(axes[1].firstChild.textContent, /^\w{3} \d{1,2}:\d{2}/, 'the running week keeps its labels');
    assert.equal(el.querySelectorAll('svg line[stroke-dasharray="2 2"]').length, 1, 'only the week has a now marker');
  });
  // Before the window starts counts as outside too.
  withFakeNow('2026-07-02T09:00:00Z', () => {
    const AU = loadModule();
    const el = AU.buildUsageChart(usage, { showWeekly: false });
    const ax = el.querySelector('.usage-axis');
    assert.equal(ax.firstChild.textContent, '-');
    assert.equal(ax.lastChild.textContent, '-');
  });
});

// Exact peak-window boundaries. The window is weekdays 12:00–18:00 UTC and
// half-open [start, end): inPeak === (now >= start && now < end), with
// frac === (now - start) / (end - start). 2026-07-02 is a Thursday (weekday).
test('peakInfo: start boundary is inPeak (frac 0); one second before end still inPeak (frac ~1)', () => {
  const AU = loadModule();
  const start = new Date('2026-07-02T12:00:00Z'); // Thu, exact peak start
  assert.equal(start.getUTCDay(), 4);             // sanity: Thursday is a weekday
  const ps = AU.peakInfo(start, 0);
  assert.equal(ps.inPeak, true);
  assert.equal(ps.visible, true);
  assert.ok(Math.abs(ps.frac - 0) < 1e-9);

  const nearEnd = AU.peakInfo(new Date('2026-07-02T17:59:59Z'), 0);
  assert.equal(nearEnd.inPeak, true);
  assert.ok(nearEnd.frac > 0.999 && nearEnd.frac < 1);
});

test('peakInfo: end boundary is off-peak (half-open); one second before start not yet inPeak', () => {
  const AU = loadModule();
  const end = new Date('2026-07-02T18:00:00Z');   // Thu, exact peak end
  assert.equal(end.getUTCDay(), 4);
  const pe = AU.peakInfo(end, 0);
  assert.equal(pe.inPeak, false);   // end is excluded from [start, end)
  assert.equal(pe.visible, false);  // next peak ~18h away, lead 0 → hidden

  const beforeStart = AU.peakInfo(new Date('2026-07-02T11:59:59Z'), 0);
  assert.equal(beforeStart.inPeak, false);
});

// usage-chart.js options (no dedicated chart test file exists; this file already loads the chart).
function loadChart() {
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = dom.window;
  g.globalThis = g;
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', CHART_SRC)(g, g.document, g);
  return g.UsageChart;
}

const H = 3600e3;
function fourWindows(now) {
  return {
    sessionWindow: { start: now - H, end: now + 4 * H },
    history: [{ t: now - 60e3, session: 5 }],
    weekly: { percent: 1 },
    weeklyWindow: { start: now - 24 * H, end: now + 144 * H },
    weeklyHistory: [{ t: now - 60e3, weekly: 2 }],
    monthlyWindow: { start: now - 2 * H, end: now + 3 * H },
    monthlyHistory: [{ t: now - 60e3, monthly: 3 }],
    completionsWindow: { start: now - 48 * H, end: now + 120 * H },
    completionsHistory: [{ t: now - 60e3, completions: 4 }],
  };
}
const legendOf = (el) => [...el.firstChild.children].slice(1).map(s => s.textContent);
// Labels follow the viewer's locale ("14:00" or "2:00 PM"), so the patterns pin only the
// shape: a time starts with digits, a day with a weekday. Never assert on AM/PM letters.
const TIME = /^\d{1,2}:\d{2}/;
const DAY = /^\w{3} \d{1,2}:\d{2}/;

test('usage-chart: defaults keep the legend names and axis formats of every existing call shape', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const u = fourWindows(Date.now());
  const el = UC.build(u, { session: true, weekly: true, monthly: true, completions: true });
  assert.deepEqual(legendOf(el), ['● Session', '● Weekly', '● Monthly', '● Code completions']);
  const axes = [...el.querySelectorAll('.usage-axis')];
  assert.equal(axes.length, 4);
  // The monthly and completions slots keep "D Mon HH:MM" (what dayMonthHhmm printed before the options).
  const dm = (t) => `${new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })} ${new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  assert.equal(axes[2].firstChild.textContent, dm(u.monthlyWindow.start));
  assert.equal(axes[3].lastChild.textContent, dm(u.completionsWindow.end));
  // An unknown axis name falls back to the same default.
  const odd = UC.build(u, { monthly: true, monthlyAxis: 'nope' });
  assert.equal(odd.querySelector('.usage-axis').firstChild.textContent, dm(u.monthlyWindow.start));
}));

test('usage-chart: sessionLabel and weeklyLabel rename the legend entries only', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const el = UC.build(fourWindows(Date.now()), { session: true, weekly: true, sessionLabel: 'Gemini app 5-hour', weeklyLabel: 'Gemini app weekly' });
  assert.deepEqual(legendOf(el), ['● Gemini app 5-hour', '● Gemini app weekly']);
  const axes = [...el.querySelectorAll('.usage-axis')];
  assert.match(axes[0].firstChild.textContent, TIME);
  assert.match(axes[1].firstChild.textContent, DAY);
}));

test('usage-chart: monthlyAxis and completionsAxis pick the axis row format', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const u = fourWindows(Date.now());
  const t = UC.build(u, { monthly: true, completions: true, monthlyAxis: 'time', completionsAxis: 'day' });
  const axes = [...t.querySelectorAll('.usage-axis')];
  assert.match(axes[0].firstChild.textContent, TIME);
  assert.doesNotMatch(axes[0].firstChild.textContent, DAY, 'time: no weekday in front');
  assert.match(axes[1].firstChild.textContent, DAY);
  const d = UC.build(u, { monthly: true, monthlyAxis: 'day' });
  assert.match(d.querySelector('.usage-axis').lastChild.textContent, DAY);
}));

test('usage-chart: four series with four windows give four axis rows, four legend entries, time for 5-hour and day for weekly', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const el = UC.build(fourWindows(Date.now()), {
    session: true, weekly: true, monthly: true, completions: true,
    sessionLabel: 'Gemini app 5-hour', weeklyLabel: 'Gemini app weekly',
    monthlyLabel: 'Antigravity 5-hour', monthlyAxis: 'time',
    completionsLabel: 'Antigravity weekly', completionsAxis: 'day',
  });
  assert.deepEqual(legendOf(el), ['● Gemini app 5-hour', '● Gemini app weekly', '● Antigravity 5-hour', '● Antigravity weekly']);
  assert.equal(el.querySelectorAll('polyline').length, 4);
  const axes = [...el.querySelectorAll('.usage-axis')];
  assert.equal(axes.length, 4, 'one axis row per distinct window');
  assert.match(axes[2].firstChild.textContent, TIME, 'the Antigravity 5-hour row reads as a time');
  assert.doesNotMatch(axes[2].firstChild.textContent, DAY, 'the time row carries no weekday');
  assert.match(axes[3].firstChild.textContent, DAY, 'the Antigravity weekly row reads as a day');
  assert.equal(el.querySelectorAll('svg line[stroke-dasharray="2 2"]').length, 4, 'a now marker per running window');
}));

// ---- usage-chart.js legend groups (SPEC-3 section 3) ----------------------------------------

test('usage-chart groups: a name prints once before the first entry of its run, plain text, no dot', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const el = UC.build(fourWindows(Date.now()), {
    session: true, weekly: true, monthly: true, completions: true,
    sessionLabel: '5-hour', sessionGroup: 'Gemini', weeklyLabel: 'Weekly', weeklyGroup: 'Gemini',
    monthlyLabel: '5-hour', monthlyAxis: 'time', monthlyGroup: 'Antigravity',
    completionsLabel: 'Weekly', completionsAxis: 'day', completionsGroup: 'Antigravity',
  });
  const head = el.firstChild;
  assert.equal(head.textContent, 'Usage since reset' + 'Gemini● 5-hour● Weekly' + 'Antigravity● 5-hour● Weekly');
  const boxes = [...head.querySelectorAll('.usage-legend-group')];
  assert.equal(boxes.length, 2);
  assert.deepEqual(boxes.map(b => b.children.length), [3, 3], 'the name and ALL its entries share one box, so a break falls only between groups');
  assert.match(boxes[0].style.cssText, /nowrap/);
  assert.equal(boxes[0].firstChild.textContent, 'Gemini');
  assert.doesNotMatch(boxes[0].firstChild.textContent, /●/);
  assert.doesNotMatch(boxes[0].firstChild.style.color, /^#/, 'the name is not a line colour');
  assert.equal(head.children.length, 1 + 2, 'title and two group boxes, no loose entries');
  assert.deepEqual([...boxes[1].children].map(c => c.textContent), ['Antigravity', '\u25cf 5-hour', '\u25cf Weekly']);
  assert.match(head.style.cssText, /gap:\s*2px 8px/, 'wrapped rows of a grouped legend sit close');
  assert.equal(head.querySelectorAll('polyline').length, 0);
}));

test('usage-chart groups: a group with no entries prints nothing; a lone group still prints its name', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const el = UC.build(fourWindows(Date.now()), {
    session: true, weekly: false, sessionLabel: '5-hour', sessionGroup: 'Gemini', weeklyGroup: 'Gemini',
    monthlyGroup: 'Antigravity',
  });
  assert.equal(el.firstChild.textContent, 'Usage since reset' + 'Gemini● 5-hour');
}));

test('usage-chart groups: no group option leaves the legend markup byte for byte as before', () => withFakeNow('2026-07-02T14:00:00Z', () => {
  const UC = loadChart();
  const u = fourWindows(Date.now());
  const shapes = [
    { session: true, weekly: true },                                               // Anthropic, OpenAI
    { session: true, weekly: true, monthly: true, completions: true },             // Copilot
    { monthly: true, monthlyLabel: 'Budget', completions: true, completionsLabel: 'API' },  // Mistral
    { session: true, weekly: true, monthly: true, completions: true, sessionLabel: 'A', weeklyLabel: 'B' },
  ];
  for (const o of shapes) {
    const plain = UC.build(u, o).firstChild.outerHTML;
    const withEmpty = UC.build(u, { ...o, sessionGroup: '', weeklyGroup: undefined, monthlyGroup: null, completionsGroup: '' }).firstChild.outerHTML;
    assert.equal(withEmpty, plain);
    assert.doesNotMatch(plain, /usage-legend-group/);
    const spans = [...UC.build(u, o).firstChild.children];
    assert.ok(spans.every(c => c.children.length === 0), 'every legend child is a flat span');
  }
}));
