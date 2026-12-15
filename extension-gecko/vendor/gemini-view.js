/*
 * BrowserPlug: Google Gemini usage: VIEW layer
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Display helpers for the Usage tab card and the Options sign-in line. Loaded in the POPUP
 * and on the Options page; publishes `GeminiView`. The data half is gemini-data.js.
 *
 * No client row: the server names no Google client, so there is no bar, no row marker and
 * no copy text here. One text line (usageText) serves the Options line and the card.
 *
 * Source-aware (round 2): a reading carries `source` ('app' | 'antigravity' | 'both'). For
 * 'app', and for a reading with no `source`, every output is round 1's. For the others the
 * app leg is `usage.app` plus the top-level app fields, and the Antigravity leg is
 * `usage.antigravity`. cardModel decides everything the Usage card paints; the pane only
 * paints it.
 */
(function () {
  'use strict';

  // openai-view.js's formatter, copied for the reason given there: each view file is
  // loaded separately and any of them may be missing.
  function fmtLeft(ms) {
    if (!(ms > 0)) ms = 0;
    let s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); const ss = s % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(ss).padStart(2, '0')}s`;
    return `${ss}s`;
  }

  // "as of" for a held reading: HH:MM (local) when it is from today, else "14 Dec 23:31". Pure:
  // `now` is passed in, so the midnight edges are testable. Anything that is not a time is ''.
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function asOfText(at, now) {
    if (typeof at !== 'number' || !isFinite(at)) return '';
    const t = new Date(at);
    if (isNaN(t.getTime())) return '';
    const n = new Date(typeof now === 'number' && isFinite(now) ? now : Date.now());
    const pad = (v) => String(v).padStart(2, '0');
    const hhmm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
    const sameDay = t.getFullYear() === n.getFullYear() && t.getMonth() === n.getMonth()
      && t.getDate() === n.getDate();
    return sameDay ? hhmm : `${t.getDate()} ${MONTHS[t.getMonth()]} ${hhmm}`;
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const clampPct = (v) => clamp(Number(v) || 0, 0, 100);

  // "5-hour 12% · weekly 3% · resets in 2h 10m" for one reading's `session` and `weekly` (the
  // app's reading, or an Antigravity pool, which has the same two fields). The countdown is
  // the nearest reset (the 5-hour window's when there is one); a date that does not parse
  // prints nothing.
  function windowsText(usage) {
    if (!usage) return '';
    const parts = [];
    if (usage.session) parts.push(`${usage.session.windowName || '5-hour'} ${clampPct(usage.session.percent)}%`);
    if (usage.weekly) parts.push(`${usage.weekly.windowName || 'weekly'} ${clampPct(usage.weekly.percent)}%`);
    if (!parts.length) return '';
    const w = (usage.session && usage.session.resetsAt) ? usage.session : usage.weekly;
    const ms = w && w.resetsAt ? new Date(w.resetsAt) - Date.now() : NaN;
    if (!isNaN(ms)) parts.push(`resets in ${fmtLeft(ms)}`);
    return parts.join(' · ');
  }

  // The source a reading was made for. Anything else (no field, a reading from before round 2)
  // is the app.
  const sourceOf = (usage) => (usage && (usage.source === 'antigravity' || usage.source === 'both')
    ? usage.source : 'app');

  // The app leg as a round-1-shaped reading. With Antigravity on, the app's fields sit at the
  // top level only while it has numbers, and its flags in `usage.app`; the flags win.
  function appOf(usage) {
    if (sourceOf(usage) === 'app') return usage;
    return usage.app ? Object.assign({}, usage, usage.app) : null;
  }
  // Source Both read as source app (the app's fields merged with its flags), for the quiet case.
  const asApp = (usage) => Object.assign({}, appOf(usage) || usage, { source: 'app' });
  const antigravityOf = (usage) => (sourceOf(usage) !== 'app' && usage.antigravity) || null;
  const hasAppNumbers = (a) => !!(a && a.ok !== false && !a.noLimits && (a.session || a.weekly));

  // One text line for the Options line. Antigravity alone reads like the app does; with Both
  // each source is named, because two sets of "5-hour" figures need telling apart.
  function usageText(usage) {
    if (!usage) return '';
    const source = sourceOf(usage);
    if (source === 'app') return windowsText(usage);
    const ag = antigravityOf(usage);
    const agText = ag && ag.ok ? windowsText(ag.models) : '';
    if (source === 'antigravity') return agText;
    const a = appOf(usage);
    const appText = hasAppNumbers(a) ? windowsText(a) : '';
    return [appText && `Gemini app: ${appText}`, agText && `Antigravity: ${agText}`].filter(Boolean).join('; ');
  }

  // What to draw, or null: { shown, opts } for UsageChart.build. A slot flag is passed only for
  // a leg that has a window (the legend prints every flagged slot, even an empty one). Source
  // 'app' keeps round 1's call. Antigravity alone feeds the session and weekly slots from its
  // Gemini models. With Both the app keeps those two (named) and Antigravity rides the monthly
  // and completions slots, whose axis labels are told to read as a time and as a day. The chart
  // reads each sample under its slot's name, so the Antigravity samples are renamed. The legend
  // of Both is grouped ("Gemini ● 5-hour ● Weekly  Antigravity ● 5-hour ● Weekly"): the slots'
  // series order keeps each group contiguous, and a group with no enabled slot prints nothing.
  function chartPlan(usage) {
    if (!usage) return null;
    const source = sourceOf(usage);
    if (source === 'app') {
      if (!(usage.sessionWindow || (usage.weekly && usage.weeklyWindow))) return null;
      return { shown: usage, opts: { session: true, weekly: true } };
    }
    const ag = antigravityOf(usage);
    // Both, and Antigravity has nothing to draw and nothing to say: the app's own chart.
    if (source === 'both' && agQuiet(ag)) return chartPlan(asApp(usage));
    const m = ag && ag.ok ? ag.models : null;
    const agSession = !!(m && m.sessionWindow);
    const agWeekly = !!(m && m.weekly && m.weeklyWindow);
    if (source === 'antigravity') {
      if (!agSession && !agWeekly) return null;
      return {
        shown: {
          session: m.session, weekly: m.weekly, history: m.history, sessionWindow: m.sessionWindow,
          weeklyHistory: m.weeklyHistory, weeklyWindow: m.weeklyWindow,
        },
        opts: { session: agSession, weekly: agWeekly },
      };
    }
    const a = appOf(usage);
    const appOn = hasAppNumbers(a);
    const appSession = appOn && !!a.sessionWindow;
    const appWeekly = appOn && !!(a.weekly && a.weeklyWindow);
    if (!(appSession || appWeekly || agSession || agWeekly)) return null;
    const shown = Object.assign({}, appOn ? a : {});
    if (m) {
      shown.monthlyHistory = (m.history || []).map((h) => ({ t: h.t, monthly: h.session }));
      shown.monthlyWindow = m.sessionWindow;
      shown.completionsHistory = (m.weeklyHistory || []).map((h) => ({ t: h.t, completions: h.weekly }));
      shown.completionsWindow = m.weeklyWindow;
    }
    return {
      shown,
      opts: {
        session: appSession, weekly: appWeekly,
        sessionLabel: '5-hour', sessionGroup: 'Gemini', weeklyLabel: 'Weekly', weeklyGroup: 'Gemini',
        monthly: agSession, monthlyLabel: '5-hour', monthlyAxis: 'time', monthlyGroup: 'Antigravity',
        completions: agWeekly, completionsLabel: 'Weekly', completionsAxis: 'day', completionsGroup: 'Antigravity',
      },
    };
  }

  // The chart (usage-chart.js draws it): up to four lines, each on its own axis. Null when no
  // window is known yet, or there is no chart module.
  function buildUsageChart(usage) {
    const UC = globalThis.UsageChart;
    if (!UC) return null;
    const plan = chartPlan(usage);
    return plan ? UC.build(plan.shown, plan.opts) : null;
  }

  // A signed-in account with no usage page (Workspace): the card's pill and its note.
  function noLimitsText() {
    return {
      pill: 'no limits',
      note: 'None of the Google accounts signed in to this browser has Gemini usage limits to show '
        + '(Workspace accounts have no usage page).',
    };
  }

  // The app leg's sign-in line: round 1's authState, for a round-1-shaped reading.
  function appAuth(data, failure) {
    const reason = String((data && data.error) || failure || '');
    // No answer at all within the store's timeout: a stuck browser connection, not a
    // sign-in problem (the popup's Usage pane explains it the same way).
    if (data && data.stalled) {
      return {
        tone: 'bad', signIn: false,
        text: 'gemini.google.com is not answering BrowserPlug.',
        help: `${reason}. If gemini.google.com opens normally in a tab, the browser is holding a stuck connection `
          + 'for BrowserPlug\'s requests; restart the browser to clear it. Until then the popup '
          + (data.ok ? 'keeps showing the last numbers it got.' : 'shows no Gemini usage.'),
      };
    }
    // The popup's read did not wait for this leg (the other one answered first): not a failure.
    if (data && data.pending && !data.ok) {
      return {
        tone: 'warn', signIn: false,
        text: 'Reading gemini.google.com\u2026',
        help: 'gemini.google.com has not answered yet. Re-check in a few seconds.',
      };
    }
    if (data && data.ok) {
      if (data.stale) {
        return {
          tone: 'warn', signIn: true,
          text: 'Signed in to gemini.google.com, but the last refresh failed.',
          help: `gemini.google.com did not answer the latest usage read (${reason}). The popup keeps showing the `
            + 'last numbers it got until a refresh succeeds.',
        };
      }
      // With several Google accounts the user has to see which one is read.
      const who = [data.plan ? `${data.plan} plan` : '', data.accountEmail || ''].filter(Boolean).join(', ');
      const text = `Signed in to gemini.google.com in this browser${who ? ` (${who})` : ''}`;
      if (data.noLimits) {
        return { tone: 'ok', signIn: false, text, help: noLimitsText().note };
      }
      return {
        tone: 'ok', signIn: false, text,
        help: 'Your Gemini usage is readable, so the settings below apply. Right now: '
          + `${windowsText(data)}. They are the limits gemini.google.com/usage shows for the account named above.`,
      };
    }
    if (data && data.signedOut) {
      return {
        tone: 'warn', signIn: true,
        text: 'Not signed in to gemini.google.com in this browser.',
        help: 'Gemini usage can only be read with a Google session. Until you sign in, the Usage tab draws no '
          + 'Gemini card. Sign in to gemini.google.com in THIS browser, then Re-check.',
      };
    }
    return {
      tone: 'bad', signIn: true,
      text: 'Could not read your Gemini usage.',
      help: `The usage read from gemini.google.com failed${reason ? ` (${reason})` : ''}. While it keeps failing, the `
        + 'Usage tab draws no usable Gemini card; the rest of BrowserPlug is unaffected.',
    };
  }

  // ---- the Antigravity leg ------------------------------------------------------------

  const NOT_RUNNING_TEXT = 'Antigravity is not running on the computer BrowserPlug\'s server runs on.';
  const NOT_INSTALLED_TEXT = 'Antigravity is not installed on the computer BrowserPlug\'s server runs on.';
  const STALE_TAIL = 'these numbers are the previous reading.';
  // The server's text for a local service that takes the connection and never answers.
  const NOT_ANSWERING = 'Antigravity\'s local service is not answering';
  // Leg states in which the store keeps the last reading on show (gemini-data.js HOLD_STATES), and
  // `not_installed`: with none held, source Both draws the card as if it were the app alone.
  const QUIET_STATES = ['not_installed', 'not_running', 'unreadable', 'no_server', 'server_no_answer', 'pending'];
  const agQuiet = (ag) => !!ag && !ag.ok && QUIET_STATES.includes(ag.state);

  // Why Antigravity has nothing (new) to show, one sentence per state; '' while it reads fine.
  // `reason` is the store's error text. The sentence names the state, not the numbers: the
  // caller adds whether the last numbers are still shown.
  function agStateText(ag) {
    const reason = ag.error ? ` (${ag.error})` : '';
    switch (ag.state) {
      case 'not_installed': return NOT_INSTALLED_TEXT;
      case 'not_running': return NOT_RUNNING_TEXT;
      case 'signed_out': return 'Antigravity is running, but nobody is signed in to it.';
      case 'unreadable':
        return ag.error === NOT_ANSWERING ? `${NOT_ANSWERING}.` : `Antigravity's usage could not be read${reason}.`;
      case 'pending': return 'Reading Antigravity…';
      case 'no_server': return 'Antigravity is read by the BrowserPlug server, and this browser is not connected to it.';
      case 'server_no_answer': return 'The BrowserPlug server did not answer. It may be older than this extension: '
        + 'update and restart it.';
      default: return '';
    }
  }

  // ---- the card (Usage tab) ------------------------------------------------------------
  //
  // cardModel(usage) is everything usage-pane.js paints for the Google Gemini card, as plain
  // data, so the pane holds no rule about which meters or notes to show:
  //   { source: 'app'|'antigravity'|'both',
  //     hidden: bool,                      // draw no card at all (the app alone, signed out)
  //     pill: { tone: 'granted'|'unknown'|'denied', text } | null,
  //     sections: [{ key: 'app'|'antigravity-models'|'antigravity-other'|'antigravity',
  //                  heading: string|null,  // null while the app is the only source
  //                  meters: [{ label, percent, window, slot }],
  //                  notes: [{ kind: 'info'|'stale'|'error', text, link: {label, href}|null }] }],
  //     signIn: bool,                      // some note carries the sign-in link
  //     chart: bool,                       // the pane appends GeminiView.buildUsageChart(usage)
  //     columns?: [column, column] }       // Both with numbers on both legs only, see columnsOf
  // The card names no account (Options does, through authState).
  // `window` is the store's window ({ percent, resetsAt, ... }); `slot` names the colour the
  // meter shares with its chart line ('session' | 'weekly' | 'monthly' | 'completions'), null
  // for none. A `link` says "turn the one occurrence of `label` inside `text` into an anchor".

  const SIGN_IN_URL = 'https://gemini.google.com/';
  const SIGN_IN_LINK = { label: 'gemini.google.com', href: SIGN_IN_URL };
  const STALL_ADVICE = 'If gemini.google.com opens normally in a tab, the browser is holding a stuck '
    + 'connection for BrowserPlug\'s requests; restart the browser to clear it.';
  const HEADINGS = {
    app: 'Gemini app',
    models: 'Antigravity · Gemini models',
    other: 'Antigravity · Claude and GPT models',
    antigravity: 'Antigravity',
  };

  const noteOf = (kind, text, link) => ({ kind, text, link: link || null });
  const meterOf = (label, w, slot) => ({ label, percent: w.percent, window: w, slot });
  const pillOf = (tone, text) => ({ tone, text });

  // A held leg (see gemini-data.js heldLeg): the last reading, shown dimmed. Its heading carries
  // "as of 23:31"; the tooltip says why in one sentence; no note line is added.
  // `short`: a column heading, 148 px wide at the popup's width. "as of 14 Dec 23:31" does not fit
  // there on one line (the two columns would stop lining up), so a reading from another day drops
  // "as of" in a column; the tooltip keeps the full sentence.
  function heldHeading(base, ag, now, short) {
    const at = asOfText(ag.asOf, now);
    if (!at) return base;
    return short && at.length > 5 ? `${base} \u00b7 ${at}` : `${base} \u00b7 as of ${at}`;
  }
  function heldTitle(ag, now) {
    const at = asOfText(ag.asOf, now);
    const why = ag.state === 'ok'
      ? `Antigravity did not answer the latest read${ag.error ? ` (${ag.error})` : ''}.`
      : (agStateText(ag) || 'Antigravity cannot be read right now.');
    return `${why}${at ? ` Showing the reading from ${at}.` : ''}`;
  }

  // The two meters of one pool (5-hour, then week), each only when its window is known.
  function metersOf(pair, slots) {
    const out = [];
    if (pair && pair.session) out.push(meterOf('5-hour', pair.session, slots[0]));
    if (pair && pair.weekly) out.push(meterOf('Week', pair.weekly, slots[1]));
    return out;
  }

  // The app leg: its section and its pill, from a round-1-shaped reading `a`. `heading` is null
  // while the app is the only source. Round 1's card, state for state.
  function appPart(a, heading) {
    const section = { key: 'app', heading, meters: [], notes: [] };
    const staleNote = () => noteOf('stale', a.stalled
      ? `Last refresh: ${a.error}; ${STALE_TAIL} ${STALL_ADVICE}`
      : `Last refresh failed; ${STALE_TAIL}`);
    if (a.signedOut) {
      section.notes.push(noteOf('info',
        'Not signed in to gemini.google.com in this browser. Sign in there to see the app\'s limits here.',
        SIGN_IN_LINK));
      return { section, pill: pillOf('unknown', 'signed out'), numbers: false, plan: null };
    }
    if (a.pending && !a.ok) {
      section.notes.push(noteOf('info', 'Reading gemini.google.com\u2026'));
      return { section, pill: pillOf('unknown', 'waiting'), numbers: false, plan: null };
    }
    if (a.ok === false && a.stalled) {
      section.notes.push(noteOf('error', `${a.error}. ${STALL_ADVICE}`));
      return { section, pill: pillOf('denied', 'no answer'), numbers: false, plan: null };
    }
    if (a.ok === false) {
      section.notes.push(noteOf('error',
        `Usage unavailable: ${a.error || 'fetch failed'}. Sign in at gemini.google.com in this browser `
        + 'to see the 5-hour and weekly limits here.', SIGN_IN_LINK));
      return { section, pill: pillOf('denied', 'unavailable'), numbers: false, plan: null };
    }
    if (!hasAppNumbers(a)) {
      const t = noLimitsText(a);
      section.notes.push(noteOf('info', t.note));
      if (a.stale) section.notes.push(staleNote());
      return { section, pill: pillOf('unknown', t.pill), numbers: false, plan: null };
    }
    section.meters = metersOf(a, ['session', 'weekly']);
    if (a.stale) section.notes.push(staleNote());
    return {
      section, pill: pillOf('granted', a.plan ? String(a.plan) : 'signed in'), numbers: true,
      plan: a.plan ? String(a.plan) : null,
    };
  }

  // The Antigravity leg: its sections and its pill. `slots` colours the Gemini-models meters
  // (the chart's own, so a meter and its line read as one thing); the Claude and GPT pool has
  // no line and takes none. The state's note sits in the last section; a leg
  // with no numbers gets a section of its own to hold them.
  function antigravityPart(ag, slots, now) {
    const sections = [];
    const held = !!(ag.ok && ag.held);
    if (ag.ok) {
      const gemini = metersOf(ag.models, slots);
      const other = metersOf(ag.other, [null, null]);
      if (gemini.length) sections.push({ key: 'antigravity-models', heading: HEADINGS.models, meters: gemini, notes: [] });
      if (other.length) sections.push({ key: 'antigravity-other', heading: HEADINGS.other, meters: other, notes: [] });
    }
    if (!sections.length) sections.push({ key: 'antigravity', heading: HEADINGS.antigravity, meters: [], notes: [] });
    const host = sections[sections.length - 1];
    const state = agStateText(ag);
    if (held) {
      // The last reading, dimmed. The heading says when it is from; no note line.
      const title = heldTitle(ag, now);
      sections.forEach((sec, i) => {
        sec.dim = true;
        sec.title = title;
        if (i === 0) sec.heading = heldHeading(sec.heading, ag, now);
      });
    } else if (ag.ok) {
      // A live reading carrying no flag of its own: nothing to add.
    } else {
      host.notes.push(noteOf(ag.state === 'unreadable' || ag.state === 'no_server' || ag.state === 'server_no_answer'
        ? 'error' : 'info', state || 'Antigravity usage is not available.'));
    }
    let pill;
    if (ag.ok) pill = pillOf('granted', ag.plan ? String(ag.plan) : 'signed in');
    else {
      pill = {
        not_installed: pillOf('unknown', 'not installed'),
        not_running: pillOf('unknown', 'not running'),
        signed_out: pillOf('unknown', 'signed out'),
        pending: pillOf('unknown', 'waiting'),
        no_server: pillOf('denied', 'no server'),
        server_no_answer: pillOf('denied', 'no answer'),
      }[ag.state] || pillOf('denied', 'unavailable');
    }
    return { sections, pill, numbers: !!ag.ok, plan: ag.ok && ag.plan ? String(ag.plan) : null };
  }

  // One pill for two legs. Any numbers: granted, named after the app's plan, else Antigravity's.
  // None: the legs' own words when they agree, else a general one in the worse tone.
  function bothPill(parts) {
    if (parts.some((p) => p.numbers)) {
      const plan = parts.map((p) => p.plan).find(Boolean);
      return pillOf('granted', plan || 'signed in');
    }
    const [x, y] = parts.map((p) => p.pill);
    if (x.text === y.text) return x;
    const denied = x.tone === 'denied' || y.tone === 'denied';
    return pillOf(denied ? 'denied' : 'unknown', denied ? 'unavailable' : 'no data');
  }

  // ---- two columns (source Both, both legs with numbers) --------------------------------
  //
  // columns = [antigravityColumn, appColumn], left then right. A column:
  //   { key: 'antigravity'|'app', heading, rows: [row] }
  // A row is either
  //   { key: 'session'|'weekly', kind: 'meter', label, percent, window, slot, hot, text, title }
  // (the app: one bar) or
  //   { key, kind: 'split', label, text, title,
  //     halves: [top, bottom] }   // each { pool: 'models'|'other', percent: number|null,
  //                               //         window: W|null, slot, dim: bool, hot: bool }
  // (Antigravity: one bar cut in half, Gemini models on top, Claude and GPT models below).
  // `text` is the short right-hand figure ("14% · 0%"), `title` the full detail, one line per
  // pool. The bottom half has no chart line: it takes the top's `slot` with dim: true. An
  // unknown pool (null) has percent/window null, is never hot and prints a dash. A row whose
  // pools are both unknown is left out, as is a column left with no rows (then no `columns`).

  const DASH = '\u2013';
  const POOLS = [['models', 'Gemini models'], ['other', 'Claude and GPT models']];

  const pctText = (p) => `${Math.round(clampPct(p))}%`;
  // Hot is judged on the figure printed, so "80%" is never shown in a calm colour.
  const isHot = (p) => Math.round(clampPct(p)) >= 80;
  function usedText(name, w) {
    if (!w) return `${name}: no figure`;
    if (w.reset) return `${name} 0% used (the window has reset)`;
    const ms = w.resetsAt ? new Date(w.resetsAt) - Date.now() : NaN;
    return `${name} ${pctText(w.percent)} used${isNaN(ms) ? '' : `, resets in ${fmtLeft(ms)}`}`;
  }

  function appRow(key, label, w, slot) {
    return {
      key, kind: 'meter', label, percent: w.percent, window: w, slot, hot: isHot(w.percent),
      text: pctText(w.percent), title: usedText(label, w),
    };
  }

  function splitRow(key, label, top, bottom, slot) {
    const half = (pool, w, dim) => ({
      pool, percent: w ? w.percent : null, window: w || null, slot, dim, hot: !!w && isHot(w.percent),
    });
    return {
      key, kind: 'split', label,
      halves: [half(POOLS[0][0], top, false), half(POOLS[1][0], bottom, true)],
      text: [top, bottom].map((w) => (w ? pctText(w.percent) : DASH)).join(' \u00b7 '),
      title: [usedText(POOLS[0][1], top), usedText(POOLS[1][1], bottom)].join('\n'),
    };
  }

  // The columns for Both, or null when either leg has no numbers to draw.
  function columnsOf(a, ag, now) {
    if (!hasAppNumbers(a) || !ag.ok) return null;
    const agRows = [];
    const appRows = [];
    for (const [key, label, field, agSlot, appSlot] of [
      ['session', '5-hour', 'session', 'monthly', 'session'],
      ['weekly', 'Weekly', 'weekly', 'completions', 'weekly'],
    ]) {
      const top = (ag.models && ag.models[field]) || null;
      const bottom = (ag.other && ag.other[field]) || null;
      if (top || bottom) agRows.push(splitRow(key, label, top, bottom, agSlot));
      if (a[field]) appRows.push(appRow(key, label, a[field], appSlot));
    }
    if (!agRows.length || !appRows.length) return null;
    const held = !!ag.held;
    return [
      Object.assign({ key: 'antigravity', heading: held ? heldHeading('Antigravity', ag, now, true) : 'Antigravity', rows: agRows },
        held ? { dim: true, title: heldTitle(ag, now) } : {}),
      { key: 'app', heading: 'Gemini app', rows: appRows },
    ];
  }

  function cardModel(usage, now) {
    const finish = (source, pill, sections, chart) => ({
      source, hidden: false, pill, sections,
      signIn: sections.some((s) => s.notes.some((n) => n.link)),
      chart: !!chart,
    });
    if (!usage) {
      // No reading yet, so no source to name: round 1's wording.
      return finish('app', pillOf('unknown', 'waiting'), [{
        key: 'app', heading: null, meters: [],
        notes: [noteOf('info', 'Waiting for gemini.google.com… the first reading arrives with the next refresh.')],
      }], false);
    }
    let source = sourceOf(usage);
    // Both, but Antigravity has nothing to show and nothing held: drawn exactly as the app alone,
    // so nothing on the card mentions Antigravity. Options still tells the story.
    if (source === 'both' && agQuiet(antigravityOf(usage) || { ok: false, state: 'unreadable' }) && usage.antigravity) {
      usage = asApp(usage);
      source = 'app';
    }
    if (source === 'app') {
      // Signed out of the app alone: no card (the sign-in line on Options says so).
      if (usage.signedOut) return { source, hidden: true, pill: null, sections: [], signIn: false, chart: false };
      const p = appPart(usage, null);
      return finish(source, p.pill, [p.section], p.numbers && !!chartPlan(usage));
    }
    const ag = antigravityOf(usage) || {
      state: 'unreadable', ok: false, error: 'unexpected response', models: {}, other: {},
    };
    if (source === 'antigravity') {
      const p = antigravityPart(ag, ['session', 'weekly'], now);
      return finish(source, p.pill, p.sections, p.numbers && !!chartPlan(usage));
    }
    const a = appOf(usage) || { ok: false, error: 'unexpected response' };
    const appP = appPart(a, HEADINGS.app);
    const agP = antigravityPart(ag, ['monthly', 'completions'], now);
    const model = finish(source, bothPill([appP, agP]), [appP.section, ...agP.sections], !!chartPlan(usage));
    // The sections stay whole (their notes are still painted, below the columns);
    // the columns replace only their headings and meters.
    const columns = columnsOf(a, ag, now);
    if (columns) model.columns = columns;
    return model;
  }

  // ---- Options: the sign-in line ---------------------------------------------------------

  // One line for the Antigravity leg: { tone, text, help, signIn: false }. The browser has no
  // sign-in button for it: the server reads the Antigravity app on its own computer.
  function antigravityAuth(ag, source, now) {
    if (!ag) {
      return {
        tone: 'bad', signIn: false, text: 'Could not read Antigravity usage.',
        help: 'The extension got no Antigravity reading. Re-check; if it keeps failing, restart the browser.',
      };
    }
    const reason = ag.error ? ` (${ag.error})` : '';
    // A held reading is on the card (dimmed) until a read succeeds; its time is part of the story.
    const at = ag.ok && ag.held ? asOfText(ag.asOf, now) : '';
    const kept = ag.ok ? (at ? ` The card shows the numbers from ${at}.`
      : ' The popup keeps showing the last numbers it got until a read succeeds.') : '';
    const who = [ag.plan ? `${ag.plan} plan` : '', ag.label || ''].filter(Boolean).join(', ');
    if (ag.state === 'ok') {
      if (ag.stale) {
        const stuck = ag.error === NOT_ANSWERING;
        return {
          tone: 'warn', signIn: false,
          text: 'Antigravity is readable, but the last refresh failed.',
          help: `The BrowserPlug server could not refresh Antigravity's usage${reason}.`
            + `${stuck ? ' Restarting Antigravity usually fixes it.' : ''}`
            + `${kept || ' The popup keeps showing the last numbers it got until a refresh succeeds.'}`,
        };
      }
      const pools = [
        ['Gemini models', windowsText(ag.models)], ['Claude and GPT models', windowsText(ag.other)],
      ].filter((p) => p[1]).map((p) => `${p[0]} ${p[1]}`).join('; ');
      return {
        tone: 'ok', signIn: false,
        text: `Antigravity is running and signed in${who ? ` (${who})` : ''}`,
        help: 'Its usage is readable, so the settings below apply. Right now: '
          + `${pools}. The BrowserPlug server reads them from the Antigravity app on its own computer.`,
      };
    }
    switch (ag.state) {
      case 'not_installed':
        return {
          tone: 'warn', signIn: false, text: NOT_INSTALLED_TEXT,
          help: source === 'both'
            ? 'The card shows the Gemini app only.'
            : 'Install it there, then Re-check, or choose the Gemini app as the usage source.',
        };
      case 'not_running':
        return {
          tone: 'warn', signIn: false, text: 'Antigravity is not running.',
          help: 'The BrowserPlug server reads Antigravity on the computer it runs on, and found no running '
            + `Antigravity there. Start it, then Re-check.${kept}`,
        };
      case 'signed_out':
        return {
          tone: 'warn', signIn: false, text: 'Antigravity is not signed in.',
          help: 'Antigravity is running, but nobody is signed in to it. Sign in there, then Re-check.',
        };
      case 'pending':
        return {
          tone: 'warn', signIn: false, text: 'Reading Antigravity…',
          help: `The BrowserPlug server is reading Antigravity for the first time. Re-check in a few seconds.${kept}`,
        };
      case 'no_server':
        return {
          tone: 'bad', signIn: false, text: 'This browser is not connected to the BrowserPlug server.',
          help: 'Antigravity is read by the BrowserPlug server, not by the extension. Start the server '
            + `(or press Reconnect in the popup), then Re-check.${kept}`,
        };
      case 'server_no_answer':
        return {
          tone: 'bad', signIn: false, text: 'The BrowserPlug server did not answer.',
          help: `${ag.error || 'No answer'}. The server is probably older than this extension and does not know `
            + `the Antigravity read: update and restart it, then Re-check.${kept}`,
        };
      default: {
        const stuck = ag.error === NOT_ANSWERING;
        return {
          tone: 'bad', signIn: false, text: 'Could not read Antigravity usage.',
          help: `The BrowserPlug server could not read Antigravity${reason}. `
            + `${stuck ? 'Restarting Antigravity usually fixes it. ' : ''}While it keeps failing, the `
            + `${ag.ok ? 'card shows the last numbers it got' : 'Antigravity numbers are missing from the Usage tab'}; `
            + `the rest of BrowserPlug is unaffected.${ag.ok ? ` ${kept.trim()}` : ''}`,
        };
      }
    }
  }

  const TONE_RANK = { ok: 0, warn: 1, bad: 2 };

  // The sign-in line on Options ▸ Usage ▸ Google Gemini, from one forced read.
  // Pure, so options.js only paints it: { tone: 'ok'|'warn'|'bad', text, help, signIn }
  // where signIn says whether to offer the "Open gemini.google.com" button.
  // For source 'app', or a read that made no reading, that is all (round 1's object). With
  // Antigravity on it gains `legs: [{ key: 'app'|'antigravity', tone, text, help, signIn }]`,
  // one per selected source, app first, and Options paints one line per leg. The top-level
  // fields then mirror the worst leg (the first on a tie), and signIn is true only while the
  // app leg asks for it, so the button shows only when the app is on.
  function authState(data, failure, now) {
    const source = sourceOf(data);
    if (source === 'app') return appAuth(data, failure);
    const legs = [];
    if (source === 'both') {
      const a = appOf(data);
      legs.push(Object.assign({ key: 'app' }, appAuth(a || { ok: false, error: 'unexpected response' }, failure)));
    }
    legs.push(Object.assign({ key: 'antigravity' }, antigravityAuth(antigravityOf(data), source, now)));
    const worst = legs.reduce((w, l) => (TONE_RANK[l.tone] > TONE_RANK[w.tone] ? l : w), legs[0]);
    return {
      tone: worst.tone, text: worst.text, help: worst.help,
      signIn: legs.some((l) => l.signIn),
      legs,
    };
  }

  globalThis.GeminiView = {
    fmtLeft, usageText, buildUsageChart, authState, noLimitsText, cardModel, asOfText, SIGN_IN_URL,
  };
})();
