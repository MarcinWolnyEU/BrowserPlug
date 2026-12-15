// Unit tests for extension-gecko/vendor/gemini-data.js (no DOM, no browser).
// Run: node --test tests/js/gemini-data.test.mjs   (or: npm run test:js)
//
// What matters most here:
//   * the page is the only source: one GET per read, the numbers sit in `data-bg3-relay-preload`
//     scripts whose chunks split one JSON array, and `WIZ_global_data` says whose page it is.
//     The fixtures below are built in that shape, with the chunk boundaries inside the JSON.
//   * "signed out" is a 200 with an empty id, a Workspace account is a 200 without usage, and
//     an index that does not exist silently answers as account 0. None of them is an HTTP error.
//   * the account is FOUND: a hint costs one request, a moved hint walks /u/0, /u/1, ... and the
//     best tier wins; the walk has to survive an expired slot in the middle and stop at the wrap.
//   * a timeout is a stall, never a sign-out (a cut-off body must not wipe the cached numbers).
//   * privacy: the e-mail and the page's XSRF value reach neither storage.local nor an error text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/gemini-data.js'), 'utf8');
const PERIOD_SRC = readFileSync(path.join(__dirname, '../../extension-gecko/vendor/period-history.js'), 'utf8');

// The data layer needs no DOM: a bare globalThis plus whatever fetch the case wants.
function loadModule(fetchImpl) {
  const g = {};
  g.globalThis = g;
  const fetch = fetchImpl || (() => { throw new Error('fetch not expected in this test'); });
  // eslint-disable-next-line no-new-func
  new Function('globalThis', PERIOD_SRC)(g);
  // eslint-disable-next-line no-new-func
  new Function('globalThis', 'fetch', SRC)(g, fetch);
  return g.GeminiData;
}

const EMAIL = 'user@example.org';
const OTHER_EMAIL = 'other@example.org';
const XSRF = 'x7-fixture-xsrf';
const ID_A = '100000000000000000001';
const ID_B = '100000000000000000002';
const ID_C = '100000000000000000003';

const FIVE_RESET = '2026-12-15T01:16:06.442858Z';
const WEEK_RESET = '2026-12-21T20:16:06.442860Z';

// The live pool shape. Order is deliberately not the page's: GXU_WEEKLY, the daily cap, then
// GXU_FIVE_HOURLY, which is one of the orders seen.
const pools = (five = 12, week = 3, fiveReset = FIVE_RESET, weekReset = WEEK_RESET) => [
  { poolType: 'GXU_WEEKLY', percentageUsed: week, remainingCredits: '48384', gxu: { windowRefreshesAt: weekReset } },
  { poolType: 'BOUNDED_CAP_DAILY', percentageUsed: 0.0, remainingCredits: '20', gxu: null },
  { poolType: 'GXU_FIVE_HOURLY', percentageUsed: five, remainingCredits: '2400', gxu: { windowRefreshesAt: fiveReset } },
];

// A /u/N/usage page. `kind`: usage (default), workspace (identity, no getUsageInfo),
// nochunks (identity, no relay script at all), badchunks (relay chunks that do not join into
// JSON), signedOut (empty id, e-mail absent), nowiz (no WIZ_global_data), badwiz (not JSON).
function pageHtml(o = {}) {
  const {
    kind = 'usage', id = ID_A, email = EMAIL, index = 0, tier = 'TIER1', poolList = pools(),
    indexValue = String(index),
  } = o;
  const head = '<!doctype html><html><head><meta charset="utf-8"><title>Gemini</title></head><body>'
    + '<script nonce="n">window.other = {a: 1};</script>';
  const tail = '<div>content</div></body></html>';
  if (kind === 'nowiz') return head + '<script>var x = 1;</script>' + tail;
  if (kind === 'badwiz') return head + '<script>window.WIZ_global_data = {not json;</script>' + tail;
  const wiz = kind === 'signedOut'
    ? { SNlM0e: XSRF, S06Grb: '', QrtxK: '' }
    : { SNlM0e: XSRF, S06Grb: id, oPEP7c: email, QrtxK: indexValue, W3Yyqf: id, qDCSke: id };
  let html = head + `<script nonce="n">window.WIZ_global_data = ${JSON.stringify(wiz)};</script>`;
  if (kind === 'nochunks' || kind === 'signedOut') return html + tail;

  const viewer = {
    status: {
      rejectionReason: null,
      featureGates: { canSeeUsageLimits: kind === 'usage' },
      accountAttributes: { isDasherAccount: kind === 'workspace' },
    },
    if_can_see_usage_limits: kind === 'usage'
      ? { rpcs: { getUsageInfo: { subscriptionTier: tier, pools: poolList, useOverageAiCredits: false, advancedSettings: null }, id: 'ViewerRpcs__viewer_rpcs_v1' } }
      : { rpcs: {} },
    if_can_see_g1_interventions: { note: 'upsell banners, ignore' },
  };
  let payload = JSON.stringify([{ data: { viewer }, path: [] }]);
  if (kind === 'badchunks') payload = payload.slice(0, -5);
  // The chunks cut the JSON mid-string and mid-number; the last one is the closing bracket.
  const cuts = [Math.floor(payload.length * 0.17), Math.floor(payload.length * 0.52), payload.length - 1];
  const pieces = [payload.slice(0, cuts[0]), payload.slice(cuts[0], cuts[1]), payload.slice(cuts[1], cuts[2]), payload.slice(cuts[2])];
  const script = (obj) => `<script type="application/json" data-bg3-relay-preload>${JSON.stringify(obj)}</script>`;
  html += script({ expected: [{ id: 'usage:0', querySignature: 'sig', variables: {} }] });
  html += script({ events: [{ id: 'usage:0', kind: 'chunk', chunk: pieces[0] }] });
  html += script({ events: [{ id: 'usage:0', kind: 'chunk', chunk: pieces[1] }, { id: 'usage:0', kind: 'chunk', chunk: pieces[2] }] });
  html += script({ events: [{ id: 'usage:0', kind: 'chunk', chunk: pieces[3] }, { id: 'usage:0', kind: 'complete' }] });
  return html + tail;
}

const replyText = (text, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300, status, text: () => Promise.resolve(text),
});

// A fetch over a list of slots: slot n answers /u/n/usage. A slot is an html string, a
// {status} object, or an Error to reject with. A slot past the list answers as slot 0, the way
// Google wraps an index that does not exist. `log` collects what was asked.
function site(slots, log = []) {
  return (url, init) => {
    const m = /\/u\/(\d+)\/usage$/.exec(url);
    assert.ok(m, `unexpected url ${url}`);
    const n = Number(m[1]);
    log.push({ n, url, init });
    const slot = n < slots.length ? slots[n] : slots[0];
    if (slot instanceof Error) return Promise.reject(slot);
    if (slot && typeof slot === 'object') return replyText('', slot.status);
    return replyText(slot);
  };
}

const asked = (log) => log.map((l) => l.n);

// ---- parsePage ------------------------------------------------------------

test('parsePage: a usage page yields identity, tier and the raw pools', () => {
  const GD = loadModule();
  const p = GD.parsePage(pageHtml({ id: ID_B, index: 2, tier: 'TIER1' }));
  assert.equal(p.kind, 'usage');
  assert.equal(p.accountId, ID_B);
  assert.equal(p.email, EMAIL);
  assert.equal(p.index, 2, 'QrtxK arrives as a string and becomes the number');
  assert.equal(p.tier, 'TIER1');
  assert.equal(p.pools.length, 3);
  assert.deepEqual(p.pools.map((x) => x.poolType), ['GXU_WEEKLY', 'BOUNDED_CAP_DAILY', 'GXU_FIVE_HOURLY']);
});

test('parsePage: the chunks really are split across several scripts', () => {
  const html = pageHtml();
  const scripts = html.match(/data-bg3-relay-preload/g);
  assert.ok(scripts.length >= 4, 'the fixture is the multi-script shape');
  // No single script holds the whole JSON array.
  const m = [...html.matchAll(/data-bg3-relay-preload>([\s\S]*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
  const chunks = m.flatMap((j) => (j.events || []).filter((e) => e.kind === 'chunk').map((e) => e.chunk));
  assert.ok(chunks.length >= 3);
  assert.throws(() => JSON.parse(chunks[0]), 'a lone chunk is not JSON');
  assert.equal(loadModule().parsePage(html).kind, 'usage');
});

test('parsePage: a numeric QrtxK is read, a missing or non-numeric one is null', () => {
  const GD = loadModule();
  assert.equal(GD.parsePage(pageHtml({ indexValue: 4 })).index, 4);
  assert.equal(GD.parsePage(pageHtml({ indexValue: 'abc' })).index, null);
  assert.equal(GD.parsePage(pageHtml({ indexValue: '' })).index, null);
  assert.equal(GD.parsePage(pageHtml({ indexValue: '1.5' })).index, null);
});

test('parsePage: a Workspace account has an identity and no usage', () => {
  const GD = loadModule();
  const p = GD.parsePage(pageHtml({ kind: 'workspace', id: ID_C, index: 5 }));
  assert.equal(p.kind, 'noUsage');
  assert.equal(p.accountId, ID_C);
  assert.equal(p.email, EMAIL);
  assert.equal(p.index, 5);
});

test('parsePage: missing or unreadable relay chunks are noUsage, not an error', () => {
  const GD = loadModule();
  assert.equal(GD.parsePage(pageHtml({ kind: 'nochunks' })).kind, 'noUsage');
  assert.equal(GD.parsePage(pageHtml({ kind: 'badchunks' })).kind, 'noUsage');
});

test('parsePage: an empty id or a missing e-mail is signed out', () => {
  const GD = loadModule();
  assert.deepEqual(GD.parsePage(pageHtml({ kind: 'signedOut' })), { kind: 'signedOut' });
  const noEmail = pageHtml({ kind: 'nochunks' }).replace(`"oPEP7c":"${EMAIL}",`, '');
  assert.ok(!noEmail.includes('oPEP7c'));
  assert.equal(GD.parsePage(noEmail).kind, 'signedOut');
  const noId = pageHtml({ kind: 'nochunks' }).replace(`"S06Grb":"${ID_A}",`, '');
  assert.equal(GD.parsePage(noId).kind, 'signedOut');
});

test('parsePage: no WIZ_global_data, or one that does not parse, is unreadable (not signed out)', () => {
  const GD = loadModule();
  assert.deepEqual(GD.parsePage(pageHtml({ kind: 'nowiz' })), { kind: 'unreadable' });
  assert.deepEqual(GD.parsePage(pageHtml({ kind: 'badwiz' })), { kind: 'unreadable' });
  assert.deepEqual(GD.parsePage(''), { kind: 'unreadable' });
  assert.deepEqual(GD.parsePage(undefined), { kind: 'unreadable' });
  assert.deepEqual(GD.parsePage('<script>window.WIZ_global_data = 5;</script>'), { kind: 'unreadable' });
});

// ---- parseUsage -----------------------------------------------------------

test('parseUsage: pools are picked by poolType, in any order, and the daily cap is ignored', () => {
  const GD = loadModule();
  const forward = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools(12, 3) })), 111);
  const reversed = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools(12, 3).reverse() })), 111);
  assert.deepEqual(forward, reversed);
  assert.equal(forward.ok, true);
  assert.equal(forward.fetchedAt, 111);
  assert.equal(forward.session.percent, 12);
  assert.equal(forward.session.windowSeconds, 18000);
  assert.equal(forward.session.windowName, '5-hour');
  assert.equal(forward.weekly.percent, 3);
  assert.equal(forward.weekly.windowSeconds, 604800);
  assert.equal(forward.weekly.windowName, 'weekly');
  assert.equal(forward.accountId, ID_A);
  assert.equal(forward.accountEmail, EMAIL);
  assert.equal(forward.accountIndex, 0);
  assert.equal(forward.plan, 'Pro');
  assert.equal(forward.tier, 'TIER1');
  assert.equal(forward.noLimits, undefined);
});

test('parseUsage: windowRefreshesAt (microseconds) becomes a millisecond ISO string', () => {
  const GD = loadModule();
  const r = GD.parseUsage(GD.parsePage(pageHtml()), 1);
  assert.equal(r.session.resetsAt, '2026-12-15T01:16:06.442Z');
  assert.equal(r.weekly.resetsAt, '2026-12-21T20:16:06.442Z');
  assert.equal(new Date(r.session.resetsAt).getTime(), Date.parse(FIVE_RESET));
});

test('parseUsage: percentages are clamped to 0..100', () => {
  const GD = loadModule();
  const r = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools(250, -3) })), 1);
  assert.equal(r.session.percent, 100);
  assert.equal(r.weekly.percent, 0);
  const s = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools('12.5', 3) })), 1);
  assert.equal(s.session.percent, 12.5, 'a numeric string is a number');
});

test('parseUsage: a pool with a non-finite percentage is null, the other one still shows', () => {
  const GD = loadModule();
  for (const bad of [null, 'x', NaN, '', {}, []]) {
    const r = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools(bad, 7) })), 1);
    assert.equal(r.session, null, `percentageUsed ${JSON.stringify(bad)}`);
    assert.equal(r.weekly.percent, 7);
    assert.equal(r.noLimits, undefined);
  }
  const missing = pools(1, 7);
  delete missing[2].percentageUsed;
  assert.equal(GD.parseUsage(GD.parsePage(pageHtml({ poolList: missing })), 1).session, null);
  // JSON has no NaN: it arrives as null, which Number(null) = 0 would read as "0 % used".
  const nullPct = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools(null, null) })), 1);
  assert.equal(nullPct.noLimits, true);
});

test('parseUsage: a missing or unparseable reset time is null, the percentage stays', () => {
  const GD = loadModule();
  const list = [
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 5, gxu: null },
    { poolType: 'GXU_WEEKLY', percentageUsed: 6, gxu: { windowRefreshesAt: 'next tuesday' } },
  ];
  const r = GD.parseUsage(GD.parsePage(pageHtml({ poolList: list })), 1);
  assert.equal(r.session.resetsAt, null);
  assert.equal(r.session.percent, 5);
  assert.equal(r.weekly.resetsAt, null);
  assert.equal(r.weekly.percent, 6);
});

test('parseUsage: a weekly-only or five-hour-only plan keeps the other window null', () => {
  const GD = loadModule();
  const weeklyOnly = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools().filter((p) => p.poolType !== 'GXU_FIVE_HOURLY') })), 1);
  assert.equal(weeklyOnly.session, null);
  assert.equal(weeklyOnly.weekly.percent, 3);
  const sessionOnly = GD.parseUsage(GD.parsePage(pageHtml({ poolList: pools().filter((p) => p.poolType !== 'GXU_WEEKLY') })), 1);
  assert.equal(sessionOnly.weekly, null);
  assert.equal(sessionOnly.session.percent, 12);
});

test('parseUsage: getUsageInfo with neither window is noLimits', () => {
  const GD = loadModule();
  for (const poolList of [[], [{ poolType: 'BOUNDED_CAP_DAILY', percentageUsed: 4, gxu: null }]]) {
    const r = GD.parseUsage(GD.parsePage(pageHtml({ poolList })), 5);
    assert.equal(r.ok, true);
    assert.equal(r.noLimits, true);
    assert.equal(r.session, null);
    assert.equal(r.weekly, null);
  }
});

test('planName: TIER0 is Free, TIER1 is Pro, anything else is made readable and never guessed', () => {
  const GD = loadModule();
  assert.equal(GD.planName('TIER0'), 'Free');
  assert.equal(GD.planName('TIER1'), 'Pro');
  assert.equal(GD.planName('TIER2'), 'Tier 2', 'no "Ultra": the name is unconfirmed');
  assert.equal(GD.planName('TIER12'), 'Tier 12');
  assert.equal(GD.planName('TIER_NEON'), 'Tier neon');
  assert.equal(GD.planName('SOME_PLAN'), 'Some plan');
  assert.equal(GD.planName(''), null);
  assert.equal(GD.planName('  '), null);
  assert.equal(GD.planName(null), null);
  assert.equal(GD.planName(undefined), null);
  assert.equal(GD.planName(1), null);
});

test('usageUrl: one host, the index in the path, nothing else', () => {
  const GD = loadModule();
  assert.equal(GD.ORIGIN, 'https://gemini.google.com');
  assert.equal(GD.usageUrl(0), 'https://gemini.google.com/u/0/usage');
  assert.equal(GD.usageUrl(7), 'https://gemini.google.com/u/7/usage');
  assert.equal(GD.usageUrl('3'), 'https://gemini.google.com/u/3/usage');
  assert.equal(GD.usageUrl(-1), 'https://gemini.google.com/u/0/usage');
  assert.equal(GD.usageUrl('../x'), 'https://gemini.google.com/u/0/usage');
});

// ---- fetchPage / fetchUsage ----------------------------------------------

test('fetchPage: cookies, follow, a timeout signal and no custom header', async () => {
  const log = [];
  const GD = loadModule(site([pageHtml()], log));
  const p = await GD.fetchPage(0);
  assert.equal(p.kind, 'usage');
  assert.equal(log[0].url, 'https://gemini.google.com/u/0/usage');
  assert.equal(log[0].init.credentials, 'include');
  assert.equal(log[0].init.redirect, 'follow');
  assert.ok(log[0].init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(log[0].init).sort(), ['credentials', 'redirect', 'signal']);
});

test('fetchUsage with a hint: one request, when that page is the hinted account', async () => {
  const log = [];
  const GD = loadModule(site([pageHtml({ kind: 'workspace', index: 0 }), pageHtml({ id: ID_B, index: 1 }), pageHtml({ id: ID_A, index: 2 })], log));
  const r = await GD.fetchUsage({ accountId: ID_A, index: 2 });
  assert.deepEqual(asked(log), [2]);
  assert.equal(r.accountId, ID_A);
  assert.equal(r.accountIndex, 2);
  assert.equal(r.session.percent, 12);
});

test('fetchUsage without a hint walks the slots until Google wraps to account 0', async () => {
  const log = [];
  const GD = loadModule(site([pageHtml({ kind: 'workspace', index: 0 }), pageHtml({ id: ID_B, index: 1, tier: 'TIER0' })], log));
  const r = await GD.fetchUsage(null);
  // /u/2 does not exist and answers as account 0 (index 0 is not 2): the walk is over.
  assert.deepEqual(asked(log), [0, 1, 2]);
  assert.equal(r.accountId, ID_B);
  assert.equal(r.plan, 'Free');
});

test('fetchUsage: a moved hint is rediscovered, and the hinted account wins wherever it now is', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ kind: 'workspace', index: 0 }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER0' }),
    pageHtml({ id: ID_A, index: 2, tier: 'TIER1' }),
  ], log));
  // The hint page (index 1) now holds another account: one request, then the walk, which
  // reuses that page instead of fetching /u/1 again.
  const r = await GD.fetchUsage({ accountId: ID_A, index: 1 });
  assert.deepEqual(asked(log), [1, 0, 2, 3]);
  assert.equal(r.accountId, ID_A);
  assert.equal(r.accountIndex, 2);
});

test('fetchUsage: the hinted account is kept over a higher tier found elsewhere', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER1' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER0' }),
  ], log));
  const r = await GD.fetchUsage({ accountId: ID_B, index: 2 });
  // /u/2 answers as account 0 (the wrap), which is not the hinted account: walk.
  assert.deepEqual(asked(log), [2, 0, 1]);
  assert.equal(r.accountId, ID_B, 'the account read last time is not swapped for a better one by a moved index');
  assert.equal(r.accountIndex, 1);
});

test('fetchUsage: a hint that lands on the wrapped account 0 is that account, at its real index', async () => {
  const GD = loadModule(site([pageHtml({ id: ID_A, index: 0 })]));
  const r = await GD.fetchUsage({ accountId: ID_A, index: 3 });
  assert.equal(r.accountId, ID_A);
  assert.equal(r.accountIndex, 0);
});

test('fetchUsage: with rediscover set, the shortcut is skipped and the best tier wins', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }),
    pageHtml({ id: ID_A, index: 1, tier: 'TIER1' }),
  ], log));
  const r = await GD.fetchUsage({ accountId: ID_B, index: 0, rediscover: true });
  assert.deepEqual(asked(log), [0, 1, 2], 'index 0 is read again by the walk, not taken as the answer');
  assert.equal(r.accountId, ID_A, 'a plan bought later is found');
});

test('fetchUsage: rediscovery between two free accounts keeps the hinted one', async () => {
  const GD = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER0' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER0' }),
  ]));
  const r = await GD.fetchUsage({ accountId: ID_B, index: 1, rediscover: true });
  assert.equal(r.accountId, ID_B, 'a tie goes to the hinted account, not to the lowest index');
});

test('fetchUsage: the walk gives up after the wrap and does not ask for more slots', async () => {
  const log = [];
  const GD = loadModule(site([pageHtml({ id: ID_A, index: 0 }), pageHtml({ id: ID_B, index: 1 })], log));
  await GD.fetchUsage(null);
  assert.deepEqual(asked(log), [0, 1, 2]);
});

test('fetchUsage: the walk is capped at 10 slots', async () => {
  const log = [];
  // Every slot answers as itself and there is never a wrap.
  const GD = loadModule((url, init) => {
    const n = Number(/\/u\/(\d+)\//.exec(url)[1]);
    log.push({ n, init });
    return replyText(pageHtml({ id: `1000000000000000001${n}`, index: n, tier: 'TIER0' }));
  });
  const r = await GD.fetchUsage(null);
  assert.deepEqual(asked(log), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(r.accountIndex, 0, 'a tie goes to the lowest index');
});

test('fetchUsage: an expired session in the middle of the list does not hide the later accounts', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }),
    pageHtml({ kind: 'signedOut' }),
    pageHtml({ id: ID_A, index: 2, tier: 'TIER1' }),
  ], log));
  const r = await GD.fetchUsage(null);
  assert.deepEqual(asked(log), [0, 1, 2, 3]);
  assert.equal(r.accountId, ID_A);
  assert.equal(r.accountIndex, 2);
});

test('fetchUsage: three slots in a row with no identity end the walk', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }),
    pageHtml({ kind: 'signedOut' }),
    pageHtml({ kind: 'nowiz' }),
    pageHtml({ kind: 'signedOut' }),
    pageHtml({ id: ID_A, index: 4, tier: 'TIER1' }),
  ], log));
  const r = await GD.fetchUsage(null);
  assert.deepEqual(asked(log), [0, 1, 2, 3], 'index 4 is never asked');
  assert.equal(r.accountId, ID_B);
});

test('fetchUsage: two blanks and an identity again do not end it (the run restarts)', async () => {
  const log = [];
  const GD = loadModule(site([
    pageHtml({ kind: 'signedOut' }), pageHtml({ kind: 'signedOut' }),
    pageHtml({ id: ID_B, index: 2, tier: 'TIER0' }),
    pageHtml({ kind: 'signedOut' }), pageHtml({ kind: 'signedOut' }),
    pageHtml({ id: ID_A, index: 5, tier: 'TIER1' }),
  ], log));
  const r = await GD.fetchUsage(null);
  assert.equal(r.accountId, ID_A);
  assert.equal(r.accountIndex, 5);
});

test('fetchUsage: the highest tier wins, ties go to the lowest index, unknown tiers rank last', async () => {
  const GD = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER0' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER1' }),
    pageHtml({ id: ID_C, index: 2, tier: 'TIER1' }),
  ]));
  assert.equal((await GD.fetchUsage(null)).accountId, ID_B);

  const free = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER0' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER0' }),
  ]));
  assert.equal((await free.fetchUsage(null)).accountId, ID_A);

  const high = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER1' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER2' }),
  ]));
  assert.equal((await high.fetchUsage(null)).accountId, ID_B, 'TIER2 beats TIER1 by number');

  const odd = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'SPECIAL' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER0' }),
  ]));
  assert.equal((await odd.fetchUsage(null)).accountId, ID_B, 'a tier that is not TIER<n> is the lowest');
});

test('fetchUsage: Workspace-only accounts are noLimits, not an error', async () => {
  const GD = loadModule(site([
    pageHtml({ kind: 'workspace', id: ID_A, index: 0 }),
    pageHtml({ kind: 'nochunks', id: ID_B, index: 1 }),
  ]));
  const r = await GD.fetchUsage(null);
  assert.equal(r.ok, true);
  assert.equal(r.noLimits, true);
  assert.equal(r.session, null);
  assert.equal(r.weekly, null);
  assert.equal(r.accountId, null);
  assert.equal(r.plan, null);
});

test('fetchUsage: no identity anywhere is SIGNED_OUT', async () => {
  const log = [];
  const GD = loadModule(site([pageHtml({ kind: 'signedOut' })], log));
  await assert.rejects(() => GD.fetchUsage(null), (e) => e.message === GD.SIGNED_OUT);
  assert.deepEqual(asked(log), [0, 1, 2], 'three blank slots end it');
  await assert.rejects(() => GD.fetchUsage({ accountId: ID_A, index: 0 }), (e) => e.message === GD.SIGNED_OUT);
});

test('fetchUsage: pages that cannot be read at all are "unexpected response", not a sign-out', async () => {
  const GD = loadModule(site([pageHtml({ kind: 'nowiz' })]));
  await assert.rejects(() => GD.fetchUsage(null), (e) => e.message === 'unexpected response');
  const mixed = loadModule(site([pageHtml({ kind: 'nowiz' }), pageHtml({ kind: 'signedOut' }), pageHtml({ kind: 'badwiz' })]));
  await assert.rejects(() => mixed.fetchUsage(null), (e) => e.message === GD.SIGNED_OUT, 'one sign-out among unreadable pages is still a sign-out');
});

test('fetchUsage: an HTTP error is "HTTP <status>"', async () => {
  const GD = loadModule(site([{ status: 503 }]));
  await assert.rejects(() => GD.fetchUsage(null), (e) => e.message === 'HTTP 503');
  const hinted = loadModule(site([{ status: 500 }]));
  await assert.rejects(() => hinted.fetchUsage({ accountId: ID_A, index: 0 }), (e) => e.message === 'HTTP 500');
});

test('fetchUsage: a request that times out is a TimeoutError, not a sign-out', async () => {
  const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
  const GD = loadModule(() => Promise.reject(timeout()));
  await assert.rejects(() => GD.fetchUsage(null), (e) => e.name === 'TimeoutError');
});

test('fetchUsage: a body the timeout cut off is a TimeoutError even though the page would read as unreadable', async () => {
  for (const make of [
    () => new DOMException('The operation timed out.', 'TimeoutError'),
    () => new DOMException('The operation was aborted.', 'AbortError'),
  ]) {
    const GD = loadModule(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(make()) }));
    await assert.rejects(() => GD.fetchUsage(null), (e) => e.name === make().name);
  }
  // Any other body failure is just an unreadable page.
  const GD = loadModule(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(new TypeError('boom')) }));
  await assert.rejects(() => GD.fetchUsage(null), (e) => e.message === 'unexpected response');
});

const memoryLocal = () => {
  const saved = {};
  return {
    saved,
    get: async (k) => ({ [k]: saved[k] }),
    set: async (o) => Object.assign(saved, o),
    remove: async (k) => { delete saved[k]; },
  };
};

const reading = (over = {}) => Object.assign({
  ok: true, fetchedAt: Date.now(), accountId: ID_A, accountEmail: EMAIL, accountIndex: 1,
  plan: 'Pro', tier: 'TIER1',
  session: { percent: 10, resetsAt: '2030-01-03T04:00:00.000Z', windowSeconds: 18000, windowName: '5-hour' },
  weekly: { percent: 40, resetsAt: '2030-01-05T00:00:00.000Z', windowSeconds: 604800, windowName: 'weekly' },
}, over);

// ---- review round: the hinted account is never silently swapped -----------------

const relayScript = (obj) => `<script type="application/json" data-bg3-relay-preload>${JSON.stringify(obj)}</script>`;

// A fetch whose slot 2 answers its body once from the page list, then rejects: the 200 whose
// body cannot be read.
function bodyRejecting(slots, rejectSlot, log = []) {
  const inner = site(slots, log);
  return (url, init) => {
    const n = Number(/\/u\/(\d+)\/usage$/.exec(url)[1]);
    if (n !== rejectSlot) return inner(url, init);
    log.push({ n, url, init });
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(new TypeError('NetworkError when attempting to fetch resource.')) });
  };
}

test('a hinted slot whose body cannot be read is "unexpected response", not another account', async () => {
  const log = [];
  const GD = loadModule(bodyRejecting([
    pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }),
    pageHtml({ kind: 'signedOut' }),
    pageHtml({ id: ID_A, index: 2, tier: 'TIER1' }),
    pageHtml({ id: ID_C, index: 3, tier: 'TIER0' }),
  ], 2, log));
  await assert.rejects(() => GD.fetchUsage({ accountId: ID_A, index: 2 }), (e) => e.message === 'unexpected response');
  assert.deepEqual(asked(log), [2], 'no walk, so no account is adopted');
});

test('a hinted slot with no readable usage page is "unexpected response" (unreadable, Workspace-looking, no windows)', async () => {
  const hint = { accountId: ID_A, index: 1 };
  const others = [pageHtml({ id: ID_B, index: 0, tier: 'TIER1' })];
  for (const [what, page] of [
    ['unreadable', pageHtml({ kind: 'nowiz' })],
    ['identity without usage', pageHtml({ kind: 'nochunks', id: ID_A, index: 1 })],
    ['usage without a window', pageHtml({ id: ID_A, index: 1, poolList: [{ poolType: 'GXU_FIVE_HOURLY' }] })],
  ]) {
    const GD = loadModule(site([...others, page]));
    await assert.rejects(() => GD.fetchUsage(hint), (e) => e.message === 'unexpected response', what);
  }
});

test('a hinted slot that is unreadable and another that is signed out is NOT a sign-out', async () => {
  const GD = loadModule(site([pageHtml({ kind: 'nowiz' }), pageHtml({ kind: 'signedOut' })]));
  await assert.rejects(() => GD.fetchUsage({ accountId: ID_A, index: 0 }), (e) => e.message === 'unexpected response');
  // A hinted slot that really is signed out still is one.
  const out = loadModule(site([pageHtml({ kind: 'signedOut' })]));
  await assert.rejects(() => out.fetchUsage({ accountId: ID_A, index: 0 }), (e) => e.message === out.SIGNED_OUT);
});

test('a hinted account that moved is still found, and one that left is replaced (only an identity decides)', async () => {
  const GD = loadModule(site([pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }), pageHtml({ id: ID_A, index: 1, tier: 'TIER1' })]));
  assert.equal((await GD.fetchUsage({ accountId: ID_A, index: 0 })).accountIndex, 1);
  const left = loadModule(site([pageHtml({ id: ID_B, index: 0, tier: 'TIER0' })]));
  assert.equal((await left.fetchUsage({ accountId: ID_A, index: 0 })).accountId, ID_B);
});

test('a rediscovery whose hinted slot is unreadable only moves to a higher tier', async () => {
  const hint = { accountId: ID_A, index: 0, rediscover: true, tier: 'TIER0' };
  const free = loadModule(site([pageHtml({ kind: 'nowiz' }), pageHtml({ id: ID_B, index: 1, tier: 'TIER0' })]));
  await assert.rejects(() => free.fetchUsage(hint), (e) => e.message === 'unexpected response');
  const paid = loadModule(site([pageHtml({ kind: 'nowiz' }), pageHtml({ id: ID_B, index: 1, tier: 'TIER1' })]));
  assert.equal((await paid.fetchUsage(hint)).accountId, ID_B, 'a plan bought later is still found');
});

test('the store keeps the last numbers and the hint when the hinted slot stops answering as a usage page', async () => {
  const local = memoryLocal();
  let slots = [pageHtml({ id: ID_B, index: 0, tier: 'TIER0' }), pageHtml({ id: ID_A, index: 1, tier: 'TIER1' })];
  const GD = loadModule((url, init) => site(slots)(url, init));
  const store = GD.createUsageStore({ refreshMinutes: 1, local });
  const first = await store.get(true);
  assert.equal(first.accountId, ID_A);
  const hintBefore = JSON.stringify(local.saved.geminiUsageAccount);
  for (const broken of [
    pageHtml({ kind: 'nowiz' }),                                                    // unreadable
    pageHtml({ kind: 'nochunks', id: ID_A, index: 1 }),                             // identity, relay block gone
    pageHtml({ id: ID_A, index: 1, poolList: [{ poolType: 'GXU_FIVE_HOURLY', pct: 3 }] }), // pools renamed
  ]) {
    slots = [slots[0], broken];
    const r = await store.get(true);
    assert.equal(r.ok, true);
    assert.equal(r.stale, true, 'flagged stale, not replaced');
    assert.equal(r.accountId, ID_A);
    assert.equal(r.error, 'unexpected response');
    assert.equal(r.noLimits, undefined, 'never the calm "no limits" card');
    assert.equal(JSON.stringify(local.saved.geminiUsageAccount), hintBefore, 'the hint stays');
  }
});

test('a usage page whose pools are not recognised never outranks, and never becomes "no limits"', async () => {
  const unknown = [{ poolType: 'GXU_DAILY_ULTRA', percentageUsed: 4, gxu: { windowRefreshesAt: FIVE_RESET } }];
  const GD = loadModule(site([
    pageHtml({ id: ID_A, index: 0, tier: 'TIER1' }),
    pageHtml({ id: ID_B, index: 1, tier: 'TIER2', poolList: unknown }),
  ]));
  const r = await GD.fetchUsage(null);
  assert.equal(r.noLimits, undefined);
  assert.equal(r.accountId, ID_A, 'the Pro account with a reading, not the higher tier without one');
  assert.equal(r.session.percent, 12);

  const alone = loadModule(site([pageHtml({ id: ID_B, index: 0, tier: 'TIER2', poolList: unknown })]));
  await assert.rejects(() => alone.fetchUsage(null), (e) => e.message === 'unexpected response');

  // An explicit empty pools array, or an identity with no usage block, is still "no limits".
  const empty = loadModule(site([pageHtml({ id: ID_B, index: 0, poolList: [] })]));
  assert.equal((await empty.fetchUsage(null)).noLimits, true);
  // ... but a Workspace account does not hide a usage page it cannot read.
  const mixed = loadModule(site([pageHtml({ kind: 'workspace', index: 0 }), pageHtml({ id: ID_B, index: 1, tier: 'TIER2', poolList: unknown })]));
  await assert.rejects(() => mixed.fetchUsage(null), (e) => e.message === 'unexpected response');
});

test('a good Pro reading is not wiped by a page whose percentages disappeared', async () => {
  const local = memoryLocal();
  let page = pageHtml({ id: ID_A, index: 0 });
  const GD = loadModule(() => replyText(page));
  const store = GD.createUsageStore({ refreshMinutes: 1, local });
  assert.equal((await store.get(true)).session.percent, 12);
  page = pageHtml({ id: ID_A, index: 0, poolList: pools().map(({ percentageUsed, ...rest }) => ({ ...rest, pct: percentageUsed })) });
  const r = await store.get(true);
  assert.equal(r.stale, true);
  assert.equal(r.session.percent, 12);
  assert.ok(local.saved.geminiUsageAccount, 'the hint is still stored');
});

test('the walk keeps a reading it already has when a LATER slot fails', async () => {
  for (const bad of [{ status: 429 }, { status: 500 }, new TypeError('NetworkError')]) {
    const log = [];
    const GD = loadModule(site([pageHtml({ id: ID_A, index: 0, tier: 'TIER1' }), bad], log));
    const r = await GD.fetchUsage(null);
    assert.equal(r.accountId, ID_A);
    assert.deepEqual(asked(log), [0, 1]);
  }
  // A failure BEFORE anything was found is still the failure, and a stall is always a stall.
  await assert.rejects(() => loadModule(site([{ status: 500 }, pageHtml()])).fetchUsage(null), (e) => e.message === 'HTTP 500');
  const stall = new DOMException('The operation timed out.', 'TimeoutError');
  await assert.rejects(() => loadModule(site([pageHtml(), stall])).fetchUsage(null), (e) => e.name === 'TimeoutError');
});

test('a free account whose later slot keeps failing is still refreshed, and the 6 hours restart', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const log = [];
  const GD = loadModule(site([pageHtml({ id: ID_A, index: 0, tier: 'TIER0' }), { status: 500 }], log));
  const local = memoryLocal();
  local.saved.geminiUsageAccount = { accountId: ID_A, index: 0, tier: 'TIER0', at: clock - 7 * 3600e3 };
  const store = GD.createUsageStore({ refreshMinutes: 1, local, getSource: async () => 'app' });
  const first = await store.get(true);
  assert.equal(first.ok, true);
  assert.equal(first.stale, undefined, 'the rediscovery did not take the working read down');
  assert.deepEqual(asked(log), [0, 1]);
  clock += 120000;
  log.length = 0;
  await store.get(true);
  assert.deepEqual(asked(log), [0], 'the next read is the one-request path again');
});

test('a rediscovery that fails outright falls back to the hinted account, one more request', async () => {
  const stall = new DOMException('The operation timed out.', 'TimeoutError');
  let calls = 0;
  const GD = loadModule((url, init) => {
    calls += 1;
    return calls === 1 ? Promise.reject(stall) : site([pageHtml({ id: ID_A, index: 0, tier: 'TIER0' })])(url, init);
  });
  const r = await GD.fetchUsage({ accountId: ID_A, index: 0, rediscover: true });
  assert.equal(r.accountId, ID_A);
  assert.equal(calls, 2);
  // Both failing is the walk's failure.
  const dead = loadModule(() => Promise.reject(stall));
  await assert.rejects(() => dead.fetchUsage({ accountId: ID_A, index: 0, rediscover: true }), (e) => e.name === 'TimeoutError');
  // A sign-out found by the walk is not argued with.
  const out = loadModule(site([pageHtml({ kind: 'signedOut' })]));
  await assert.rejects(() => out.fetchUsage({ accountId: ID_A, index: 0, rediscover: true }), (e) => e.message === out.SIGNED_OUT);
});

test('parsePage: chunks of another relay query on the page neither spoil nor replace the usage one', () => {
  const GD = loadModule();
  const foreign = (id, chunk) => relayScript({ events: [{ id, kind: 'chunk', chunk }] });
  const base = pageHtml({ id: ID_B, index: 1 });
  const end = base.lastIndexOf('<div>content</div>');
  const withExtra = (before, after) => {
    const first = base.indexOf('<script type="application/json" data-bg3-relay-preload>');
    return base.slice(0, first) + before + base.slice(first, end) + after + base.slice(end);
  };
  const html = withExtra(foreign('shell:0', '[{"data":{"q":1}}]'), foreign('other:1', '{"unterminated":'));
  const p = GD.parsePage(html);
  assert.equal(p.kind, 'usage');
  assert.equal(p.pools.length, 3);
  // A page whose only relay query is another one has no usage: a Workspace-looking page.
  const only = pageHtml({ kind: 'nochunks', id: ID_B, index: 1 }) .replace('<div>', foreign('shell:0', '[{"data":{"q":1}}]') + '<div>');
  assert.equal(GD.parsePage(only).kind, 'noUsage');
  // Chunks with no id still join into one query.
  const noIds = base.replace(/"id":"usage:0",/g, '');
  assert.equal(GD.parsePage(noIds).kind, 'usage');
});

test('parsePage: a body of unterminated <script tags is linear, not quadratic', () => {
  const GD = loadModule();
  const good = pageHtml({ id: ID_B, index: 1 });
  const hostile = good + '<script '.repeat(40000);
  const t0 = performance.now();
  const p = GD.parsePage(hostile);
  const ms = performance.now() - t0;
  assert.equal(p.kind, 'usage', 'the real page before the junk still reads');
  assert.ok(ms < 250, `parsed in ${ms.toFixed(0)} ms (the regex took about 2 s for this size)`);
  const closed = good + '<script >'.repeat(40000);
  const t1 = performance.now();
  assert.equal(GD.parsePage(closed).kind, 'usage');
  assert.ok(performance.now() - t1 < 250);
  // And a marker-less flood of the marker text itself.
  const t2 = performance.now();
  GD.parsePage(good + 'data-bg3-relay-preload '.repeat(40000));
  assert.ok(performance.now() - t2 < 250);
});

// ---- the store ------------------------------------------------------------

test('the store caches within the refresh window and force gets past it', async () => {
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 60,
    fetchUsage: () => { calls += 1; return Promise.resolve(reading({ session: { percent: calls }, weekly: null })); },
  });
  assert.equal((await store.get()).session.percent, 1);
  assert.equal((await store.get()).session.percent, 1, 'second read is the cache');
  assert.equal(calls, 1);
  assert.equal((await store.get(true)).session.percent, 2, 'force refetches');
  assert.equal(calls, 2);
});

test('two callers in the same tick share one fetch', async () => {
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    fetchUsage: () => { calls += 1; return Promise.resolve(reading()); },
  });
  await Promise.all([store.get(), store.get(true)]);
  assert.equal(calls, 1);
});

test('the store passes the last good account to the fetch as the hint, and none at first', async () => {
  const hints = [];
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 1,
    fetchUsage: (h) => { hints.push(h); return Promise.resolve(reading({ accountIndex: 3 })); },
  });
  await store.get(true);
  await store.get(true);
  assert.equal(hints[0], null);
  assert.deepEqual(hints[1], { accountId: ID_A, index: 3, rediscover: false });
});

test('a failed refresh keeps the last numbers, flagged stale, and keeps the hint', async () => {
  let calls = 0;
  const hints = [];
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 1,
    fetchUsage: (h) => {
      calls += 1; hints.push(h);
      if (calls === 1) return Promise.resolve(reading());
      if (calls === 2) return Promise.reject(new Error('HTTP 500'));
      return Promise.resolve(reading());
    },
  });
  await store.get();
  const second = await store.get(true);
  assert.equal(second.ok, true);
  assert.equal(second.session.percent, 10, 'the bar keeps rendering, it just stops moving');
  assert.equal(second.stale, true);
  assert.equal(second.error, 'HTTP 500');
  assert.equal(second.stalled, false);
  await store.get(true);
  assert.equal(hints[2].accountId, ID_A, 'a failure that is not a sign-out leaves the hint alone');
});

test('a failure with nothing cached is an {ok:false} answer that is not a sign-out', async () => {
  const GD = loadModule();
  const store = GD.createUsageStore({ fetchUsage: () => Promise.reject(new Error('HTTP 502')) });
  const r = await store.get();
  assert.equal(r.ok, false);
  assert.equal(r.error, 'HTTP 502');
  assert.equal(r.signedOut, false);
  assert.equal(r.stalled, false);
});

test('failure memory: a failed read is replayed for min(refresh, 60 s), force and time get past it', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 5,
    fetchUsage: () => { calls += 1; return Promise.reject(new Error('HTTP 500')); },
  });
  await store.get();
  clock += 10000;
  await store.get();
  clock += 10000;
  assert.equal((await store.get()).error, 'HTTP 500');
  assert.equal(calls, 1, 'the popup polls every 2 s: no request for each');
  await store.get(true);
  assert.equal(calls, 2, 'force skips the wait');
  clock += 61000;
  await store.get();
  assert.equal(calls, 3, 'after 60 s the next read tries again');

  // With a refresh interval under a minute's worth the shorter one rules.
  const short = GD.createUsageStore({ refreshMinutes: 1, fetchUsage: () => { calls += 1; return Promise.reject(new Error('x')); } });
  await short.get();
  const before = calls;
  clock += 59000;
  await short.get();
  assert.equal(calls, before, 'one minute is both the refresh and the cap');
  clock += 2000;
  await short.get();
  assert.equal(calls, before + 1);
});

test('a SIGN-OUT clears the numbers and the hint, and keeps the history', async () => {
  const local = memoryLocal();
  const hints = [];
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 1, local, getSource: async () => 'app',
    fetchUsage: (h) => {
      calls += 1; hints.push(h);
      if (calls === 2) return Promise.reject(new Error(GD.SIGNED_OUT));
      return Promise.resolve(reading());
    },
  });
  await store.get();
  const { at: savedAt, ...savedHint } = local.saved.geminiUsageAccount;
  assert.deepEqual(savedHint, { accountId: ID_A, index: 1, tier: 'TIER1' });
  assert.equal(typeof savedAt, 'number', 'the time of the last discovery is stored with the hint');
  const after = await store.get(true);
  assert.equal(after.ok, false);
  assert.equal(after.signedOut, true);
  assert.equal(after.session, undefined, 'no leftover percentages from the previous account');
  assert.equal(local.saved.geminiUsageAccount, undefined, 'the hint is gone from storage');
  assert.ok(local.saved.geminiUsageHistory.accounts[ID_A], 'the samples are kept: the account may come back');
  await store.get(true);
  assert.equal(hints[2], null, 'and from memory');
});

test('a timeout is stalled, with the exact text, and is not a sign-out', async () => {
  const GD = loadModule(() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')));
  const store = GD.createUsageStore({});
  const r = await store.get();
  assert.equal(r.ok, false);
  assert.equal(r.stalled, true);
  assert.equal(r.signedOut, false);
  assert.equal(r.error, 'gemini.google.com did not answer in 15 s');
});

test('a timeout after a good read keeps the numbers, flagged stale and stalled', async () => {
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 1,
    fetchUsage: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(reading());
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    },
  });
  await store.get();
  const r = await store.get(true);
  assert.equal(r.ok, true);
  assert.equal(r.stale, true);
  assert.equal(r.stalled, true);
  assert.equal(r.error, 'gemini.google.com did not answer in 15 s');
  assert.equal(r.session.percent, 10);
});

test('a cut-off body through the real fetch is a stall, not a sign-out, and the cache survives', async () => {
  let mode = 'good';
  const GD = loadModule((url) => {
    if (mode === 'good') return replyText(pageHtml());
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(new DOMException('timed out', 'TimeoutError')) });
  });
  const store = GD.createUsageStore({ refreshMinutes: 1, getSource: async () => 'app' });
  assert.equal((await store.get(true)).ok, true);
  mode = 'cut';
  const r = await store.get(true);
  assert.equal(r.ok, true, 'the numbers were not wiped');
  assert.equal(r.stale, true);
  assert.equal(r.stalled, true);
  assert.equal(r.signedOut, undefined);
});

test('the store keeps the 5-hour trace and the weekly samples, persisted, per account', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadModule();
  let session = { percent: 10, resetsAt: '2030-01-03T04:00:00.000Z', windowSeconds: 18000, windowName: '5-hour' };
  const weekly = { percent: 40, resetsAt: '2030-01-05T00:00:00.000Z', windowSeconds: 604800, windowName: 'weekly' };
  let accountId = ID_A;
  const local = memoryLocal();
  const make = () => GD.createUsageStore({
    refreshMinutes: 60, local,
    fetchUsage: async () => reading({ accountId, fetchedAt: Date.now(), session, weekly }),
  });
  const store = make();
  await store.get(true);
  clock += 10 * 60000;
  session = { ...session, percent: 12 };
  const a = await store.get(true);
  assert.deepEqual(a.history.map((h) => h.session), [10, 12]);
  assert.equal(a.sessionWindow.end, Date.parse('2030-01-03T04:00:00Z'));
  assert.equal(a.sessionWindow.end - a.sessionWindow.start, 5 * 3600e3);
  assert.equal(a.weeklyHistory.length, 2);
  assert.equal(a.weeklyWindow.end - a.weeklyWindow.start, 7 * 24 * 3600e3);
  assert.equal(local.saved.geminiUsageHistory.accounts[ID_A].data.samples.length, 2, 'persisted');
  assert.equal(local.saved.geminiUsageHistory.accounts[ID_A].data.weeklySamples.length, 2, 'persisted');

  // A background restart picks both up again.
  clock += 10 * 60000;
  const again = await make().get(true);
  assert.equal(again.history.length, 3);
  assert.equal(again.weeklyHistory.length, 3);

  // Another account neither sees nor loses them.
  accountId = ID_B;
  clock += 10 * 60000;
  const other = await store.get(true);
  assert.equal(other.history.length, 1);
  assert.equal(other.weeklyHistory.length, 1);
  accountId = ID_A;
  clock += 10 * 60000;
  const back = await store.get(true);
  assert.equal(back.history.length, 3, 'signing back in finds them where they were (2 before, 1 now)');
  assert.equal(back.weeklyHistory.length, 3);
});

test('floating reset: an unused window moves its deadline on every read and the traces restart each time', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadModule();
  const fiveEnd = () => new Date(clock + 5 * 3600e3).toISOString();
  const weekEnd = () => new Date(clock + 7 * 86400e3).toISOString();
  let percent = 0;
  const store = GD.createUsageStore({
    refreshMinutes: 5,
    fetchUsage: async () => reading({
      fetchedAt: Date.now(),
      session: { percent, resetsAt: fiveEnd(), windowSeconds: 18000, windowName: '5-hour' },
      weekly: { percent, resetsAt: weekEnd(), windowSeconds: 604800, windowName: 'weekly' },
    }),
  });
  for (let i = 0; i < 3; i++) {
    const r = await store.get(true);
    assert.equal(r.history.length, 1, 'one point at 0 %, every time');
    assert.equal(r.weeklyHistory.length, 1);
    clock += 5 * 60000;
  }
});

test('a reading with no limits records nothing, belongs to no account and clears the hint', async () => {
  const local = memoryLocal();
  let calls = 0;
  const GD = loadModule();
  const store = GD.createUsageStore({
    refreshMinutes: 1, local, getSource: async () => 'app',
    fetchUsage: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(reading());
      return Promise.resolve({ ok: true, noLimits: true, fetchedAt: Date.now(), accountId: null, accountEmail: null, accountIndex: null, plan: null, tier: null, session: null, weekly: null });
    },
  });
  await store.get();
  const hadAccounts = Object.keys(local.saved.geminiUsageHistory.accounts);
  const r = await store.get(true);
  assert.equal(r.noLimits, true);
  assert.deepEqual(r.history, []);
  assert.deepEqual(r.weeklyHistory, []);
  assert.equal(r.sessionWindow, undefined);
  assert.equal(r.weeklyWindow, undefined);
  assert.deepEqual(Object.keys(local.saved.geminiUsageHistory.accounts), hadAccounts, 'no "unknown" account appeared');
  assert.equal(local.saved.geminiUsageAccount, undefined);
});

test('the hint survives a background restart, and clearHistory removes it with the samples', async () => {
  const local = memoryLocal();
  const hints = [];
  const GD = loadModule();
  const fetchUsage = (h) => { hints.push(h); return Promise.resolve(reading({ accountIndex: 2 })); };
  const first = GD.createUsageStore({ refreshMinutes: 60, local, fetchUsage });
  await first.get(true);
  const { at: savedAt, ...savedHint } = local.saved.geminiUsageAccount;
  assert.deepEqual(savedHint, { accountId: ID_A, index: 2, tier: 'TIER1' });
  assert.equal(typeof savedAt, 'number');
  const second = GD.createUsageStore({ refreshMinutes: 60, local, fetchUsage });
  await second.get(true);
  assert.deepEqual(hints[1], { accountId: ID_A, index: 2, rediscover: false });
  second.clearHistory();
  await new Promise((r) => setImmediate(r));
  assert.equal(local.saved.geminiUsageHistory, undefined);
  assert.equal(local.saved.geminiUsageAccount, undefined);
  await second.get(true);
  assert.equal(hints[2], null, 'no hint after the reset');
});

test('a stored hint that is not a hint is ignored', async () => {
  const hints = [];
  const GD = loadModule();
  const local = memoryLocal();
  local.saved.geminiUsageAccount = { accountId: 5, index: 'x' };
  const store = GD.createUsageStore({ local, fetchUsage: (h) => { hints.push(h); return Promise.resolve(reading()); } });
  await store.get(true);
  assert.equal(hints[0], null);
});

test('a free account is rediscovered at most every 6 hours; a paid one never is', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadModule();
  const local = memoryLocal();
  const hints = [];
  let tier = 'TIER0';
  const fetchUsage = (h) => { hints.push(h); return Promise.resolve(reading({ tier, plan: tier === 'TIER0' ? 'Free' : 'Pro', fetchedAt: Date.now() })); };
  const store = GD.createUsageStore({ refreshMinutes: 1, local, fetchUsage });

  await store.get(true);                       // no hint: a discovery
  assert.equal(hints[0], null);
  clock += 3600e3;
  await store.get(true);
  assert.equal(hints[1].rediscover, false, 'within 6 hours the hint is trusted');
  clock += 5 * 3600e3 - 60000;                 // 5 h 59 min after the discovery
  await store.get(true);
  assert.equal(hints[2].rediscover, false);
  clock += 2 * 60000;                          // past 6 h
  await store.get(true);
  assert.equal(hints[3].rediscover, true, 'a free account makes way for a plan bought later');
  clock += 3600e3;
  await store.get(true);
  assert.equal(hints[4].rediscover, false, 'the clock restarts after the rediscovery');

  // A restart (an MV3 worker wakes for nearly every alarm tick) does NOT start the count over:
  // the time of the last discovery is stored with the hint.
  const restarted = GD.createUsageStore({ refreshMinutes: 1, local, fetchUsage });
  await restarted.get(true);
  assert.equal(hints[5].rediscover, false, 'one hour after the last discovery, a cold start trusts the hint');
  clock += 6 * 3600e3;
  const later = GD.createUsageStore({ refreshMinutes: 1, local, fetchUsage });
  await later.get(true);
  assert.equal(hints[6].rediscover, true, 'six hours on, a cold start rediscovers');

  // A paid account is never rediscovered.
  tier = 'TIER1';
  clock += 7 * 3600e3;
  await later.get(true);                       // rediscovery finds TIER1
  clock += 100 * 3600e3;
  await later.get(true);
  assert.equal(hints[8].rediscover, false);
});

test('a stored discovery time from the future (the clock moved back) or a hint without one is ignored', async (t) => {
  const clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadModule();
  for (const at of [clock + 3600e3, 'x', undefined]) {
    const local = memoryLocal();
    local.saved.geminiUsageAccount = { accountId: ID_A, index: 1, tier: 'TIER0', at };
    const hints = [];
    const store = GD.createUsageStore({ local, fetchUsage: (h) => { hints.push(h); return Promise.resolve(reading({ tier: 'TIER0' })); } });
    await store.get(true);
    assert.equal(hints[0].rediscover, true, `at=${String(at)}: no usable time, so a free account is looked at again`);
  }
});

test('the Gemini data file has no Safari-hostile characters and the shape the wiring greps for', () => {
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[^\x00-\x7f]/.test(SRC), 'Safari loads it as a background script: ASCII only');
  assert.ok(SRC.includes('globalThis.GeminiData = {'));
  assert.ok(SRC.includes('createUsageStore'));
});

// ---- privacy --------------------------------------------------------------

// What may never leave the page's memory: the e-mail (storage, errors) and the XSRF value
// (anywhere at all).
test('privacy: the e-mail and the XSRF value are in no storage.local entry and no error message', async () => {
  const local = memoryLocal();
  const GD = loadModule(site([pageHtml({ id: ID_A, index: 0, tier: 'TIER1' })]));
  const store = GD.createUsageStore({ refreshMinutes: 1, local });
  const good = await store.get(true);
  assert.equal(good.ok, true);
  assert.equal(good.accountEmail, EMAIL, 'the reading in memory names the account read');
  assert.ok(!JSON.stringify(good).includes(XSRF));
  await store.get(true);

  const dump = JSON.stringify(local.saved);
  assert.ok(dump.includes(ID_A), 'the numeric id is what is stored');
  assert.ok(!dump.includes(EMAIL), 'no e-mail in storage.local');
  assert.ok(!dump.includes('example.org'));
  assert.ok(!dump.includes(XSRF), 'no XSRF value in storage.local');
  assert.deepEqual(Object.keys(local.saved).sort(), ['geminiUsageAccount', 'geminiUsageHistory']);

  // Every way a read can fail, on pages that DO hold the e-mail and the XSRF value in their text.
  const messages = [];
  const leaky = `<html>${EMAIL} ${XSRF}</html>`;
  const scenarios = [
    [{ status: 500 }],
    [leaky],
    [pageHtml({ kind: 'signedOut' })],
    [pageHtml({ kind: 'nowiz' })],
    [pageHtml({ kind: 'badwiz' })],
    [new Error('network down')],
    [pageHtml({ kind: 'workspace' })],
  ];
  for (const slots of scenarios) {
    const G = loadModule(site(slots));
    const s = G.createUsageStore({ refreshMinutes: 1, local });
    const r = await s.get(true);
    messages.push(r.error || '');
    assert.ok(!JSON.stringify(r).includes(XSRF));
    if (!r.noLimits) assert.ok(!JSON.stringify(r).includes(EMAIL), 'a failed or empty answer carries no e-mail');
  }
  for (const m of messages) {
    assert.ok(!m.includes(EMAIL) && !m.includes(XSRF) && !m.includes('example.org'), `error text leaks: ${m}`);
  }
  const after = JSON.stringify(local.saved);
  assert.ok(!after.includes(EMAIL) && !after.includes(XSRF), 'still nothing after the failures');

  // Parse failures too: the JSON.parse message of a broken WIZ block quotes the text.
  const GD2 = loadModule(site([pageHtml({ kind: 'badwiz' })]));
  await assert.rejects(() => GD2.fetchUsage(null), (e) => !e.message.includes(XSRF) && !e.message.includes(EMAIL));
});

test('privacy: the XSRF value is never read by the code, only named in a comment', () => {
  const lines = SRC.split(/\r?\n/).filter((l) => l.includes('SNlM0e'));
  assert.ok(lines.length > 0, 'the warning itself should still be there');
  for (const line of lines) {
    const t = line.trim();
    assert.ok(t.startsWith('*') || t.startsWith('//'), `not a comment: ${t}`);
  }
});

// ---- round 2: Antigravity as a second source ---------------------------------------
//
// The BrowserPlug server reads Antigravity and answers `server.get_antigravity_usage` in snake_case;
// the store only asks (the injected `readAntigravity`) and turns the answer into the reading's
// `antigravity` leg. The two legs (Gemini app, Antigravity) have their own caches and failure
// memory and never hide each other.

const AG_ACCOUNT = '0123456789abcdef';
const AG_ACCOUNT_B = 'fedcba9876543210';
const AG_FIVE_RESET = '2030-01-03T04:00:00.000Z';
const AG_WEEK_RESET = '2030-01-05T00:00:00.000Z';
const agWin = (percent, resets, secs) => ({ percent, resets_at: resets, window_seconds: secs });

// The server's answer. `other` is the Claude and GPT pool: meters only, no history. Its number
// (77.5) is unlike every other one, so a dump of storage can show it was never stored.
const agAnswer = (over = {}) => Object.assign({
  state: 'ok', stale: false, error: null, at: 1893456000000, plan: 'Google AI Pro',
  account: AG_ACCOUNT, label: EMAIL,
  models: { session: agWin(14, AG_FIVE_RESET, 18000), weekly: agWin(40, AG_WEEK_RESET, 604800) },
  other: { session: agWin(77.5, null, 18000), weekly: agWin(0, null, 604800) },
}, over);

// A readAntigravity that answers from a list (the last entry repeats); an Error is rejected.
function agSpy(answers) {
  const list = [].concat(answers);
  const fn = async (body) => {
    fn.calls.push(body);
    const a = list[Math.min(fn.calls.length, list.length) - 1];
    if (a instanceof Error) throw a;
    return a;
  };
  fn.calls = [];
  return fn;
}

// The module with extra globals (a `browser` for the default getSource) and a recording fetch.
function loadWith(fetchImpl, extra = {}) {
  const g = Object.assign({}, extra);
  g.globalThis = g;
  const fetch = fetchImpl || (() => { throw new Error('fetch not expected in this test'); });
  // eslint-disable-next-line no-new-func
  new Function('globalThis', PERIOD_SRC)(g);
  // eslint-disable-next-line no-new-func
  new Function('globalThis', 'fetch', SRC)(g, fetch);
  return g.GeminiData;
}

const flush = () => new Promise((r) => setImmediate(r));
const NOT_CONNECTED = () => new Error('Not connected to server');
const TIMED_OUT = () => new Error('Request to server timed out');

// A store over the real fetch (recorded), the given source and server answers.
function agStore(source, answers, over = {}) {
  const log = [];
  const GD = loadWith(site([pageHtml()], log));
  const readAntigravity = agSpy(answers);
  const store = GD.createUsageStore(Object.assign({
    refreshMinutes: 60, pendingRetryMs: 0, getSource: async () => source, readAntigravity,
  }, over));
  return { GD, store, log, readAntigravity };
}

test('source app: round 1 exactly, plus `source`, and the server is never asked', async () => {
  const GD = loadModule();
  const fetchUsage = async () => reading({ fetchedAt: 1893456000000 });
  // Round 3: nothing stored now means 'both', so the round 1 shape is asked for with an explicit 'app'.
  const plain = GD.createUsageStore({ refreshMinutes: 60, fetchUsage, getSource: async () => 'app' });
  const spy = agSpy(agAnswer());
  const chosen = GD.createUsageStore({ refreshMinutes: 60, fetchUsage, getSource: async () => 'app', readAntigravity: spy });
  const a = await plain.get();
  const b = await chosen.get();
  assert.deepEqual(b, a, 'an explicit "app" gives the same answer');
  assert.equal(b.source, 'app');
  assert.equal(b.session.percent, 10);
  assert.ok(!('app' in b) && !('antigravity' in b), 'no second leg in the app-only shape');
  assert.equal(spy.calls.length, 0, 'the server is not asked');

  // A failure keeps round 1's shape too.
  const bad = GD.createUsageStore({ fetchUsage: () => Promise.reject(new Error('HTTP 502')), getSource: async () => 'app' });
  const r = await bad.get();
  assert.deepEqual(r, { ok: false, error: 'HTTP 502', signedOut: false, stalled: false, fetchedAt: r.fetchedAt, source: 'app' });
});

// Round 3 (SPEC-3 section 1): the default and the fallback are 'both', so nothing stored reads both legs.
test('an unknown stored source is "both": the page is fetched and the server is asked', async () => {
  for (const value of ['nope', undefined, null, 5, 'ANTIGRAVITY']) {
    const { store, log, readAntigravity } = agStore(value, agAnswer());
    const r = await store.get();
    assert.equal(r.source, 'both', String(value));
    assert.ok(log.length >= 1, 'the Gemini page was read');
    assert.equal(readAntigravity.calls.length, 1, 'the server was asked');
  }
});

test('an explicitly stored source is a consent: app asks no server, antigravity sends nothing to gemini.google.com', async () => {
  const app = agStore('app', agAnswer());
  assert.equal((await app.store.get()).source, 'app');
  assert.ok(app.log.length >= 1);
  assert.equal(app.readAntigravity.calls.length, 0);
  const ag = agStore('antigravity', agAnswer());
  assert.equal((await ag.store.get()).source, 'antigravity');
  assert.equal(ag.log.length, 0);
  assert.equal(ag.readAntigravity.calls.length, 1);
});

test('the store refreshes every 30 minutes when no interval is given', async () => {
  let clock = 1893456000000;
  const realNow = Date.now; Date.now = () => clock;
  try {
    let calls = 0;
    const store = loadModule().createUsageStore({ getSource: async () => 'app', fetchUsage: async () => { calls += 1; return reading({ fetchedAt: clock }); } });
    await store.get(); clock += 29 * 60000; await store.get();
    assert.equal(calls, 1, 'still fresh at 29 min');
    clock += 2 * 60000; await store.get();
    assert.equal(calls, 2, 'refreshed after 31 min');
  } finally { Date.now = realNow; }
});

test('the default getSource reads geminiSource from storage.sync (browser, then chrome), and none is "both"', async () => {
  const sync = (value) => ({ get: async (k) => { assert.equal(k, 'geminiSource'); return value === undefined ? {} : { geminiSource: value }; } });
  for (const [extra, expected] of [
    [{ browser: { storage: { sync: sync('antigravity') } } }, 'antigravity'],
    [{ chrome: { storage: { sync: sync('both') } } }, 'both'],
    [{ browser: { storage: { sync: sync('app') } } }, 'app'],
    [{ browser: { storage: { sync: sync(undefined) } } }, 'both'],
    [{}, 'both'],
  ]) {
    const log = [];
    const GD = loadWith(site([pageHtml()], log), extra);
    const spy = agSpy(agAnswer());
    const r = await GD.createUsageStore({ refreshMinutes: 60, readAntigravity: spy, pendingRetryMs: 0 }).get();
    assert.equal(r.source, expected);
    assert.equal(log.length > 0, expected !== 'antigravity');
    assert.equal(spy.calls.length, expected === 'app' ? 0 : 1);
  }
});

test('source antigravity makes ZERO requests to gemini.google.com (positive control: app does)', async () => {
  const anti = agStore('antigravity', agAnswer());
  const r = await anti.store.get();
  await anti.store.get(true);
  assert.equal(anti.log.length, 0, 'not one fetch, not even on force');
  assert.equal(anti.readAntigravity.calls.length, 2);
  assert.equal(r.antigravity.ok, true);

  const app = agStore('app', agAnswer());
  await app.store.get();
  assert.ok(app.log.length >= 1, 'the same recording fetch fires for the app source');

  const both = agStore('both', agAnswer());
  await both.store.get();
  assert.ok(both.log.length >= 1);
  assert.equal(both.readAntigravity.calls.length, 1);
});

test('the server is asked with { read: true } and nothing else', async () => {
  const { store, readAntigravity } = agStore('antigravity', agAnswer());
  await store.get();
  assert.deepEqual(readAntigravity.calls, [{ read: true }]);
});

test('getSource is awaited before any request is made, on every get()', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const source = 'both';
  let asked = 0;
  const log = [];
  const GD = loadWith(site([pageHtml()], log));
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, readAntigravity: spy,
    getSource: async () => { asked += 1; await gate; return source; },
  });
  const p = store.get();
  await flush(); await flush();
  assert.equal(log.length, 0, 'no page request while the setting is unread');
  assert.equal(spy.calls.length, 0, 'no server request either');
  release();
  assert.equal((await p).source, 'both');
  assert.ok(log.length >= 1);
  assert.equal(spy.calls.length, 1);
  await store.get();
  await store.get();
  assert.equal(asked, 3, 'read again at the top of each get');
});

test('a setting that cannot be read sends nothing anywhere', async () => {
  const log = [];
  const GD = loadWith(site([pageHtml()], log));
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({ readAntigravity: spy, getSource: async () => { throw new Error('storage gone'); } });
  const r = await store.get();
  assert.equal(r.ok, false);
  assert.equal(r.signedOut, false);
  assert.ok(r.error);
  assert.equal(log.length, 0);
  assert.equal(spy.calls.length, 0);
});

test('antigravity only: the reading is the leg, its windows in the store shape, and no app fields', async () => {
  const { store } = agStore('antigravity', agAnswer());
  const r = await store.get();
  assert.deepEqual(Object.keys(r).sort(),
    ['antigravity', 'app', 'error', 'fetchedAt', 'ok', 'signedOut', 'source', 'stale', 'stalled'].sort());
  assert.equal(r.ok, true);
  assert.equal(r.source, 'antigravity');
  assert.equal(r.app, null);
  assert.equal(r.signedOut, false);
  assert.equal(r.stale, false);
  assert.equal(r.stalled, false);
  assert.equal(r.error, null);
  const leg = r.antigravity;
  assert.deepEqual(Object.keys(leg).sort(),
    // round 4 added `held` and `asOf` to every leg
    ['accountId', 'asOf', 'error', 'fetchedAt', 'held', 'label', 'models', 'ok', 'other', 'plan', 'stale', 'stalled', 'state'].sort());
  assert.equal(leg.state, 'ok');
  assert.equal(leg.ok, true);
  assert.equal(leg.stale, false);
  assert.equal(leg.stalled, false);
  assert.equal(leg.error, null);
  assert.equal(leg.plan, 'Google AI Pro');
  assert.equal(leg.accountId, AG_ACCOUNT);
  assert.equal(leg.label, EMAIL, 'the label is in the reading, in memory');
  assert.equal(typeof leg.fetchedAt, 'number');
  assert.deepEqual(Object.keys(leg.models).sort(),
    ['history', 'session', 'sessionWindow', 'weekly', 'weeklyHistory', 'weeklyWindow'].sort());
  assert.deepEqual(leg.models.session, { percent: 14, resetsAt: AG_FIVE_RESET, windowSeconds: 18000, windowName: '5-hour' });
  assert.deepEqual(leg.models.weekly, { percent: 40, resetsAt: AG_WEEK_RESET, windowSeconds: 604800, windowName: 'weekly' });
  assert.deepEqual(leg.other.session, { percent: 77.5, resetsAt: null, windowSeconds: 18000, windowName: '5-hour' });
  assert.deepEqual(leg.other.weekly, { percent: 0, resetsAt: null, windowSeconds: 604800, windowName: 'weekly' });
  assert.deepEqual(Object.keys(leg.other).sort(), ['session', 'weekly']);
});

test('server windows: percent clamped, a bad one is null (never 0 or 100), reset and length read leniently', async () => {
  const answer = agAnswer({
    models: {
      session: agWin(150, 'not a date', 0),
      weekly: agWin('x', AG_WEEK_RESET, 604800),
    },
    other: { session: agWin(-5, AG_FIVE_RESET, 18000), weekly: null },
  });
  const { store } = agStore('antigravity', answer);
  const leg = (await store.get()).antigravity;
  assert.deepEqual(leg.models.session, { percent: 100, resetsAt: null, windowSeconds: 18000, windowName: '5-hour' });
  assert.equal(leg.models.weekly, null);
  assert.deepEqual(leg.other.session, { percent: 0, resetsAt: AG_FIVE_RESET, windowSeconds: 18000, windowName: '5-hour' });
  assert.equal(leg.other.weekly, null);
  assert.equal(leg.ok, true, 'any window with a number is a reading');
});

test('the account is the server\'s 16-hex id; anything else (an e-mail above all) is dropped', async () => {
  for (const account of [EMAIL, 'ABCDEF0123456789', '0123456789abcde', 42, null]) {
    const { store } = agStore('antigravity', agAnswer({ account }));
    const leg = (await store.get()).antigravity;
    assert.equal(leg.accountId, null, `account ${String(account)}`);
  }
});

// -- the states ----------------------------------------------------------------

test('Antigravity states: not_running, signed_out and unreadable carry no numbers and keep the server\'s text', async () => {
  for (const [state, error] of [
    ['not_running', 'Antigravity is not running'],
    ['signed_out', null],
    ['unreadable', 'rejected the local token'],
  ]) {
    const { store } = agStore('antigravity', { state, stale: false, error, plan: null, account: null, label: null, models: { session: null, weekly: null }, other: { session: null, weekly: null } });
    const r = await store.get();
    const leg = r.antigravity;
    assert.equal(leg.state, state);
    assert.equal(leg.ok, false);
    assert.equal(leg.models.session, null);
    assert.equal(leg.other.weekly, null);
    assert.equal(leg.error, error);
    assert.equal(r.ok, false);
    assert.equal(r.signedOut, state === 'signed_out', 'only a sign-out is a sign-out');
  }
});

test('Antigravity state pending: asked once more, then it stays pending and is not remembered', async () => {
  const { store, readAntigravity } = agStore('antigravity', [{ state: 'pending' }, { state: 'pending' }, agAnswer()]);
  const first = await store.get();
  assert.equal(first.antigravity.state, 'pending');
  assert.equal(first.antigravity.ok, false);
  assert.equal(first.signedOut, false);
  assert.equal(readAntigravity.calls.length, 2, 'one retry, no more');
  // Not replayed like a failure: the very next read asks again, with no force.
  const second = await store.get();
  assert.equal(readAntigravity.calls.length, 3);
  assert.equal(second.antigravity.state, 'ok');
});

test('a pending answer is retried once after about 1.2 s inside the same get()', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const GD = loadWith(site([pageHtml()], []));
  const spy = agSpy([{ state: 'pending' }, agAnswer()]);
  const store = GD.createUsageStore({ refreshMinutes: 60, getSource: async () => 'antigravity', readAntigravity: spy });
  const p = store.get();
  await flush();
  assert.equal(spy.calls.length, 1, 'the first ask went out');
  t.mock.timers.tick(1199);
  await flush();
  assert.equal(spy.calls.length, 1, 'not before 1.2 s');
  t.mock.timers.tick(1);
  const r = await p;
  assert.equal(spy.calls.length, 2);
  assert.equal(r.antigravity.state, 'ok', 'the retry\'s answer is what comes back');
});

test('no_server: the extension is not connected to the BrowserPlug server', async () => {
  const { store } = agStore('antigravity', NOT_CONNECTED());
  const r = await store.get();
  assert.equal(r.antigravity.state, 'no_server');
  assert.equal(r.antigravity.ok, false);
  assert.equal(r.antigravity.stalled, false);
  assert.match(r.antigravity.error, /not connected/i);
  assert.equal(r.signedOut, false);
  assert.equal(r.error, r.antigravity.error);
});

test('no_server also when the store was given no way to ask', async () => {
  const GD = loadWith(site([pageHtml()]));
  const store = GD.createUsageStore({ getSource: async () => 'antigravity' });
  assert.equal((await store.get()).antigravity.state, 'no_server');
});

test('server_no_answer: a request that timed out (a server older than the extension never answers the verb)', async () => {
  const { store } = agStore('antigravity', TIMED_OUT());
  const r = await store.get();
  assert.equal(r.antigravity.state, 'server_no_answer');
  assert.equal(r.antigravity.ok, false);
  assert.equal(r.antigravity.stalled, true);
  assert.match(r.antigravity.error, /older/i, 'it names the likely version skew');
  assert.equal(r.signedOut, false);
});

test('a request that never settles is server_no_answer after 10 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const GD = loadWith(site([pageHtml()]));
  const store = GD.createUsageStore({ getSource: async () => 'antigravity', readAntigravity: () => new Promise(() => {}) });
  const p = store.get();
  let settled = false;
  p.then(() => { settled = true; });
  await flush();
  t.mock.timers.tick(9999);
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal((await p).antigravity.state, 'server_no_answer');
});

test('any other failure of the request, and an answer that is not a state, is unreadable', async () => {
  const cases = [
    new Error('Server returned an error'),
    { state: 'not_selected' },
    { state: 'something_new' },
    'text',
    null,
    // An ok answer with no number in it would draw an empty card that claims to be fine.
    agAnswer({ models: { session: null, weekly: null }, other: { session: null, weekly: null } }),
  ];
  for (const answer of cases) {
    const { store } = agStore('antigravity', answer);
    const r = await store.get();
    assert.equal(r.antigravity.state, 'unreadable', String(answer && answer.state));
    assert.equal(r.antigravity.ok, false);
    assert.equal(typeof r.antigravity.error, 'string');
    assert.ok(r.antigravity.error.length > 0);
    assert.equal(r.signedOut, false);
  }
});

// -- both legs ---------------------------------------------------------------------

test('both: the app\'s fields stay at the top level, the Antigravity leg beside them', async () => {
  const { store, log, readAntigravity } = agStore('both', agAnswer());
  const r = await store.get();
  assert.ok(log.length >= 1);
  assert.equal(readAntigravity.calls.length, 1);
  assert.equal(r.source, 'both');
  assert.equal(r.ok, true);
  assert.equal(r.signedOut, false);
  assert.equal(r.stale, false);
  assert.equal(r.stalled, false);
  assert.equal(r.error, null);
  // Round 1's fields, where round 1 had them.
  assert.equal(r.accountEmail, EMAIL);
  assert.equal(r.plan, 'Pro');
  assert.equal(r.session.percent, 12);
  assert.equal(r.weekly.percent, 3);
  assert.equal(r.history.length, 1);
  assert.ok(r.sessionWindow && r.weeklyWindow && Array.isArray(r.weeklyHistory));
  assert.deepEqual(r.app, { ok: true, signedOut: false, stalled: false, stale: false, error: null, noLimits: false });
  assert.equal(r.antigravity.ok, true);
  assert.equal(r.antigravity.plan, 'Google AI Pro');
  assert.equal(r.antigravity.models.session.percent, 14);
  assert.equal(typeof r.fetchedAt, 'number');
});

test('both: the app leg and the server are asked side by side, not one after the other', async () => {
  let releaseApp, releaseAg;
  const events = [];
  const GD = loadWith(null);
  const store = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    fetchUsage: () => new Promise((r) => { events.push('app asked'); releaseApp = () => r(reading()); }),
    readAntigravity: () => new Promise((r) => { events.push('server asked'); releaseAg = () => r(agAnswer()); }),
  });
  const p = store.get();
  await flush();
  assert.deepEqual(events.sort(), ['app asked', 'server asked'], 'both are out before either answers');
  releaseAg(); releaseApp();
  const r = await p;
  assert.equal(r.ok, true);
});

test('both: the app fails and Antigravity is good, and the reverse; neither hides the other', async () => {
  // App down.
  const GD = loadWith(null);
  const appDown = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    fetchUsage: () => Promise.reject(new Error('HTTP 500')), readAntigravity: agSpy(agAnswer()),
  });
  const a = await appDown.get();
  assert.equal(a.ok, true, 'the numbers of the other leg are enough');
  assert.equal(a.session, undefined, 'no app fields without app numbers');
  assert.deepEqual(a.app, { ok: false, signedOut: false, stalled: false, stale: false, error: 'HTTP 500', noLimits: false });
  assert.equal(a.antigravity.ok, true);
  assert.equal(a.error, 'HTTP 500');
  assert.equal(a.signedOut, false);

  // Antigravity down.
  const agDown = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    fetchUsage: async () => reading(), readAntigravity: agSpy({ state: 'not_running', error: 'Antigravity is not running' }),
  });
  const b = await agDown.get();
  assert.equal(b.ok, true);
  assert.equal(b.session.percent, 10);
  assert.equal(b.app.ok, true);
  assert.equal(b.antigravity.state, 'not_running');
  assert.equal(b.antigravity.ok, false);
  assert.equal(b.error, 'Antigravity is not running');

  // Both down.
  const bothDown = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    fetchUsage: () => Promise.reject(new Error('HTTP 500')), readAntigravity: agSpy(TIMED_OUT()),
  });
  const c = await bothDown.get();
  assert.equal(c.ok, false);
  assert.equal(c.signedOut, false);
  assert.equal(c.app.error, 'HTTP 500');
  assert.equal(c.antigravity.state, 'server_no_answer');
});

test('both: a Workspace app leg (no limits) is app.noLimits, and Antigravity\'s numbers still make ok', async () => {
  const GD = loadWith(null);
  const noLimits = () => Promise.resolve({ ok: true, noLimits: true, fetchedAt: Date.now(), accountId: null, accountEmail: null, accountIndex: null, plan: null, tier: null, session: null, weekly: null });
  const withAg = GD.createUsageStore({ getSource: async () => 'both', fetchUsage: noLimits, readAntigravity: agSpy(agAnswer()) });
  const r = await withAg.get();
  assert.equal(r.ok, true);
  assert.equal(r.noLimits, undefined, 'not spread to the top level: that would hide the other leg');
  assert.equal(r.app.noLimits, true);
  assert.equal(r.app.ok, true);

  const alone = GD.createUsageStore({ getSource: async () => 'both', fetchUsage: noLimits, readAntigravity: agSpy({ state: 'not_running' }) });
  const s = await alone.get();
  assert.equal(s.ok, false, 'ok means numbers');
  assert.equal(s.app.noLimits, true);
});

test('signedOut is true only when EVERY selected leg is signed out; not_running is not a sign-out', async () => {
  const GD = loadWith(null);
  const out = () => Promise.reject(new Error(GD.SIGNED_OUT));
  const run = async (source, fetchUsage, answer) => GD.createUsageStore({
    getSource: async () => source, fetchUsage, readAntigravity: agSpy(answer), pendingRetryMs: 0,
  }).get();
  const AG_OUT = { state: 'signed_out' };
  const cases = [
    ['both', out, AG_OUT, true],
    ['both', out, agAnswer(), false],
    ['both', out, { state: 'not_running' }, false],
    ['both', out, NOT_CONNECTED(), false],
    ['both', async () => reading(), AG_OUT, false],
    ['antigravity', out, AG_OUT, true],
    ['antigravity', out, { state: 'not_running' }, false],
    ['antigravity', out, { state: 'pending' }, false],
    ['app', out, AG_OUT, true],
    ['app', async () => reading(), AG_OUT, false],
  ];
  for (const [source, fetchUsage, answer, expected] of cases) {
    const r = await run(source, fetchUsage, answer);
    assert.equal(!!r.signedOut, expected, `${source} / ${answer instanceof Error ? answer.message : answer.state}`);
  }
});

test('a stale leg makes the reading stale; the app\'s stall is the reading\'s stall', async () => {
  const GD = loadWith(null);
  let appFails = false;
  const store = GD.createUsageStore({
    refreshMinutes: 1, getSource: async () => 'both', pendingRetryMs: 0,
    fetchUsage: () => (appFails ? Promise.reject(new DOMException('timed out', 'TimeoutError')) : Promise.resolve(reading())),
    readAntigravity: agSpy(agAnswer()),
  });
  assert.equal((await store.get()).stale, false);
  appFails = true;
  const r = await store.get(true);
  assert.equal(r.ok, true);
  assert.equal(r.stale, true);
  assert.equal(r.stalled, true);
  assert.equal(r.app.stalled, true);
  assert.equal(r.app.stale, true);
  assert.equal(r.session.percent, 10, 'the app\'s last numbers stay');
  assert.equal(r.antigravity.stale, false);
});

// -- per-leg cache, failure memory, last good numbers -------------------------------

test('the Antigravity leg caches for the refresh interval and force gets past it', async () => {
  const { store, readAntigravity } = agStore('antigravity', agAnswer());
  await store.get();
  await store.get();
  assert.equal(readAntigravity.calls.length, 1);
  await store.get(true);
  assert.equal(readAntigravity.calls.length, 2);
});

test('failure memory: a failed Antigravity read is replayed for min(refresh, 60 s); force and time get past it', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const { store, readAntigravity } = agStore('antigravity', { state: 'not_running', error: 'Antigravity is not running' }, { refreshMinutes: 5 });
  await store.get();
  clock += 10000;
  assert.equal((await store.get()).antigravity.error, 'Antigravity is not running');
  clock += 10000;
  await store.get();
  assert.equal(readAntigravity.calls.length, 1, 'the popup polls every 2 s: one request, not one each');
  await store.get(true);
  assert.equal(readAntigravity.calls.length, 2);
  clock += 61000;
  await store.get();
  assert.equal(readAntigravity.calls.length, 3);
});

test('each leg has its own failure memory: the app failing does not stop the server being asked', async () => {
  let appCalls = 0;
  const GD = loadWith(null);
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({
    refreshMinutes: 1, getSource: async () => 'both', pendingRetryMs: 0, readAntigravity: spy,
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error('HTTP 500')); },
  });
  await store.get();
  await store.get();
  await store.get(true);
  assert.equal(appCalls, 2, 'replayed once, then forced');
  assert.equal(spy.calls.length, 2, 'the server leg followed its own clock: cached once, then forced');
});

test('a failed refresh keeps the last Antigravity numbers, flagged stale; a sign-out drops them', async () => {
  const { store } = agStore('antigravity', [agAnswer(), TIMED_OUT(), { state: 'not_running', error: 'Antigravity is not running' }, { state: 'signed_out' }], { refreshMinutes: 1 });
  const good = await store.get();
  assert.equal(good.antigravity.models.session.percent, 14);

  const late = await store.get(true);
  assert.equal(late.ok, true, 'the card keeps its meters');
  assert.equal(late.stale, true);
  assert.equal(late.antigravity.ok, true);
  assert.equal(late.antigravity.stale, true);
  assert.equal(late.antigravity.state, 'server_no_answer');
  assert.equal(late.antigravity.stalled, true);
  assert.match(late.antigravity.error, /older/);
  assert.equal(late.antigravity.models.session.percent, 14);
  assert.equal(late.antigravity.other.session.percent, 77.5);
  assert.equal(late.antigravity.plan, 'Google AI Pro');

  const closed = await store.get(true);
  assert.equal(closed.antigravity.state, 'not_running');
  assert.equal(closed.antigravity.stale, true);
  assert.equal(closed.antigravity.models.weekly.percent, 40);
  assert.equal(closed.signedOut, false);

  const out = await store.get(true);
  assert.equal(out.ok, false);
  assert.equal(out.signedOut, true);
  assert.equal(out.antigravity.state, 'signed_out');
  assert.equal(out.antigravity.models.session, null, 'those numbers belong to an account that has left');
  assert.equal(out.antigravity.other.session, null);
});

test('a reading the server itself calls stale is shown stale, with its text, and is not recorded', async () => {
  const local = memoryLocal();
  const { store } = agStore('antigravity', agAnswer({ stale: true, error: 'could not refresh' }), { local });
  const r = await store.get();
  assert.equal(r.ok, true);
  assert.equal(r.stale, true);
  assert.equal(r.antigravity.state, 'ok');
  assert.equal(r.antigravity.stale, true);
  assert.equal(r.antigravity.error, 'could not refresh');
  assert.equal(local.saved.antigravityUsageHistory, undefined, 'an old reading is not a new point');
});

// -- the cache follows the source -----------------------------------------------------

test('switching the source drops the leg that is switched off, so it is read again when it comes back', async () => {
  let source = 'app';
  let appCalls = 0;
  const GD = loadWith(null);
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, getSource: async () => source, readAntigravity: spy,
    fetchUsage: () => { appCalls += 1; return Promise.resolve(reading({ fetchedAt: Date.now() })); },
  });
  await store.get();
  assert.deepEqual([appCalls, spy.calls.length], [1, 0]);

  source = 'both';
  const both = await store.get();
  assert.deepEqual([appCalls, spy.calls.length], [1, 1], 'app -> both keeps the app cache');
  assert.equal(both.session.percent, 10);

  source = 'antigravity';
  const anti = await store.get();
  assert.deepEqual([appCalls, spy.calls.length], [1, 1], 'both -> antigravity keeps the server cache and asks the app nothing');
  assert.equal(anti.session, undefined, 'the old app reading is not served for the new source');
  assert.equal(anti.app, null);

  source = 'app';
  const app = await store.get();
  assert.equal(appCalls, 2, 'the app cache was dropped while it was off');
  assert.equal(app.antigravity, undefined);
  assert.equal(spy.calls.length, 1);

  source = 'antigravity';
  await store.get();
  assert.equal(spy.calls.length, 2, 'and so was the Antigravity one');
  assert.equal(appCalls, 2);
});

test('switching the source drops the failure memory of the leg that is switched off too', async () => {
  let source = 'both';
  let appCalls = 0;
  const GD = loadWith(null);
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, getSource: async () => source, readAntigravity: agSpy(agAnswer()),
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error('HTTP 500')); },
  });
  await store.get();
  assert.equal(appCalls, 1);
  source = 'antigravity';
  await store.get();
  source = 'app';
  await store.get();
  assert.equal(appCalls, 2, 'not a replay of the old failure');
});

// -- history ----------------------------------------------------------------------------

test('Antigravity history: the Gemini-models pool, per account, in its own key, persisted and restored', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const local = memoryLocal();
  let answer = agAnswer();
  const make = () => loadWith(null).createUsageStore({
    refreshMinutes: 60, local, getSource: async () => 'antigravity', readAntigravity: async () => answer,
  });
  const store = make();
  await store.get(true);
  clock += 10 * 60000;
  const later = agAnswer({ models: { session: agWin(16, AG_FIVE_RESET, 18000), weekly: agWin(41, AG_WEEK_RESET, 604800) } });
  answer = later;
  const r = await store.get(true);
  const m = r.antigravity.models;
  assert.deepEqual(m.history.map((h) => h.session), [14, 16]);
  assert.equal(m.sessionWindow.end, Date.parse(AG_FIVE_RESET));
  assert.equal(m.sessionWindow.end - m.sessionWindow.start, 5 * 3600e3);
  assert.equal(m.weeklyHistory.length, 2);
  assert.equal(m.weeklyWindow.end - m.weeklyWindow.start, 7 * 86400e3);

  const saved = local.saved.antigravityUsageHistory.accounts[AG_ACCOUNT].data;
  assert.equal(saved.samples.length, 2);
  assert.equal(saved.weeklySamples.length, 2);
  assert.equal(local.saved.geminiUsageHistory, undefined, 'the app\'s history key is not touched');
  assert.equal(local.saved.geminiUsageAccount, undefined);
  // Round 4: the held reading (its own key) does carry the Claude and GPT pool; the history never does.
  assert.ok(!JSON.stringify(local.saved.antigravityUsageHistory).includes('77.5'), 'the Claude and GPT pool has no history');

  // A background restart picks it up again.
  clock += 10 * 60000;
  const again = (await make().get(true)).antigravity.models;
  assert.equal(again.history.length, 3);
  assert.equal(again.weeklyHistory.length, 3);

  // Another account neither sees nor loses it.
  answer = agAnswer({ account: AG_ACCOUNT_B });
  clock += 10 * 60000;
  assert.equal((await store.get(true)).antigravity.models.history.length, 1);
  answer = later;
  clock += 10 * 60000;
  assert.equal((await store.get(true)).antigravity.models.history.length, 3, 'signing back in finds it where it was (2 before, 1 now)');
  assert.deepEqual(Object.keys(local.saved.antigravityUsageHistory.accounts).sort(), [AG_ACCOUNT, AG_ACCOUNT_B].sort());
});

test('Antigravity history: a window with no reset time records nothing, an account the server did not name is "unknown"', async () => {
  const local = memoryLocal();
  const none = agAnswer({ models: { session: agWin(5, null, 18000), weekly: agWin(6, null, 604800) } });
  const a = agStore('antigravity', none, { local });
  const r = await a.store.get();
  assert.equal(r.antigravity.models.session.percent, 5, 'the meters still show');
  assert.deepEqual(r.antigravity.models.history, []);
  assert.deepEqual(r.antigravity.models.weeklyHistory, []);
  assert.equal(r.antigravity.models.sessionWindow, null);
  assert.equal(r.antigravity.models.weeklyWindow, null);
  assert.equal(local.saved.antigravityUsageHistory, undefined, 'nothing at all was written');

  // A reset time on the weekly window only: the weekly tracker records, the 5-hour trace does not.
  const weeklyOnly = agAnswer({ account: null, models: { session: agWin(5, null, 18000), weekly: agWin(6, AG_WEEK_RESET, 604800) } });
  const b = agStore('antigravity', weeklyOnly, { local });
  const r2 = (await b.store.get()).antigravity.models;
  assert.deepEqual(r2.history, []);
  assert.equal(r2.weeklyHistory.length, 1);
  assert.deepEqual(Object.keys(local.saved.antigravityUsageHistory.accounts), ['unknown']);
});

test('Antigravity history: a reset that kept its deadline restarts the 5-hour trace, like the app\'s', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  let percent = 30;
  const GD = loadWith(null);
  const store = GD.createUsageStore({
    refreshMinutes: 5, getSource: async () => 'antigravity',
    readAntigravity: async () => agAnswer({ models: { session: agWin(percent, AG_FIVE_RESET, 18000), weekly: null } }),
  });
  await store.get(true);
  clock += 5 * 60000;
  percent = 35;
  assert.deepEqual((await store.get(true)).antigravity.models.history.map((h) => h.session), [30, 35]);
  clock += 5 * 60000;
  percent = 2;
  assert.deepEqual((await store.get(true)).antigravity.models.history.map((h) => h.session), [2]);
});

test('clearHistory removes both history keys and the caches of both legs', async () => {
  const local = memoryLocal();
  const GD = loadWith(null);
  const spy = agSpy(agAnswer());
  let appCalls = 0;
  const store = GD.createUsageStore({
    refreshMinutes: 60, local, getSource: async () => 'both', readAntigravity: spy,
    fetchUsage: async () => { appCalls += 1; return reading({ fetchedAt: Date.now() }); },
  });
  await store.get();
  assert.ok(local.saved.geminiUsageHistory && local.saved.antigravityUsageHistory && local.saved.geminiUsageAccount);
  store.clearHistory();
  await flush();
  assert.equal(local.saved.geminiUsageHistory, undefined);
  assert.equal(local.saved.antigravityUsageHistory, undefined);
  assert.equal(local.saved.geminiUsageAccount, undefined);
  const r = await store.get();
  assert.equal(appCalls, 2);
  assert.equal(spy.calls.length, 2);
  assert.equal(r.antigravity.models.history.length, 1, 'the traces start again');
});

// -- the app fetch's gate -----------------------------------------------------------------

test('gateApp wraps the app fetch and nothing else', async () => {
  const events = [];
  const GD = loadWith(null);
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    readAntigravity: async (b) => { events.push('server'); return spy(b); },
    gateApp: (run) => { events.push('gate'); return run(); },
    fetchUsage: async () => { events.push('fetch'); return reading(); },
  });
  await store.get();
  assert.deepEqual(events.filter((e) => e !== 'server'), ['gate', 'fetch'], 'the gate is in front of the fetch');
  assert.equal(events.filter((e) => e === 'server').length, 1);
});

test('a gate that refuses leaves the Antigravity leg working, and a refusal is not remembered', async () => {
  let open = false;
  let fetches = 0;
  const GD = loadWith(null);
  const refuse = new Error('Gemini usage: Safari has not allowed BrowserPlug on https://gemini.google.com');
  const store = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both', readAntigravity: agSpy(agAnswer()),
    gateApp: (run) => (open ? run() : Promise.reject(refuse)),
    fetchUsage: async () => { fetches += 1; return reading(); },
  });
  const r = await store.get();
  assert.equal(fetches, 0, 'nothing was fetched');
  assert.equal(r.ok, true);
  assert.equal(r.antigravity.ok, true);
  assert.equal(r.antigravity.models.session.percent, 14);
  assert.equal(r.app.ok, false);
  assert.equal(r.app.signedOut, false, 'a refusal is not a sign-out');
  assert.equal(r.app.error, refuse.message);

  // The user allows the site: the very next read (no force) fetches.
  open = true;
  const after = await store.get();
  assert.equal(fetches, 1);
  assert.equal(after.session.percent, 10);

  // A gate that throws at once is the same.
  const sync = GD.createUsageStore({
    getSource: async () => 'both', readAntigravity: agSpy(agAnswer()),
    gateApp: () => { throw refuse; }, fetchUsage: async () => reading(),
  });
  const s = await sync.get();
  assert.equal(s.antigravity.ok, true);
  assert.equal(s.app.error, refuse.message);
});

test('source antigravity never reaches the gate', async () => {
  let gates = 0;
  const GD = loadWith(null);
  const store = GD.createUsageStore({
    getSource: async () => 'antigravity', readAntigravity: agSpy(agAnswer()),
    gateApp: (run) => { gates += 1; return run(); }, fetchUsage: async () => { throw new Error('not expected'); },
  });
  assert.equal((await store.get(true)).ok, true);
  assert.equal(gates, 0);
});

// -- privacy --------------------------------------------------------------------------------

test('privacy: the Antigravity label (an e-mail) is in memory only, never in storage', async () => {
  const local = memoryLocal();
  const { store } = agStore('both', agAnswer({ label: OTHER_EMAIL }), { local });
  const r = await store.get(true);
  assert.equal(r.antigravity.label, OTHER_EMAIL, 'the reading names the account for display');
  await store.get(true);
  const dump = JSON.stringify(local.saved);
  // Round 4 added the held reading's key; the dump checks below cover it too.
  assert.deepEqual(Object.keys(local.saved).sort(), ['antigravityLastReading', 'antigravityUsageHistory', 'geminiUsageAccount', 'geminiUsageHistory']);
  assert.ok(Object.keys(local.saved.antigravityLastReading).every((k) => ['fetchedAt', 'accountId', 'plan', 'models', 'other'].includes(k)),
    'the held reading has no label field');
  assert.ok(dump.includes(AG_ACCOUNT), 'the opaque id is what is stored');
  assert.ok(!dump.includes(OTHER_EMAIL) && !dump.includes(EMAIL), 'no e-mail anywhere in storage.local');
  assert.ok(!dump.includes('example.org'));
  // Round 4: the plan name is kept in the held reading (SPEC-4 lists it), and nowhere else.
  assert.ok(!JSON.stringify(Object.assign({}, local.saved, { antigravityLastReading: null })).includes('Google AI Pro'),
    'the plan name is stored only in the held reading');

  // A server that sends the e-mail where an account id belongs does not get it stored either.
  const bad = memoryLocal();
  const leaky = agStore('antigravity', agAnswer({ account: OTHER_EMAIL }), { local: bad });
  await leaky.store.get(true);
  assert.ok(!JSON.stringify(bad.saved).includes('example.org'));
  assert.deepEqual(Object.keys(bad.saved.antigravityUsageHistory.accounts), ['unknown']);
});

test('privacy: no error text of the Antigravity leg carries the label', async () => {
  const messages = [];
  for (const answer of [NOT_CONNECTED(), TIMED_OUT(), { state: 'unreadable', error: 'rejected the local token', label: EMAIL }, { state: 'not_running', label: EMAIL }]) {
    const { store } = agStore('antigravity', answer);
    const r = await store.get();
    messages.push(r.error || '', r.antigravity.error || '');
  }
  for (const m of messages) assert.ok(!m.includes('example.org'), m);
});

// ---- review round 3 -------------------------------------------------------------------------

// The sampler's tick: a forced read marked as the background's.
const tick = (store) => store.get(true, { background: true });

test('both, app signed out, Antigravity fine: the sampler does not read the app at full rate', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadWith(null);
  let appCalls = 0;
  const spy = agSpy(agAnswer());
  const store = GD.createUsageStore({
    refreshMinutes: 5, pendingRetryMs: 0, getSource: async () => 'both', readAntigravity: spy,
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error(GD.SIGNED_OUT)); },
  });
  let last;
  for (let i = 0; i < 24; i++) {          // two hours of a 5-minute clock
    last = await tick(store);
    clock += 5 * 60000;
  }
  assert.equal(appCalls, 5, 'the sampler\'s own steps: read, skip 1, read, skip 2, read, skip 4, ...');
  assert.equal(spy.calls.length, 24, 'Antigravity is still read on every tick');
  assert.equal(last.ok, true, 'and its numbers are still the answer');
  assert.equal(last.app.signedOut, true);

  // Control: the same store without the background mark reads the app every time.
  appCalls = 0;
  const plain = GD.createUsageStore({
    refreshMinutes: 5, pendingRetryMs: 0, getSource: async () => 'both', readAntigravity: agSpy(agAnswer()),
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error(GD.SIGNED_OUT)); },
  });
  for (let i = 0; i < 24; i++) { await plain.get(true); clock += 5 * 60000; }
  assert.equal(appCalls, 24, 'positive control: nothing else paces it');
});

test('both: any other read ends the pacing, as the sampler\'s wake does; signing in ends it too', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadWith(null);
  let appCalls = 0, signedIn = false;
  const store = GD.createUsageStore({
    refreshMinutes: 5, pendingRetryMs: 0, getSource: async () => 'both', readAntigravity: agSpy(agAnswer()),
    fetchUsage: () => { appCalls += 1; return signedIn ? Promise.resolve(reading()) : Promise.reject(new Error(GD.SIGNED_OUT)); },
  });
  await tick(store); clock += 5 * 60000;           // read 1
  await tick(store); clock += 5 * 60000;           // skipped (gap 1)
  assert.equal(appCalls, 1);
  await store.get(true);                            // Options' Re-check: a real read, ends the pacing
  assert.equal(appCalls, 2);
  clock += 5 * 60000;
  await tick(store);                                // paced again from scratch: reads
  assert.equal(appCalls, 3);
  clock += 5 * 60000;
  await tick(store);                                // gap 1 again, so skipped
  assert.equal(appCalls, 3);
  signedIn = true;
  clock += 5 * 60000;
  const r = await tick(store);                      // the next due tick reads, finds a session, clears
  assert.equal(appCalls, 4);
  assert.equal(r.app.ok, true);
  clock += 5 * 60000;
  await tick(store);
  assert.equal(appCalls, 5, 'back at the full rate');
});

test('both: the pacing survives a restart of the background (an MV3 worker is evicted between ticks)', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadWith(null);
  const local = memoryLocal();
  let appCalls = 0;
  const make = () => GD.createUsageStore({
    refreshMinutes: 5, pendingRetryMs: 0, local, getSource: async () => 'both', readAntigravity: agSpy(agAnswer()),
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error(GD.SIGNED_OUT)); },
  });
  await tick(make());                                // read, gap 1
  clock += 5 * 60000;
  await tick(make());                                // a new worker: still skipped
  assert.equal(appCalls, 1);
  assert.deepEqual(Object.keys(local.saved).filter((k) => k === 'geminiAppBackoff'), ['geminiAppBackoff']);
  assert.deepEqual(Object.keys(local.saved.geminiAppBackoff).sort(), ['gap', 'until'], 'numbers only');
  clock += 5 * 60000;
  await tick(make());
  assert.equal(appCalls, 2);
  const s = make();
  await s.get(true);
  s.clearHistory();
  assert.equal(local.saved.geminiAppBackoff, undefined, 'Reset to Defaults clears it too');
});

test('the app alone is not paced here: the sampler\'s own back-off handles it', async (t) => {
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const GD = loadWith(null);
  let appCalls = 0;
  const store = GD.createUsageStore({
    refreshMinutes: 5, getSource: async () => 'app',
    fetchUsage: () => { appCalls += 1; return Promise.reject(new Error(GD.SIGNED_OUT)); },
  });
  for (let i = 0; i < 6; i++) { const r = await tick(store); clock += 5 * 60000; assert.equal(r.signedOut, true); }
  assert.equal(appCalls, 6);
});

// A promise that is settled by hand, with a timer-free wait for it.
const hand = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };

test('both, popup read: a stalled app leg does not hold back Antigravity\'s numbers', async () => {
  const GD = loadWith(null);
  const app = hand();
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, softDeadlineMs: 20, getSource: async () => 'both',
    fetchUsage: () => app.p, readAntigravity: agSpy(agAnswer()),
  });
  const t0 = Date.now();
  const r = await store.get();
  assert.ok(Date.now() - t0 < 1000, 'answered after the soft deadline, not after the stall');
  assert.equal(r.ok, true);
  assert.equal(r.antigravity.ok, true);
  assert.equal(r.antigravity.models.session.percent, 14);
  assert.equal(r.app.ok, false);
  assert.equal(r.app.pending, true, 'the app leg is reported as still reading, not failed');
  assert.equal(r.app.error, null);
  assert.equal(r.signedOut, false);
  app.resolve(reading());
  const later = await store.get();
  assert.equal(later.app.ok, true, 'the read finished into the cache');
  assert.ok(!later.app.pending);
  assert.equal(later.session.percent, 10);
});

test('both, popup read: a server that never answers does not hold back the app\'s numbers', async () => {
  const GD = loadWith(null);
  const server = hand();
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, softDeadlineMs: 20, getSource: async () => 'both',
    fetchUsage: async () => reading(), readAntigravity: () => server.p,
  });
  const r = await store.get();
  assert.equal(r.ok, true);
  assert.equal(r.session.percent, 10, 'the app\'s numbers are there');
  assert.equal(r.antigravity.state, 'pending');
  assert.equal(r.antigravity.ok, false);
  server.resolve(agAnswer());
  await flush();
  assert.equal((await store.get()).antigravity.ok, true);
});

test('both, forced read (Options\' Re-check, the sampler) still waits for both legs', async () => {
  const GD = loadWith(null);
  const app = hand();
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, softDeadlineMs: 20, getSource: async () => 'both',
    fetchUsage: () => app.p, readAntigravity: agSpy(agAnswer()),
  });
  const p = store.get(true);
  let done = false;
  p.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(done, false, 'no soft deadline for a forced read: the user asked for the real answer');
  app.resolve(reading());
  const r = await p;
  assert.equal(r.app.ok, true);
  assert.equal(r.antigravity.ok, true);
});

test('both, popup read: a leg that answers within the soft deadline is not reported pending', async () => {
  const GD = loadWith(null);
  const app = hand();
  const store = GD.createUsageStore({
    refreshMinutes: 60, pendingRetryMs: 0, softDeadlineMs: 500, getSource: async () => 'both',
    fetchUsage: () => app.p, readAntigravity: agSpy(agAnswer()),
  });
  const p = store.get();
  setTimeout(() => app.resolve(reading()), 30);
  const r = await p;
  assert.equal(r.app.ok, true);
  assert.ok(!r.app.pending);
});

test('Antigravity ok, then signed out, then not running: no numbers are left from before the sign-out', async () => {
  const { store } = agStore('antigravity', [
    agAnswer(), { state: 'signed_out' }, { state: 'not_running', error: 'Antigravity is not running' },
  ], { refreshMinutes: 1 });
  assert.equal((await store.get()).antigravity.ok, true);
  const out = await store.get(true);
  assert.equal(out.antigravity.state, 'signed_out');
  assert.equal(out.antigravity.ok, false);
  const gone = await store.get(true);
  assert.equal(gone.antigravity.state, 'not_running');
  assert.equal(gone.antigravity.ok, false, 'numbers of an account Antigravity has left must not come back');
  assert.equal(gone.antigravity.models.session, null);
  assert.equal(gone.ok, false);
});

test('the server\'s answers at a five-minute cadence, as the fixed server gives them, are recorded every time', async (t) => {
  // The server now answers each ask from the refresh it triggered: ok, not stale, current numbers.
  let clock = Date.parse('2030-01-03T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const local = memoryLocal();
  const answers = [14, 16, 18, 20, 22].map((n) => agAnswer({
    models: { session: agWin(n, AG_FIVE_RESET, 18000), weekly: agWin(40, AG_WEEK_RESET, 604800) } }));
  const store = loadWith(null).createUsageStore({
    refreshMinutes: 5, local, getSource: async () => 'antigravity', readAntigravity: agSpy(answers),
  });
  const history = [];
  for (let i = 0; i < 5; i++) {
    const r = await tick(store);
    assert.equal(r.stale, false);
    history.push(r.antigravity.models.history.length);
    clock += 5 * 60000;
  }
  assert.deepEqual(history, [1, 2, 3, 4, 5]);
});

test('the Gemini data file has the exports round 2 added, and is ASCII only', () => {
  const GD = loadModule();
  assert.deepEqual([...GD.SOURCES], ['app', 'antigravity', 'both']);
  assert.equal(GD.normalizeSource('both'), 'both');
  assert.equal(GD.normalizeSource('x'), 'both');
  assert.equal(GD.parseAntigravity(null).state, 'unreadable');
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[^\x00-\x7f]/.test(SRC));
});

// ---- round 4: hold the last reading while Antigravity cannot be read ---------------------------
//
// SPEC-4: in the states not_running / unreadable / no_server / server_no_answer / pending the leg
// keeps the last good reading (`held`, `asOf`), persisted under `antigravityLastReading` (numbers,
// opaque account id and plan name, never the label). signed_out and not_installed hold nothing.

const T0 = Date.parse('2030-01-03T00:00:00Z');   // before AG_FIVE_RESET (04:00) and AG_WEEK_RESET
const holdStore = (t, answers, over = {}) => {
  const clock = { now: T0 };
  t.mock.method(Date, 'now', () => clock.now);
  const spy = agSpy(answers);
  const GD = loadWith(null);
  const store = GD.createUsageStore(Object.assign({
    refreshMinutes: 1, pendingRetryMs: 0, getSource: async () => 'antigravity', readAntigravity: spy,
  }, over));
  return { clock, store, spy, GD };
};
const NOT_RUNNING_ANSWER = { state: 'not_running', error: 'Antigravity is not running' };

test('held: a failed read keeps the last numbers with held, asOf and the live state; a good read is not held', async (t) => {
  const { clock, store } = holdStore(t, [agAnswer(), NOT_RUNNING_ANSWER]);
  const good = (await store.get()).antigravity;
  assert.equal(good.held, false);
  assert.equal(good.asOf, null);
  clock.now += 10 * 60000;
  const late = (await store.get(true)).antigravity;
  assert.equal(late.held, true);
  assert.equal(late.asOf, T0, 'the time of the reading, not of the failed read');
  assert.equal(late.state, 'not_running');
  assert.equal(late.error, 'Antigravity is not running');
  assert.equal(late.ok, true, 'it has meters');
  assert.equal(late.models.session.percent, 14);
  assert.equal(late.other.session.percent, 77.5);
  assert.equal(late.plan, 'Google AI Pro');
});

test('held: every holding state keeps the numbers, and a failed ask counts too (no_server, server_no_answer)', async (t) => {
  for (const [state, answer] of [
    ['not_running', NOT_RUNNING_ANSWER],
    ['unreadable', { state: 'unreadable', error: 'Antigravity\'s local service is not answering' }],
    ['no_server', NOT_CONNECTED()],
    ['server_no_answer', TIMED_OUT()],
    ['pending', { state: 'pending' }],
  ]) {
    const { store } = holdStore(t, [agAnswer(), answer]);
    await store.get();
    const leg = (await store.get(true)).antigravity;
    assert.equal(leg.state, state);
    assert.equal(leg.held, true, state);
    assert.equal(leg.models.weekly.percent, 40, state);
  }
});

test('held: not_installed and signed_out hold nothing, and a sign-out forgets the stored reading', async (t) => {
  const local = memoryLocal();
  const a = holdStore(t, [agAnswer(), { state: 'not_installed', error: 'Antigravity is not installed' }], { local });
  await a.store.get();
  const gone = (await a.store.get(true)).antigravity;
  assert.equal(gone.state, 'not_installed');
  assert.equal(gone.held, false);
  assert.equal(gone.ok, false);
  assert.equal(gone.models.session, null);

  const b = holdStore(t, [agAnswer(), { state: 'signed_out' }, NOT_RUNNING_ANSWER], { local: memoryLocal() });
  await b.store.get();
  assert.ok((await b.store.get(true)).antigravity.state === 'signed_out');
  const after = (await b.store.get(true)).antigravity;
  assert.equal(after.held, false, 'nothing is held after a sign-out');
  assert.equal(after.ok, false);
});

test('held: the reading is stored (numbers, id, plan, no label), survives a restart, and a good read replaces it', async (t) => {
  const local = memoryLocal();
  const first = holdStore(t, [agAnswer({ label: OTHER_EMAIL })], { local });
  await first.store.get();
  const kept = local.saved.antigravityLastReading;
  assert.deepEqual(Object.keys(kept).sort(), ['accountId', 'fetchedAt', 'models', 'other', 'plan']);
  assert.equal(kept.fetchedAt, T0);
  assert.equal(kept.accountId, AG_ACCOUNT);
  assert.equal(kept.plan, 'Google AI Pro');
  assert.deepEqual(kept.models.session, { percent: 14, resetsAt: AG_FIVE_RESET, windowSeconds: 18000 });
  assert.deepEqual(kept.other.session, { percent: 77.5, resetsAt: null, windowSeconds: 18000 });
  assert.ok(!JSON.stringify(kept).includes('example.org'), 'no label');

  // A new background (an MV3 worker cold start): the server is not running, the card still has numbers.
  const second = holdStore(t, [NOT_RUNNING_ANSWER], { local });
  second.clock.now = T0 + 3600e3;
  const leg = (await second.store.get()).antigravity;
  assert.equal(leg.held, true);
  assert.equal(leg.asOf, T0);
  assert.equal(leg.models.session.percent, 14);
  assert.equal(leg.label, null, 'the label was never stored');

  // Another account's good read replaces it, and its numbers are what is held afterwards.
  const other = holdStore(t, [agAnswer({ account: AG_ACCOUNT_B, models: { session: agWin(3, AG_FIVE_RESET, 18000), weekly: null } }), NOT_RUNNING_ANSWER], { local });
  await other.store.get();
  assert.equal(local.saved.antigravityLastReading.accountId, AG_ACCOUNT_B);
  const held = (await other.store.get(true)).antigravity;
  assert.equal(held.accountId, AG_ACCOUNT_B);
  assert.equal(held.models.session.percent, 3);
});

test('held: a reading older than 7 days (or from the future) is not shown', async (t) => {
  const local = memoryLocal();
  const a = holdStore(t, [agAnswer()], { local });
  await a.store.get();
  const stale = holdStore(t, [NOT_RUNNING_ANSWER], { local });
  stale.clock.now = T0 + 7 * 86400e3 + 1;
  const old = (await stale.store.get()).antigravity;
  assert.equal(old.held, false);
  assert.equal(old.ok, false);
  const edge = holdStore(t, [NOT_RUNNING_ANSWER], { local });
  edge.clock.now = T0 + 7 * 86400e3;
  assert.equal((await edge.store.get()).antigravity.held, true, 'exactly 7 days is still shown');
  const early = holdStore(t, [NOT_RUNNING_ANSWER], { local });
  early.clock.now = T0 - 3600e3;
  assert.equal((await early.store.get()).antigravity.held, false, 'a clock that moved back shows nothing');
});

test('held: a window whose reset time has passed is shown as reset; one with no reset time keeps its numbers', async (t) => {
  const { clock, store } = holdStore(t, [agAnswer(), NOT_RUNNING_ANSWER]);
  await store.get();
  clock.now = Date.parse(AG_FIVE_RESET) + 60000;       // 5-hour window over, weekly not
  const leg = (await store.get(true)).antigravity;
  assert.deepEqual(leg.models.session, { percent: 0, resetsAt: null, windowSeconds: 18000, windowName: '5-hour', reset: true });
  assert.equal(leg.models.weekly.percent, 40);
  assert.equal(leg.models.weekly.reset, undefined);
  assert.equal(leg.other.session.percent, 77.5, 'no reset time: the numbers stay');
  assert.equal(leg.other.session.reset, undefined);
  // The failure memory replays the answer, but it is rebuilt: time passing resets the weekly one too.
  clock.now = Date.parse(AG_WEEK_RESET) + 1000;
  const replay = (await store.get()).antigravity;
  assert.equal(replay.models.weekly.reset, true);
  assert.equal(replay.models.weekly.percent, 0);
});

test('held: it records no history sample, and the chart keeps the lines it already has', async (t) => {
  const local = memoryLocal();
  const { clock, store } = holdStore(t, [agAnswer(), NOT_RUNNING_ANSWER, NOT_RUNNING_ANSWER], { local });
  const first = (await store.get()).antigravity;
  assert.equal(first.models.history.length, 1);
  const before = JSON.stringify(local.saved.antigravityUsageHistory);
  clock.now += 5 * 60000;
  const held = (await store.get(true)).antigravity;
  clock.now += 5 * 60000;
  await store.get(true);
  assert.equal(held.models.history.length, 1, 'the samples it had');
  assert.deepEqual(held.models.sessionWindow, first.models.sessionWindow);
  assert.equal(JSON.stringify(local.saved.antigravityUsageHistory), before, 'nothing recorded');
});

test('held: the server\'s own stale reading is held with the time it read them, and stores nothing new', async (t) => {
  const local = memoryLocal();
  const { store } = holdStore(t, agAnswer({ stale: true, at: T0 - 600e3, error: 'could not refresh' }), { local });
  const leg = (await store.get()).antigravity;
  assert.equal(leg.state, 'ok');
  assert.equal(leg.held, true);
  assert.equal(leg.asOf, T0 - 600e3);
  assert.equal(local.saved.antigravityLastReading, undefined, 'an old reading is not stored as the last good one');
  // An `at` from the future is not trusted: the time of this read stands in.
  const odd = holdStore(t, agAnswer({ stale: true, at: T0 + 9e6 }));
  assert.equal((await odd.store.get()).antigravity.asOf, T0);
});

test('held: a server-stale ok answer retries after the failure wait, not after the full refresh interval', async (t) => {
  const { clock, store, spy } = holdStore(t, [
    agAnswer({ stale: true, at: T0 - 300e3, error: 'could not refresh' }),
    agAnswer({ stale: false, models: { session: agWin(22, AG_FIVE_RESET, 18000), weekly: agWin(41, AG_WEEK_RESET, 604800) } }),
  ], { refreshMinutes: 30 });
  const first = (await store.get()).antigravity;
  assert.equal(first.held, true);
  assert.equal(spy.calls.length, 1);
  // Within the 60 s failure wait, the popup does not hammer the server.
  clock.now += 30e3;
  assert.equal((await store.get()).antigravity.held, true);
  assert.equal(spy.calls.length, 1);
  // After 60 s (long before the 30-minute refresh rate), it retries and picks up the fresh reading.
  clock.now += 35e3;
  const recovered = (await store.get()).antigravity;
  assert.equal(spy.calls.length, 2);
  assert.equal(recovered.held, false);
  assert.equal(recovered.stale, false);
  assert.equal(recovered.models.session.percent, 22);
});

test('held: a server-kept stale reading with a live failure state (not_running) is held even without agLast', async (t) => {
  const local = memoryLocal();
  const { clock, store, spy } = holdStore(t, [
    agAnswer({ state: 'not_running', stale: true, at: T0 - 120e3, error: 'Antigravity is not running' }),
    agAnswer({ stale: false }),
  ], { local, refreshMinutes: 30 });
  const leg = (await store.get()).antigravity;
  assert.equal(leg.state, 'not_running');
  assert.equal(leg.held, true);
  assert.equal(leg.ok, true);
  assert.equal(leg.asOf, T0 - 120e3);
  assert.equal(leg.models.session.percent, 14);
  assert.equal(local.saved.antigravityLastReading, undefined, 'a server-stale reading is not stored');
  // Retries after the failure wait (60 s), not 30 min.
  clock.now += 65e3;
  const fresh = (await store.get()).antigravity;
  assert.equal(spy.calls.length, 2);
  assert.equal(fresh.state, 'ok');
  assert.equal(fresh.held, false);
});

test('held: a stored reading that is not one is ignored, and clearHistory removes the key', async (t) => {
  for (const junk of [null, 'x', 5, {}, { fetchedAt: 'now', models: {} },
    { fetchedAt: T0, models: { session: { percent: 'a' } }, other: {} }]) {
    const local = memoryLocal();
    local.saved.antigravityLastReading = junk;
    const { store } = holdStore(t, [NOT_RUNNING_ANSWER], { local });
    assert.equal((await store.get()).antigravity.held, false, JSON.stringify(junk));
  }
  const local = memoryLocal();
  const { store } = holdStore(t, [agAnswer()], { local });
  await store.get();
  assert.ok(local.saved.antigravityLastReading);
  store.clearHistory();
  await flush();
  assert.equal(local.saved.antigravityLastReading, undefined);
});

test('held: both sources, Antigravity not installed: no numbers, and not a sign-out for the sampler', async (t) => {
  const GD = loadWith(null);
  const store = GD.createUsageStore({
    refreshMinutes: 60, getSource: async () => 'both',
    fetchUsage: async () => ({ ok: false, error: GD.SIGNED_OUT, signedOut: true, fetchedAt: Date.now() }),
    readAntigravity: agSpy({ state: 'not_installed', error: 'Antigravity is not installed' }),
  });
  const r = await store.get(true);
  assert.equal(r.antigravity.state, 'not_installed');
  assert.equal(r.antigravity.ok, false);
  assert.equal(r.signedOut, false, 'not_installed is never "signed out"');
});

test('parseAntigravity: not_installed is a server state of its own, and `at` is read when it is a time', () => {
  const GD = loadModule();
  const p = GD.parseAntigravity({ state: 'not_installed', error: 'Antigravity is not installed' });
  assert.equal(p.state, 'not_installed');
  assert.equal(p.numbers, false);
  assert.equal(GD.parseAntigravity(agAnswer()).at, 1893456000000);
  assert.equal(GD.parseAntigravity(agAnswer({ at: 'soon' })).at, null);
});
