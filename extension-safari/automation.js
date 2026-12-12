/*
 * BrowserPlug Firefox Extension - Page automation helpers
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 *
 * Defines window.__browserplugAuto: a self-contained DOM-automation toolkit that
 * background.js injects into a tab/frame via browser.tabs.executeScript. It runs
 * in the content-script isolated world (Firefox Xray vision), which is enough to
 * read the page structure and drive reactive frameworks (the native value-setter
 * + dispatched input/change trick works from here).
 *
 * Every method returns a JSON-serializable object (or a Promise of one). Async
 * methods rely on Firefox resolving a Promise returned from executeScript.
 *
 * The object persists on `window` for the life of the document, so element refs
 * minted by snapshot() stay valid for later click()/fill() calls (until navigation).
 *
 * v2: single-shot waitCheck (background orchestrates waits so they survive
 * navigations), target/nth/within/enabled_only disambiguation, snapshot dedupe
 * + forms mode, pageState diagnostics, press/hover/scroll, fill handles <select>.
 * Gestures (tap, drag, swipe, pinch) send synthetic pointer, touch, mouse and drag events;
 * see the "gestures" section.
 *
 * Two later additions, both about not reporting a plausible falsehood:
 *   snapshot mode:"records" extracts repeated listing cards with every field
 *     scoped to ONE card, flags a card holding several live prices as ambiguous
 *     instead of picking, and refuses when no pattern is found with confidence;
 *   click resolves the toggle behind the target and reports its real
 *     post-settle state; a checkbox that did not move is ok:false, not a bare "ok".
 */
(function () {
  'use strict';
  if (window.__browserplugAuto && window.__browserplugAuto.__v === 2) return;

  const self = {};
  self.__v = 2;
  self.refs = {};               // ref id -> Element
  self.elRefs = new WeakMap();  // Element -> ref id
  self.refSeq = 0;

  // Stable per-DOCUMENT identity (Firefox 153+, Chromium since MV3), stamped onto every
  // result envelope so the background can tell "that element is gone" apart from "that
  // ref belonged to a document which no longer exists". frameId cannot answer this: ids
  // are REUSED, and a navigation swaps the document underneath the same frameId, so a
  // ref minted before the navigation and an element merely removed after it produce the
  // identical "not found". This toolkit dies with its document, so the value is captured
  // once at construction; re-injection into a live document hits the __v guard above and
  // keeps the original.
  //
  // null when the browser is too old, or the API is unreachable from this context. Every
  // consumer must read null as UNKNOWN and never as "the document changed"; a false
  // staleness claim would send an agent re-snapshotting a page that was fine.
  function documentIdOrNull() {
    try {
      const rt = (typeof browser !== 'undefined' && browser.runtime) ||
                 (typeof chrome !== 'undefined' && chrome.runtime) || null;
      if (!rt || typeof rt.getDocumentId !== 'function') return null;
      // Takes a WindowProxy or a frame element, NOT zero arguments; a no-arg call
      // throws "Incorrect argument types" (live-verified, Firefox 153).
      return rt.getDocumentId(window) || null;
    } catch (e) {
      return null;   // includes the documented throw for an already-unloaded frame
    }
  }
  self.docId = documentIdOrNull();

  // ---- shadow DOM ----------------------------------------------------------
  // querySelector*, closest, contains, parentElement and getElementById all stop at a
  // shadow root's edge, so a component library's buttons and inputs were invisible to
  // snapshot and to every act target. This section is the one place that crosses the
  // edge; every walk in the file goes through shadowTreesIn / queryDeep / deepContains /
  // parentUp instead of meeting a boundary itself.
  //
  // Which roots: an open one always (el.shadowRoot); a closed one where the browser lets
  // an extension read it. Firefox hands content scripts el.openOrClosedShadowRoot and
  // Chromium chrome.dom.openOrClosedShadowRoot(el). With neither, a closed root looks
  // exactly like "no root", so a custom element that is upgraded and yet shows no content
  // at all is counted as a suspect instead (suspectClosedHost).
  //
  // What a walk gave up on is reported, and each reason keeps its own name: a root
  // nested past the depth cap, a root past the count cap, a scan that spent its element
  // budget, a records pass that spent its node budget, a suspected closed root. They are
  // tallied in `limitHit` and leave on the result envelope as shadowLimits, a list of
  // {limit, cap, count}, which the server words (response_hints.shadow_limit_notes).
  const SHADOW_MAX_DEPTH = 10;      // nested roots entered below the scope of one walk
  const SHADOW_MAX_ROOTS = 1000;    // roots entered by one walk
  const SHADOW_SCAN_MAX = 100000;   // elements tested for a host by one walk
  const RECORDS_NODE_MAX = 20000;   // elements a records pass looks at for repeated cards
  const limitHit = { depth: new Set(), roots: new Set(), closed: new Set(), scan: false, records: false,
                      recordsShadow: false };
  const knownRoots = new Map();     // every root any walk has entered -> its element count (see elementCount)
  // Whether this call may read closed roots: the user's switch (Options > Advanced), which the
  // background passes with every call. Off unless a call says otherwise.
  let closedAllowed = false;

  // The page controls names. A <form> answers form.tagName, form.getRootNode, form.contains
  // and the rest with its own control named that way (<input name="tagName">), and with a
  // RadioNodeList when two share a name, and document.host is the element named "host".
  // Anything this section needs from a node is therefore read through the prototype's own
  // accessor or method, never off the instance, and a value that is not the node it should
  // be is refused instead of used. Firefox's Xray wrappers already show the native property,
  // so this changes nothing there.
  function protoMember(proto, name) {
    try {
      for (let p = proto; p; p = Object.getPrototypeOf(p)) {
        const d = Object.getOwnPropertyDescriptor(p, name);
        if (d) return d.get || d.value || null;
      }
    } catch (e) { /* fall through */ }
    return null;
  }
  const ELEMENT_PROTO = typeof Element !== 'undefined' ? Element.prototype : null;
  const NODE_PROTO = typeof Node !== 'undefined' ? Node.prototype : null;
  const nativeTag = protoMember(ELEMENT_PROTO, 'tagName');
  const nativeLocal = protoMember(ELEMENT_PROTO, 'localName');
  const nativeType = protoMember(NODE_PROTO, 'nodeType');
  const nativeParent = protoMember(NODE_PROTO, 'parentNode');
  const nativeParentEl = protoMember(NODE_PROTO, 'parentElement');
  const nativeRootNode = protoMember(NODE_PROTO, 'getRootNode');
  const nativeContains = protoMember(NODE_PROTO, 'contains');
  const nativeCompare = protoMember(NODE_PROTO, 'compareDocumentPosition');
  const nativeClosest = protoMember(ELEMENT_PROTO, 'closest');
  const nativeQsaElement = protoMember(ELEMENT_PROTO, 'querySelectorAll');
  const nativeQsaDocument = protoMember(typeof Document !== 'undefined' ? Document.prototype : null, 'querySelectorAll');
  const nativeQsaFragment = protoMember(typeof DocumentFragment !== 'undefined' ? DocumentFragment.prototype : null, 'querySelectorAll');
  const nativeKidsElement = protoMember(ELEMENT_PROTO, 'children');
  const nativeKidsFragment = protoMember(typeof DocumentFragment !== 'undefined' ? DocumentFragment.prototype : null, 'children');
  const nativeShadow = protoMember(ELEMENT_PROTO, 'shadowRoot');
  // Firefox only: the closed-root property, found on the prototype once. When the descriptor
  // cannot be read there, the instance read is kept for Firefox alone (`in` on the prototype
  // is false everywhere else, so a clobbered instance property is never mistaken for it).
  const nativeClosed = protoMember(ELEMENT_PROTO, 'openOrClosedShadowRoot');
  const geckoClosedProp = !nativeClosed && !!ELEMENT_PROTO && 'openOrClosedShadowRoot' in ELEMENT_PROTO;
  // The same for the plain reads a description makes. A <form> answers each of these names
  // with a control of that name (<input name=id>, <input name=getAttribute>), and a form can
  // be a scope, a card, a landmark or a host's neighbour.
  const nativeAttr = protoMember(ELEMENT_PROTO, 'getAttribute');
  const nativeId = protoMember(ELEMENT_PROTO, 'id');
  const nativeRects = protoMember(ELEMENT_PROTO, 'getClientRects');
  const nativeInnerText = protoMember(typeof HTMLElement !== 'undefined' ? HTMLElement.prototype : null, 'innerText');
  const nativeText = protoMember(NODE_PROTO, 'textContent');
  const nativeKidCount = protoMember(ELEMENT_PROTO, 'childElementCount');
  const nativeEditable = protoMember(typeof HTMLElement !== 'undefined' ? HTMLElement.prototype : null, 'isContentEditable');
  const nativeAssigned = protoMember(typeof HTMLSlotElement !== 'undefined' ? HTMLSlotElement.prototype : null, 'assignedElements');
  const nativeAssignedSlot = protoMember(ELEMENT_PROTO, 'assignedSlot');
  const nativeAssignedNodes = protoMember(typeof HTMLSlotElement !== 'undefined' ? HTMLSlotElement.prototype : null, 'assignedNodes');

  function nodeTypeOf(n) {
    try { return nativeType ? nativeType.call(n) : n.nodeType; } catch (e) { return 0; }
  }
  function tagOf(el) {
    try {
      const t = nativeTag ? nativeTag.call(el) : el.tagName;
      return typeof t === 'string' ? t : '';
    } catch (e) { return ''; }
  }
  function localNameOf(el) {
    try {
      const t = nativeLocal ? nativeLocal.call(el) : el.localName;
      return typeof t === 'string' ? t : '';
    } catch (e) { return ''; }
  }
  function rootNodeOf(n) {
    try { return nativeRootNode ? nativeRootNode.call(n) : n.getRootNode(); } catch (e) { return null; }
  }
  function containsNode(container, n) {
    try { return nativeContains ? nativeContains.call(container, n) : container.contains(n); }
    catch (e) { return false; }
  }
  // parentElement and parentNode of a node, or null
  function parentElementOf(n) {
    try { return nativeParentEl ? nativeParentEl.call(n) : n.parentElement; } catch (e) { return null; }
  }
  function parentNodeOf(n) {
    try { return nativeParent ? nativeParent.call(n) : n.parentNode; } catch (e) { return null; }
  }
  // querySelectorAll and children of a scope, read through the prototype of its kind: a
  // <form> answers both with a control of that name, and the page's `within` or a card can
  // be a form. A bad selector throws exactly as querySelectorAll does.
  function qsa(scope, selector) {
    const type = nodeTypeOf(scope);
    const fn = type === 1 ? nativeQsaElement : type === 9 ? nativeQsaDocument : type === 11 ? nativeQsaFragment : null;
    return fn ? fn.call(scope, selector) : scope.querySelectorAll(selector);
  }
  function childrenOf(node) {
    try {
      const type = nodeTypeOf(node);
      const read = type === 1 ? nativeKidsElement : type === 11 ? nativeKidsFragment : null;
      return (read ? read.call(node) : node.children) || [];
    } catch (e) { return []; }
  }
  function attrOf(el, name) {
    try { return nativeAttr ? nativeAttr.call(el, name) : el.getAttribute(name); } catch (e) { return null; }
  }
  function idOf(el) {
    try {
      const v = nativeId ? nativeId.call(el) : el.id;
      return typeof v === 'string' ? v : '';
    } catch (e) { return ''; }
  }
  // how many boxes an element has: 0 when it or an ancestor is display:none
  function boxCount(el) {
    try {
      const r = nativeRects ? nativeRects.call(el) : el.getClientRects();
      return r ? r.length : 0;
    } catch (e) { return 0; }
  }
  // undefined where there is no innerText (an SVG element, a page with no layout)
  function innerTextOf(el) {
    try {
      const v = nativeInnerText ? nativeInnerText.call(el) : el.innerText;
      return typeof v === 'string' ? v : undefined;
    } catch (e) { return undefined; }
  }
  function editableOf(el) {
    try { return !!(nativeEditable ? nativeEditable.call(el) : el.isContentEditable); } catch (e) { return false; }
  }
  function textContentOf(el) {
    try {
      const v = nativeText ? nativeText.call(el) : el.textContent;
      return typeof v === 'string' ? v : '';
    } catch (e) { return ''; }
  }
  // Only a real shadow root is accepted as one: a document fragment that can be queried.
  function isShadowRoot(r) {
    return !!r && nodeTypeOf(r) === 11 && typeof r.querySelectorAll === 'function';
  }
  // The host of a getRootNode() result, when that result is a shadow root.
  function hostOfRoot(r) {
    return (r && nodeTypeOf(r) === 11 && r.host) ? r.host : null;
  }

  const domApi = (function () {
    try {
      const api = (typeof browser !== 'undefined' && browser.dom) ||
                  (typeof chrome !== 'undefined' && chrome.dom) || null;
      return (api && typeof api.openOrClosedShadowRoot === 'function') ? api : null;
    } catch (e) {
      return null;
    }
  })();

  // Whether the browser has a way for an extension past a closed root at all.
  const browserReadsClosed = !!(domApi || nativeClosed || geckoClosedProp);

  // The root of `el`. An open root is one property read (25 ms per 90000 elements) and is the
  // whole answer unless the user has allowed closed roots; then the browser's own way in is
  // asked, only about an element whose own answer was no, because chrome.dom costs six times
  // as much. A closed root is where other extensions draw their overlays (a password manager's
  // suggestions), so nothing here reaches one while the switch is off.
  function shadowRootOf(el) {
    try {
      if (!canHostShadow(el)) return null;
      let r = nativeShadow ? nativeShadow.call(el) : el.shadowRoot;
      if (!isShadowRoot(r)) {
        r = null;
        if (closedAllowed) r = closedRootOf(el);
      }
      return isShadowRoot(r) ? r : null;
    } catch (e) {
      return null;
    }
  }
  function closedRootOf(el) {
    if (nativeClosed) return nativeClosed.call(el);
    if (geckoClosedProp) return el.openOrClosedShadowRoot;
    return domApi ? domApi.openOrClosedShadowRoot(el) : null;
  }

  // Whether this call reads closed roots: the browser has a way, and the user allowed it.
  function canReadClosedRoots() {
    return closedAllowed && browserReadsClosed;
  }

  // The switch changed since the last call. A walk and a count made under the other setting
  // are dropped, and so are the refs of elements inside a closed root when it went off: a
  // ref is a way back to an element, and the elements of a root the user has closed to the
  // agent are not reachable by one any more.
  function setClosedAllowed(allow) {
    if (allow === closedAllowed) return;
    closedAllowed = allow;
    docWalk = null;
    pollWalk = null;
    knownRoots.clear();
    if (!allow) {
      Object.keys(self.refs).forEach(function (r) {
        if (inClosedRoot(self.refs[r])) delete self.refs[r];
      });
    }
  }
  function inClosedRoot(el) {
    let n = el;
    for (let i = 0; n && i <= SHADOW_MAX_DEPTH + 1; i++) {
      const root = rootNodeOf(n);
      if (!root || nodeTypeOf(root) !== 11) return false;
      let mode = null;
      try { mode = root.mode; } catch (e) { /* not a root */ }
      if (mode === 'closed') return true;
      n = hostOfRoot(root);
    }
    return false;
  }

  // Only asked when the browser cannot read closed roots. A hyphenated, upgraded element
  // with no children and no text renders SOMETHING from somewhere, and a closed root is the
  // usual somewhere. A guess, so it is reported as unreached, never walked.
  function suspectClosedHost(el) {
    const name = localNameOf(el);
    if (!name || name.indexOf('-') < 1 || el.childElementCount !== 0) return false;
    try {
      if ((el.textContent || '').trim()) return false;
      return el.matches(':defined');
    } catch (e) {
      return false;
    }
  }

  function resetLimits() {
    limitHit.depth = new Set();
    limitHit.roots = new Set();
    limitHit.closed = new Set();
    limitHit.scan = false;
    limitHit.records = false;
    limitHit.recordsShadow = false;
  }

  // The limits this call hit, one entry each, or an empty list. `count` is the roots the
  // limit kept out where that is known; for depth and roots it is a floor, since a root that
  // was not entered cannot say how many it holds. `cap` is the value that was exceeded.
  // `records` is the document's own cut at the records budget, with or without shadow roots;
  // `records-shadow` is the roots the budget had no room left for.
  function shadowLimits() {
    const out = [];
    if (limitHit.depth.size) out.push({ limit: 'depth', cap: SHADOW_MAX_DEPTH, count: limitHit.depth.size });
    if (limitHit.roots.size) out.push({ limit: 'roots', cap: SHADOW_MAX_ROOTS, count: limitHit.roots.size });
    if (limitHit.scan) out.push({ limit: 'scan', cap: SHADOW_SCAN_MAX });
    if (limitHit.records) out.push({ limit: 'records', cap: RECORDS_NODE_MAX });
    if (limitHit.recordsShadow) out.push({ limit: 'records-shadow', cap: RECORDS_NODE_MAX });
    if (limitHit.closed.size) out.push({ limit: 'closed', count: limitHit.closed.size });
    return out;
  }

  // `parent` is the index in `trees` of the tree whose root holds `host` (-1: the scope
  // itself). The merge in queryDeep places a root's matches after its host in that tree.
  // The elements an author root can be attached to: an autonomous custom element (its name has
  // a hyphen) and these built-ins (the HTML list for attachShadow). Asking any other element is
  // a call that can only answer no, and it is the one call a walk makes per element: about
  // 8 microseconds through chrome.dom, so 100000 buttons cost most of a second per walk.
  const SHADOW_HOST_NAMES = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);
  function canHostShadow(el) {
    const name = localNameOf(el);
    return !!name && (SHADOW_HOST_NAMES.has(name) || name.indexOf('-') > 0);
  }

  function enterHost(host, depth, trees, budget, parent, self) {
    const root = shadowRootOf(host);
    if (!root) {
      if (!canReadClosedRoots() && suspectClosedHost(host)) limitHit.closed.add(host);
      return;
    }
    if (depth >= SHADOW_MAX_DEPTH) { limitHit.depth.add(host); return; }
    if (trees.length >= SHADOW_MAX_ROOTS) { limitHit.roots.add(host); return; }
    if (!knownRoots.has(root)) knownRoots.set(root, 0);
    const at = trees.length;
    trees.push({ root: root, host: host, depth: depth + 1, parent: parent, self: !!self });
    scanForRoots(root, depth + 1, trees, budget, at);
  }

  function scanForRoots(scope, depth, trees, budget, parent) {
    let els;
    try { els = qsa(scope, '*'); } catch (e) { return; }
    // the element count of a root comes free with the pass that looks for hosts in it
    if (knownRoots.has(scope)) knownRoots.set(scope, els.length);
    for (let i = 0; i < els.length; i++) {
      if (budget.scanned >= SHADOW_SCAN_MAX) { limitHit.scan = true; return; }
      budget.scanned++;
      enterHost(els[i], depth, trees, budget, parent, false);
    }
  }

  // Every shadow tree at or under `scope` (a Document or an Element, which may itself be
  // the host), outermost first, each host's own trees straight after it: document order.
  //
  // The walk of the whole document is the expensive one and a call asks for it several times
  // (the count at its start, the target's search, a click's two looks). It is kept until the
  // next await, which is where the page can have changed; `fresh` asks for a new one. A walk
  // that is reused is still the walk the caller used, so the limits it ran into are
  // handed on to the call that reuses it.
  //
  // A poll (wait_check) and inspect may also reuse the walk of an earlier call, for a second at
  // most and only while no element has been added to or removed from the document or from a
  // root the walk entered (a MutationObserver counts those). That is what keeps a 250 ms wait
  // from walking 90000 elements four times a second on a page with no roots at all. The hole is
  // a root attached to an element that is already there: attachShadow raises no mutation, so a
  // poll can miss such a root until the next mutation or a second has gone by. Anything that
  // acts, and snapshot, asks for its own walk and is never served from here.
  let docWalk = null;
  let pollWalk = null;              // the walk a poll may reuse: { trees, limits, version, at }
  let pollsMayReuse = false;        // this call is a poll or an inspect
  let walkVersion = 0;              // bumped by every childList mutation the observer reports
  let walkObserver = null;
  const watchedRoots = new WeakSet();
  const WALK_REUSE_MS = 1000;
  const WATCH = { childList: true, subtree: true };

  // The version of the document now. Records the observer has not delivered yet are counted
  // first, so a mutation made a moment ago is never missed.
  function currentWalkVersion() {
    if (walkObserver === null) {
      try {
        walkObserver = typeof MutationObserver === 'function' ? new MutationObserver(function () { walkVersion++; }) : false;
        if (walkObserver) walkObserver.observe(document, WATCH);
      } catch (e) {
        walkObserver = false;
      }
    }
    if (walkObserver) {
      try { if (walkObserver.takeRecords().length) walkVersion++; } catch (e) { /* keep the version */ }
    }
    return walkVersion;
  }
  function watchRootsOf(trees) {
    if (!walkObserver) return;
    for (let i = 0; i < trees.length; i++) {
      const root = trees[i].root;
      if (watchedRoots.has(root)) continue;
      watchedRoots.add(root);
      try { walkObserver.observe(root, WATCH); } catch (e) { /* a root that cannot be watched is walked again by age */ }
    }
  }
  function pollWalkUsable() {
    return !!pollWalk && !!walkObserver && Date.now() - pollWalk.at < WALK_REUSE_MS &&
      pollWalk.version === currentWalkVersion();
  }

  function shadowTreesIn(scope, fresh) {
    if (!scope || nodeTypeOf(scope) !== 9) return walkTrees(scope);
    if (docWalk && !fresh) {
      mergeLimits(docWalk.limits);
      return docWalk.trees;
    }
    if (pollsMayReuse && !fresh && pollWalkUsable()) {
      mergeLimits(pollWalk.limits);
      return pollWalk.trees;
    }
    const version = currentWalkVersion();
    const outer = takeLimits();
    const trees = walkTrees(scope);
    const mine = takeLimits();
    mergeLimits(outer);
    mergeLimits(mine);
    const walk = { trees: trees, limits: mine, version: version, at: Date.now() };
    docWalk = walk;
    pollWalk = walk;
    watchRootsOf(trees);
    Promise.resolve().then(function () { if (docWalk === walk) docWalk = null; });
    return trees;
  }

  function takeLimits() {
    const taken = { depth: limitHit.depth, roots: limitHit.roots, closed: limitHit.closed, scan: limitHit.scan,
                    records: limitHit.records, recordsShadow: limitHit.recordsShadow };
    resetLimits();
    return taken;
  }
  function mergeLimits(l) {
    l.depth.forEach(function (h) { limitHit.depth.add(h); });
    l.roots.forEach(function (h) { limitHit.roots.add(h); });
    l.closed.forEach(function (h) { limitHit.closed.add(h); });
    if (l.scan) limitHit.scan = true;
    if (l.records) limitHit.records = true;
    if (l.recordsShadow) limitHit.recordsShadow = true;
  }

  function walkTrees(scope) {
    const trees = [];
    const budget = { scanned: 0 };
    if (scope && nodeTypeOf(scope) === 1) enterHost(scope, 0, trees, budget, -1, true);
    if (scope) scanForRoots(scope, 0, trees, budget, -1);
    return trees;
  }

  // A scan is one pass over the scope, so a caller that needs several queries shares it.
  function lazyTrees(scope) {
    let trees = null;
    return function () { return trees || (trees = shadowTreesIn(scope)); };
  }

  // How many elements of `list` (one tree's matches, in document order) come before `host`
  // or are it: where the matches inside host's root belong. A binary search, because list
  // can hold tens of thousands of elements and a root a handful.
  function insertionIndex(list, host) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const e = list[mid];
      // 2: DOCUMENT_POSITION_PRECEDING, e comes before host (an ancestor of it does too)
      const before = e === host || ((nativeCompare ? nativeCompare.call(host, e) : host.compareDocumentPosition(e)) & 2) !== 0;
      if (before) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // The matches of `selector` in the scope and in every tree under it, in document order.
  // Each tree's own matches are already in order, so nothing is sorted: a root's matches are
  // spliced in after their host, found by searching the parent tree's list. That costs the
  // matches plus a few comparisons per root, where sorting every element by its position in
  // the flattened tree cost a comparison per pair (50000 buttons and one root: 8.5 s).
  //
  // One order is then corrected, for the hosts that have light children and slots: the page
  // draws a light child where its slot is, among the root's own content, and the splice above
  // left it after all of that (see orderSlotted).
  function mergeTrees(light, selector, trees) {
    const n = trees.length;
    if (!n) return light;
    const lists = new Array(n);
    let any = false;
    for (let t = 0; t < n; t++) {
      lists[t] = Array.prototype.slice.call(qsa(trees[t].root, selector));
      if (lists[t].length) any = true;
    }
    const plans = (any || light.length) ? slotPlans(trees) : null;
    if (!any && !plans) return light;
    // a tree is placed when it, or a tree inside it, has a match, or it has slots to fill
    const matters = new Array(n).fill(false);
    for (let t = n - 1; t >= 0; t--) {
      if (lists[t].length || (plans && plans[t])) matters[t] = true;
      if (matters[t] && trees[t].parent >= 0) matters[trees[t].parent] = true;
    }
    const at = new Array(n).fill(0);
    const start = new Array(n).fill(0);   // where a tree's own matches begin and end in the result
    const end = new Array(n).fill(0);
    const kids = new Map();   // parent tree (-1: the scope) -> its placed child trees
    for (let t = 0; t < n; t++) {
      if (!matters[t]) continue;
      const p = trees[t].parent;
      at[t] = trees[t].self ? 0 : insertionIndex(p < 0 ? light : lists[p], trees[t].host);
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(t);
    }
    function assemble(list, children, out) {
      let k = 0;
      for (let i = 0; i <= list.length; i++) {
        while (children && k < children.length && at[children[k]] <= i) {
          const c = children[k];
          start[c] = out.length;
          assemble(lists[c], kids.get(c), out);
          end[c] = out.length;
          k++;
        }
        if (i < list.length) out.push(list[i]);
      }
      return out;
    }
    const result = assemble(light, kids.get(-1), []);
    if (plans) {
      // inner trees first: a tree's block is only ever rearranged inside itself
      for (let t = n - 1; t >= 0; t--) {
        if (!plans[t] || !matters[t]) continue;
        try { orderSlotted(trees[t], plans[t], start[t], end[t], result); } catch (e) { /* the order stays as it was */ }
      }
    }
    return result;
  }

  // The slots of a host that has light children to show in them, and which slot each light
  // child is assigned to; null for a host with none. assignedElements() is asked of the slot
  // (the way in for a closed root too: assignedSlot says null when the root is closed).
  function slotPlan(root, host) {
    try {
      const kids = nativeKidCount ? nativeKidCount.call(host) : host.childElementCount;
      if (!kids) return null;
      const found = qsa(root, 'slot');
      const slots = [];
      const owner = new Map();
      for (let i = 0; i < found.length; i++) {
        const assigned = nativeAssigned ? nativeAssigned.call(found[i]) : found[i].assignedElements();
        if (!assigned || !assigned.length) continue;
        for (let j = 0; j < assigned.length; j++) owner.set(assigned[j], slots.length);
        slots.push(found[i]);
      }
      return slots.length ? { slots: slots, owner: owner, marks: slots.map(slotMark) } : null;
    } catch (e) {
      return null;
    }
  }
  function slotPlans(trees) {
    let plans = null;
    for (let t = 0; t < trees.length; t++) {
      const plan = slotPlan(trees[t].root, trees[t].host);
      if (!plan) continue;
      if (!plans) plans = new Array(trees.length).fill(null);
      plans[t] = plan;
    }
    return plans;
  }

  // The result holds a host's own matches at [from, to) and, straight after them, the matches
  // among its light descendants, in document order. A page draws it differently: each light
  // child sits at the slot it is assigned to, between the root's own elements. This puts the
  // light matches where their slot is: before the first own match that follows the slot, and
  // after the last own match when no later one does. A light match whose child is assigned to
  // no slot is not drawn at all and stays at the end, where it was.
  function orderSlotted(tree, plan, from, to, out) {
    const host = tree.host;
    let stop = to;
    while (stop < out.length && deepContains(host, out[stop])) stop++;
    if (stop === to) return;
    const own = out.slice(from, to);
    const groups = plan.slots.map(function () { return []; });
    const unassigned = [];
    for (let i = to; i < stop; i++) {
      const k = slotIndexOf(out[i], host, plan.owner);
      (k < 0 ? unassigned : groups[k]).push(out[i]);
    }
    const merged = [];
    function flush(k) { for (let i = 0; i < groups[k].length; i++) merged.push(groups[k][i]); }
    let next = 0;
    for (let i = 0; i < own.length; i++) {
      while (next < plan.slots.length && flatPrecedes(plan.marks[next], own[i])) flush(next++);
      merged.push(own[i]);
    }
    while (next < plan.slots.length) flush(next++);
    for (let i = 0; i < unassigned.length; i++) merged.push(unassigned[i]);
    if (merged.length !== stop - from) return;
    for (let i = 0; i < merged.length; i++) out[from + i] = merged[i];
  }
  // the slot a light element is shown in: its own, or its nearest ancestor's that has one
  function slotIndexOf(el, host, owner) {
    let n = el;
    for (let i = 0; n && n !== host && i < 4 * SHADOW_MAX_DEPTH + 64; i++) {
      const k = owner.get(n);
      if (k !== undefined) return k;
      n = parentUp(n);
    }
    return -1;
  }
  // the element of `root` that holds `el`: el itself, or the host in root that it is inside of
  function anchorIn(root, el) {
    let a = el;
    for (let i = 0; a && i <= SHADOW_MAX_DEPTH + 1; i++) {
      const r = rootNodeOf(a);
      if (r === root) return a;
      a = hostOfRoot(r);
    }
    return null;
  }
  function precedes(a, b) {
    return ((nativeCompare ? nativeCompare.call(b, a) : b.compareDocumentPosition(a)) & 2) !== 0;
  }
  // Where a slot is drawn. A slot that is itself the child of another host (<x-inner><slot>) is
  // drawn where the slot it is assigned to is, inside that host's root, so the light children
  // that reach the first slot are shown there; `assignedSlot` is null for a closed root, and
  // then the slot stays where it is in its own tree.
  function slotMark(slot) {
    let m = slot;
    for (let i = 0; i < SHADOW_MAX_DEPTH; i++) {
      let next = null;
      try { next = nativeAssignedSlot ? nativeAssignedSlot.call(m) : m.assignedSlot; } catch (e) { next = null; }
      if (!next) break;
      m = next;
    }
    return m;
  }
  // Whether `m`, a slot or the slot it is forwarded to, comes before `x` in what is drawn. The
  // two may sit in different trees: one is then lifted to the host that holds it in the other's.
  function flatPrecedes(m, x) {
    const rm = rootNodeOf(m);
    const rx = rootNodeOf(x);
    if (rm === rx) return precedes(m, x);
    const xin = anchorIn(rm, x);
    if (xin) return precedes(m, xin);
    const min = anchorIn(rx, m);
    return !!min && min !== x && precedes(min, x);
  }

  // Every match under `scope`, shadow trees included, in document order. Throws on a bad
  // selector exactly as querySelectorAll does. `trees` is an optional shared scan.
  function queryDeep(scope, selector, trees) {
    const out = Array.prototype.slice.call(qsa(scope, selector));
    return mergeTrees(out, selector, trees ? trees() : shadowTreesIn(scope));
  }

  // The rule for a selector the agent wrote: the document's own answer wins, and shadow
  // roots are searched only when it is empty. No new selector syntax: the same string is
  // run inside each root.
  function queryOrShadow(scope, selector, trees) {
    const light = Array.prototype.slice.call(qsa(scope, selector));
    if (light.length) return light;
    return mergeTrees([], selector, trees ? trees() : shadowTreesIn(scope));
  }

  function queryOrShadowFirst(scope, selector) {
    const hit = queryOrShadow(scope, selector);
    return hit.length ? hit[0] : null;
  }

  // Node.contains stops at a shadow root's edge; this does not.
  function deepContains(container, el) {
    let n = el;
    for (let i = 0; n && i <= SHADOW_MAX_DEPTH + 1; i++) {
      if (containsNode(container, n)) return true;
      n = hostOfRoot(rootNodeOf(n));
    }
    return false;
  }

  // parentElement, except that the top of a shadow tree continues at its host.
  function parentUp(n) {
    if (!n) return null;
    const p = parentElementOf(n);
    if (p) return p;
    return hostOfRoot(parentNodeOf(n));
  }

  // closest(), continuing out of a shadow tree through its host. ARIA widgets are built
  // that way: the host carries role and aria-checked, the control inside is what is clicked.
  function closestUp(el, selector) {
    let n = el;
    for (let i = 0; n && i <= SHADOW_MAX_DEPTH + 1; i++) {
      let hit = null;
      try { hit = nativeClosest ? nativeClosest.call(n, selector) : n.closest(selector); }
      catch (e) { hit = null; }
      if (hit) return hit;
      n = hostOfRoot(rootNodeOf(n));
    }
    return null;
  }

  // The tree an element's ids and labels live in: its shadow root, else the document.
  function rootOf(el) {
    const r = el ? rootNodeOf(el) : null;
    const type = r ? nodeTypeOf(r) : 0;
    return (type === 9 || type === 11) ? r : document;
  }

  function shadowHostOf(el) {
    return el ? hostOfRoot(rootNodeOf(el)) : null;
  }

  // The focused element, followed down through the shadow roots that hold it:
  // document.activeElement stops at the outermost host.
  function activeDeep() {
    let a = document.activeElement;
    for (let i = 0; a && i < SHADOW_MAX_DEPTH; i++) {
      const r = shadowRootOf(a);
      if (!r || !r.activeElement) break;
      a = r.activeElement;
    }
    return a;
  }

  // Whether a slot has anything assigned to it. Then its own children, the fallback content,
  // are not drawn.
  function slotHasAssigned(el) {
    try {
      const nodes = nativeAssignedNodes ? nativeAssignedNodes.call(el) : el.assignedNodes();
      return !!nodes && nodes.length > 0;
    } catch (e) {
      return false;
    }
  }

  // The text of an element that has no box because it is display: contents: what its children
  // show. A slot with assigned nodes adds nothing here, and a child with a box is read by the
  // browser's own innerText.
  function unboxedText(el, depth) {
    if (depth > SHADOW_MAX_DEPTH) return '';
    const hidden = hiddenByVisibility(el);
    const kids = el.childNodes || [];
    const parts = [];
    for (let i = 0; i < kids.length; i++) {
      const type = nodeTypeOf(kids[i]);
      let t = '';
      if (type === 3) t = hidden ? '' : (kids[i].nodeValue || '').replace(/\s+/g, ' ').trim();
      else if (type === 1) t = renderedText(kids[i], depth + 1);
      if (t) parts.push(t);
    }
    return parts.join(' ');
  }

  // Text that is on screen. innerText of an element that is not rendered is its
  // textContent, which would count a hidden template as page text.
  function renderedText(el, depth) {
    try {
      const tag = tagOf(el);
      if (tag === 'STYLE' || tag === 'SCRIPT') return '';
      if (tag === 'SLOT' && slotHasAssigned(el)) return '';
      const boxes = boxCount(el);
      if (boxes === 0 && tag !== 'OPTION') {
        if (window.getComputedStyle(el).display !== 'contents') return '';
        return unboxedText(el, (depth || 0) + 1).trim();
      }
      // An element with a box has its text on screen in innerText, which leaves out what
      // visibility hides. When that is empty there is nothing to show, and textContent, which
      // still holds the hidden text, must not stand in for it. With no box (an option, display:
      // contents) or no innerText (no layout, an SVG element) textContent is the answer.
      const shown = innerTextOf(el);
      if (boxes > 0 && shown !== undefined) return shown.trim();
      return (shown || textContentOf(el)).trim();
    } catch (e) { return ''; }
  }

  // Whether an element has a box, or passes its children's boxes up (display: contents).
  function isRendered(el) {
    try {
      return boxCount(el) > 0 || window.getComputedStyle(el).display === 'contents';
    } catch (e) {
      return false;
    }
  }

  // visibility: hidden keeps the box, so a box says nothing about it; and it is inherited
  // through a shadow root, which is how a bare text node in a root is hidden.
  function hiddenByVisibility(el) {
    try {
      const v = window.getComputedStyle(el).visibility;
      return v === 'hidden' || v === 'collapse';
    } catch (e) {
      return false;
    }
  }

  // The text of a node that sits directly in a shadow root: an element's rendered text, or a
  // text node's characters with its whitespace collapsed. A comment is not text. A text node
  // takes its visibility from the host, asked only when there is a text node with text.
  function rootChildText(node, visibility) {
    const type = nodeTypeOf(node);
    if (type === 3) {
      const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
      return (t && visibility.hidden()) ? '' : t;
    }
    return type === 1 ? renderedText(node) : '';
  }

  // The `visibility` of rootChildText: what the host's visibility says, worked out at most once
  function hostVisibility(el) {
    let hidden;
    return { hidden: function () { return hidden === undefined ? (hidden = hiddenByVisibility(el)) : hidden; } };
  }

  // What a host shows from inside its shadow root. innerText on the host is not trusted to
  // include it (the spec walks child nodes, and engines differ), so it is only consulted
  // when innerText and textContent both came back empty. A root's text is as often a bare
  // text node (<style>...</style>Submit order) as an element, so child nodes are read, not
  // child elements.
  function shadowText(el, depth) {
    const root = shadowRootOf(el);
    if (!root) return '';
    if ((depth || 0) >= SHADOW_MAX_DEPTH) { limitHit.depth.add(el); return ''; }
    const parts = [];
    let length = 0;
    const kids = root.childNodes || [];
    const visibility = hostVisibility(el);
    // A name is cut at 200 characters by every caller, so reading on past a few hundred
    // would only cost time; this is a text length, not a part of the page left unread.
    for (let i = 0; i < kids.length && length < 400; i++) {
      const t = rootChildText(kids[i], visibility) ||
        (nodeTypeOf(kids[i]) === 1 ? shadowText(kids[i], (depth || 0) + 1) : '');
      if (t) { parts.push(t); length += t.length; }
    }
    return parts.join(' ').trim();
  }

  // Whether `needle` is on screen under `root`, shadow content included.
  // `scope` is what to walk for roots when that is not `root` itself. A poll with no container
  // reads the text of the body but walks the document, which is the walk its selector
  // condition has already made.
  function textHas(root, needle, scope) {
    if ((innerTextOf(root) || '').indexOf(needle) !== -1) return true;
    const trees = shadowTreesIn(scope || root);
    for (let t = 0; t < trees.length; t++) {
      // text nodes in a root are on screen only when the host is
      if (isRendered(trees[t].host) && shadowTextOfRoot(trees[t].root, trees[t].host).indexOf(needle) !== -1) return true;
    }
    return false;
  }
  function shadowTextOfRoot(root, host) {
    const parts = [];
    const kids = root.childNodes || [];
    const visibility = hostVisibility(host);
    for (let i = 0; i < kids.length; i++) {
      const t = rootChildText(kids[i], visibility);
      if (t) parts.push(t);
    }
    return parts.join(' ');
  }

  // ---- low-level helpers ---------------------------------------------------

  function refFor(el) {
    let r = self.elRefs.get(el);
    if (!r) {
      r = 'e' + (++self.refSeq);
      self.elRefs.set(el, r);
    }
    self.refs[r] = el; // keep the strong map current
    return r;
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    // getClientRects() is empty when the element OR any ancestor is display:none
    if (el.getClientRects().length === 0) {
      // <option>/<select> internals have no rects but are still meaningful
      if (el.tagName !== 'OPTION') return false;
    }
    const cs = window.getComputedStyle(el);
    if (!cs) return false;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity || '1') === 0) return false;
    return true;
  }

  // :disabled is the platform's own answer and covers what el.disabled does not: a control
  // inside a disabled <fieldset> (outside its first <legend>) is disabled without carrying
  // the attribute itself.
  function isEnabled(el) {
    if (el.disabled) return false;
    try { if (el.matches && el.matches(':disabled')) return false; } catch (e) { /* ignore */ }
    if (attrOf(el, 'aria-disabled') === 'true') return false;
    return true;
  }

  // readonly only means something on the text-like inputs and on a textarea; on a checkbox,
  // radio, range, color or file input the attribute is ignored and the control still works.
  const READONLY_IGNORED_TYPES = /^(checkbox|radio|range|color|file|hidden|button|submit|reset|image)$/;
  //
  // A control that is not a native field has no readonly attribute, and aria-readonly="true"
  // says the same on the roles that can carry it (the list Playwright uses). A native field
  // is judged by its attribute alone: aria-readonly on an <input> changes nothing.
  const ARIA_READONLY_ROLES = new Set(['checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup',
    'slider', 'spinbutton', 'textbox', 'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid']);
  function isReadOnly(el) {
    if (!el) return false;
    const tag = tagOf(el);
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (!el.readOnly) return false;
      if (tag === 'TEXTAREA') return true;
      return tag === 'INPUT' && !READONLY_IGNORED_TYPES.test(String(el.type || '').toLowerCase());
    }
    if (attrOf(el, 'aria-readonly') !== 'true') return false;
    // roleOf, so that a contenteditable with no role attribute, which the snapshot shows as a
    // textbox, is read-only under the same rule as one that says role="textbox"
    const role = String(roleOf(el) || '').trim().split(/\s+/)[0].toLowerCase();
    return ARIA_READONLY_ROLES.has(role);
  }

  function textOf(el) {
    if (!el) return '';
    const t = (el.innerText || el.textContent || '').trim();
    return t || shadowText(el);
  }

  function labelText(el) {
    // Associated <label for=id> or wrapping <label>
    try {
      if (idOf(el)) {
        // a label names a control in its own tree: ids do not cross a shadow root
        const lab = rootOf(el).querySelector('label[for="' + (window.CSS ? CSS.escape(idOf(el)) : idOf(el)) + '"]');
        const t = textOf(lab);
        if (t) return t;
      }
      let p = el.closest && el.closest('label');
      const pt = textOf(p);
      if (pt) return pt;
    } catch (e) { /* ignore */ }
    return '';
  }

  function accessibleName(el) {
    const aria = attrOf(el, 'aria-label');
    if (aria && aria.trim()) return aria.trim();
    const labelledby = attrOf(el, 'aria-labelledby');
    if (labelledby) {
      const tree = rootOf(el);
      const parts = labelledby.split(/\s+/).map(id => {
        return textOf(tree.getElementById(id));
      }).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    const lab = labelText(el);
    if (lab) return lab;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (el.placeholder && el.placeholder.trim()) return el.placeholder.trim();
      if (el.name) return el.name;
    }
    const txt = (el.innerText || el.textContent || '').trim() || shadowText(el);
    if (txt) return txt.slice(0, 200);
    if (el.value && typeof el.value === 'string') return el.value.slice(0, 200);
    // el.title is a plain string on HTML elements but an SVGAnimatedString on SVG
    // nodes; read the attribute so .trim() is always safe.
    const ttl = attrOf(el, 'title');
    if (ttl && ttl.trim()) return ttl.trim();
    return '';
  }

  function roleOf(el) {
    const explicit = attrOf(el, 'role');
    if (explicit) return explicit;
    const tag = tagOf(el);
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON': return 'button';
      case 'SELECT': return 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'SUMMARY': return 'button';
      case 'INPUT': {
        const t = (attrOf(el, 'type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
        if (t === 'range') return 'slider';
        return 'textbox';
      }
      default:
        if (editableOf(el)) return 'textbox';
        return 'generic';
    }
  }

  function cssPath(el) {
    if (!(el instanceof Element)) return null;
    if (idOf(el)) return '#' + (window.CSS ? CSS.escape(idOf(el)) : idOf(el));
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && nodeTypeOf(node) === 1 && depth < 4) {
      let part = tagOf(node).toLowerCase();
      const parent = parentElementOf(node);
      // The top of a shadow tree has no parent ELEMENT but does have siblings, and the path
      // ends there: it is a selector for that root, which is what the target resolver runs
      // inside every root when the document itself has no match.
      const top = parentNodeOf(node);
      const siblings = parent ? childrenOf(parent) : (top && nodeTypeOf(top) === 11 ? childrenOf(top) : null);
      if (siblings) {
        const own = tagOf(node);
        const sameTag = Array.prototype.filter.call(siblings, c => tagOf(c) === own);
        if (sameTag.length > 1) {
          part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
        }
      }
      parts.unshift(part);
      if (idOf(node)) { parts[0] = '#' + (window.CSS ? CSS.escape(idOf(node)) : idOf(node)); break; }
      node = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function currentValue(el) {
    if (editableOf(el)) return (innerTextOf(el) || '').slice(0, 500);
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return el.checked;
    if ('value' in el && typeof el.value === 'string') return el.value.slice(0, 500);
    return undefined;
  }

  function describe(el) {
    const d = {
      ref: refFor(el),
      role: roleOf(el),
      name: accessibleName(el).slice(0, 160),
      tag: tagOf(el).toLowerCase(),
      type: attrOf(el, 'type') || undefined,
      selector: cssPath(el)
    };
    // A selector for an element inside a shadow root only means something inside that
    // root; naming the host says so, and where to look.
    const host = shadowHostOf(el);
    if (host) d.shadowHost = hostLabel(host);
    return d;
  }

  // What to print for a host so that it can be passed back as `root` or `within`: its
  // selector when that selector finds this host first, otherwise its ref. A path is cut at
  // four levels, so two copies of one component under look-alike parents get one label, and
  // `within` with it would reach the first copy for both. A ref names the element itself and
  // is accepted wherever a selector is.
  let hostLabels = new Map();
  function hostLabel(host) {
    let label = hostLabels.get(host);
    if (label !== undefined) return label;
    label = cssPath(host);
    try {
      if (!label || queryOrShadowFirst(document, label) !== host) label = refFor(host);
    } catch (e) {
      label = refFor(host);
    }
    hostLabels.set(host, label);
    return label;
  }

  function describeFull(el, vis) {
    const d = describe(el);
    d.visible = vis;
    d.enabled = isEnabled(el);
    if (isReadOnly(el)) d.readonly = true;
    const v = currentValue(el);
    if (v !== undefined) d.value = v;
    if (attrOf(el, 'aria-expanded') != null) d.expanded = attrOf(el, 'aria-expanded');
    return d;
  }

  // ---- page paint/health diagnostics ----------------------------------------
  // Distinguishes "page genuinely empty" from "page exists but is not painted"
  // (window unfocused/minimized -> Firefox defers layout, body measures 0x0) and
  // from "present but hidden via CSS" (e.g. an anti-FOUC body{display:none}).
  function pageState() {
    const out = {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      focused: document.hasFocus(),
      visibility: document.visibilityState
    };
    try {
      const body = document.body;
      const html = document.documentElement;
      const br = body ? body.getBoundingClientRect() : null;
      out.bodyW = br ? Math.round(br.width) : 0;
      out.bodyH = br ? Math.round(br.height) : 0;
      const bodyCs = body ? getComputedStyle(body) : null;
      const htmlCs = html ? getComputedStyle(html) : null;
      out.hiddenByCss = !!((bodyCs && bodyCs.display === 'none') ||
                           (htmlCs && htmlCs.display === 'none') ||
                           (bodyCs && bodyCs.visibility === 'hidden'));
      out.painted = out.bodyW > 0 && out.bodyH > 0 && !out.hiddenByCss;
      if (!out.painted) {
        out.warning = out.hiddenByCss
          ? 'Page content exists but is hidden by CSS (display:none on body/html — e.g. an anti-FOUC guard). The DOM is intact; this is not an empty page.'
          : 'Page is not laid out (document measures 0x0): its window is in the background, where Firefox defers layout. Results read from the DOM still hold: text, snapshot elements, page_act steps and page_eval; element sizes, visibility checks and screenshots may not. Stay in this background tab. Last resort, only if a step fails because an element has no size: tabs action="activate" lays the page out, but it brings the tab to the front of the user\'s window.';
      }
    } catch (e) {
      out.stateError = String((e && e.message) || e);
    }
    return out;
  }
  self.pageState = pageState;

  const INTERACTIVE_SELECTOR = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=combobox]',
    '[role=textbox]', '[role=searchbox]', '[role=menuitem]', '[role=menuitemcheckbox]',
    '[role=tab]', '[role=switch]', '[role=option]', '[role=slider]',
    '[contenteditable=""]', '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(', ');

  function collectIn(scope, trees) {
    const found = queryDeep(scope, INTERACTIVE_SELECTOR, trees);
    // de-dup while preserving order
    const seen = new Set();
    const out = [];
    for (const el of found) {
      if (seen.has(el)) continue;
      seen.add(el);
      out.push(el);
    }
    return out;
  }

  // A scope that was ASKED FOR but cannot be resolved must never silently widen
  // back to the whole document: the container it names (a modal, a row) may have
  // closed, and the same accessible name elsewhere on a live authenticated page
  // is a DIFFERENT element. Unresolvable scope => zero elements, always.
  function collect(root) {
    const info = resolveScopeInfo(root);
    if (info.given && !info.el) return [];
    return collectIn(info.el || document);
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function nameMatches(name, wanted) {
    if (!name) return false;
    const b = String(wanted == null ? '' : wanted).trim().toLowerCase();
    if (!b) return false; // empty target must not match everything
    const a = name.trim().toLowerCase();
    return a === b || a.indexOf(b) !== -1;
  }

  // ---- target resolution ---------------------------------------------------
  // Accepts {ref}, {selector}, {text, role?}, or the unified {target} which is
  // tried as: a live ref ("e5") -> a CSS selector -> an accessible-name text
  // match. Disambiguators: {within} (ref or selector scoping the search),
  // {nth} (0-based pick among matches), {enabled_only} (drop disabled matches).
  // Resolve a `within` scope to {given, el, invalid, why}. The three outcomes are
  // deliberately distinct: NOT GIVEN (search the document), GIVEN-AND-FOUND (search
  // that subtree), GIVEN-BUT-MISSING (search NOTHING; see collect/resolveAll). A
  // malformed selector is reported apart from an absent container: they call for
  // opposite next moves (fix the selector vs. re-snapshot), and collapsing them
  // sends the agent into a re-snapshot loop over a selector that can never parse.
  function resolveScopeInfo(within) {
    if (within === undefined || within === null) return { given: false, el: null };
    const s = String(within);
    if (!s.trim()) return { given: true, el: null, invalid: true, why: 'the scope is an empty string' };
    if (/^e\d+$/.test(s)) {
      const el = self.refs[s];
      return { given: true, el: (el && el.isConnected) ? el : null };
    }
    try {
      return { given: true, el: queryOrShadowFirst(document, s) };
    } catch (e) {
      return { given: true, el: null, invalid: true, why: 'invalid CSS selector: ' + ((e && e.message) || e) };
    }
  }
  function resolveScope(within) { return resolveScopeInfo(within).el; }

  function resolveAll(t) {
    t = t || {};
    // Same rule as collect(): an unresolvable `within` yields NO matches (never
    // a document-wide search); see scopeMissHint for what the caller reports.
    const info = resolveScopeInfo(t.within);
    if (info.given && !info.el) return [];
    const scope = info.el || document;
    let matched = [];
    // One scan of the scope for shadow roots, shared by every query this call makes.
    const trees = lazyTrees(scope);

    function byText(text, role) {
      return collectIn(scope, trees).filter(el => {
        if (role && roleOf(el) !== role) return false;
        return nameMatches(accessibleName(el), text);
      });
    }

    if (t.ref) {
      const el = self.refs[t.ref];
      matched = (el && el.isConnected) ? [el] : [];
    } else if (t.selector) {
      try { matched = queryOrShadow(scope, t.selector, trees); }
      catch (e) { matched = []; }
    } else if (t.target) {
      // `target` outranks `text`: a step can carry BOTH (e.g. a fill whose
      // `text` was meant as the value-alias) and must not have its resolution
      // hijacked by the accessible-name field.
      const target = String(t.target);
      if (/^e\d+$/.test(target) && self.refs[target] && self.refs[target].isConnected) {
        matched = [self.refs[target]];
      } else {
        let cssMatches = null;
        try { cssMatches = queryOrShadow(scope, target, trees); }
        catch (e) { cssMatches = null; }
        matched = (cssMatches && cssMatches.length > 0) ? cssMatches : byText(target, t.role);
      }
    } else if (t.text) {
      matched = byText(t.text, t.role);
    }

    // A resolved scope must CONTAIN the match. The ref paths above look elements up
    // in self.refs, which spans the whole document; without this a `within` would be
    // silently ignored for refs (the targeting mode page_snapshot hands out first),
    // so {ref of the row's Delete, within: "#confirm-modal"} would click the row.
    if (info.el) matched = matched.filter(el => deepContains(info.el, el));

    if (t.enabled_only || t.enabledOnly) matched = matched.filter(isEnabled);
    if (t.nth !== undefined && t.nth !== null) {
      const i = Number(t.nth);
      matched = (i >= 0 && i < matched.length) ? [matched[i]] : [];
    }
    return matched;
  }
  self.resolveAll = resolveAll;

  // Zero matches because the `within` container itself is gone. resolveAll/collect
  // refuse to widen the search to the document in that case, so the zero is a
  // deliberate refusal, not "the element disappeared"; say which, or the agent
  // draws the wrong conclusion (and a re-issue without `within` would click a
  // same-named element elsewhere on the live page).
  function scopeMissHint(args) {
    if (!args) return null;
    const info = resolveScopeInfo(args.within);
    if (!info.given || info.el) return null;
    const s = String(args.within);
    if (info.invalid) {
      return 'scope not usable: within "' + s + '" — ' + info.why + '. Nothing was searched and nothing was ' +
        'acted on. Fix the selector (this is plain CSS: jQuery extensions like :contains() and :has(...) with ' +
        'text predicates do not parse here — match by ref, id/class, or use `text` for accessible-name matching).';
    }
    const why = /^e\d+$/.test(s)
      ? 'that snapshot ref is stale — refs are cleared on navigation/reload, and a removed element no longer resolves'
      : 'no element in the current document matches that selector';
    return 'scope not found: within "' + s + '" — ' + why + '. The search was NOT widened to the whole page ' +
      '(a scoped target must never fall through to a same-named element outside its container), so nothing ' +
      'matched and nothing was acted on. Re-run page_snapshot to see the current DOM — the container may have ' +
      'closed/re-rendered — or drop `within` if you really do mean a page-wide match.';
  }
  self.scopeMissHint = scopeMissHint;

  // A target written as a snapshot ref ("e5") that no longer resolves is almost
  // always STALE: refs live on `window` for the life of a document and are wiped
  // on navigation/reload (background re-injects a fresh toolkit). Distinguish that
  // from a genuinely-wrong selector so the agent re-snapshots instead of assuming
  // the element vanished. Returns a message string, or null when neither the scope
  // nor a ref-shaped target explains the miss (so callers fall back to their
  // generic "not found"). This is the shared diagnostic channel: every method that
  // resolves a target consults it on zero matches.
  function staleRefHint(args) {
    if (!args) return null;
    const scopeMiss = scopeMissHint(args);
    if (scopeMiss) return scopeMiss; // the scope explains the miss; the target was never even searched for
    const cands = [args.ref, args.target];
    for (const c of cands) {
      if (c == null) continue;
      const s = String(c);
      if (!/^e\d+$/.test(s)) continue;
      const el = self.refs[s];
      if (!el) {
        return 'stale ref "' + s + '": snapshot refs are cleared on navigation/reload and no "' + s +
          '" exists in the current document — re-run page_snapshot for fresh refs, or target by CSS selector / visible text.';
      }
      if (!el.isConnected) {
        return 'stale ref "' + s + '": that element was removed from the page (detached after a re-render) — ' +
          're-run page_snapshot, or target by CSS selector / visible text.';
      }
      // The ref is LIVE and the container IS there: the only thing that can still zero the
      // match is resolveAll's containment filter. That is the one miss the agent can act on
      // straight away, so never let it surface as the generic "no element matched", which
      // reads as "re-snapshot" (pointless: the ref is good) or "drop the scope" (dangerous:
      // it would then hit the same-named twin the scope was there to exclude).
      const scope = resolveScopeInfo(args.within);
      if (scope.el && !deepContains(scope.el, el)) {
        const d = describe(el);
        return 'ref "' + s + '" is a live element (' + d.role + (d.name ? ' "' + d.name + '"' : '') +
          ') but it is NOT inside within "' + String(args.within) + '" — the scoped search therefore matched ' +
          'nothing and nothing was acted on. Either drop `within` (if that element IS the one you mean), or ' +
          'target something inside the container (re-run page_snapshot with root="' + String(args.within) +
          '" to see what is in there).';
      }
    }
    return null;
  }
  self.staleRefHint = staleRefHint;

  // Resolve a target, scroll it into view, and report its bounding box (CSS px,
  // both viewport-relative and page-absolute); the basis for an element-only
  // screenshot. Async so a couple of animation frames pass (smooth-scroll /
  // layout) before we read the box.
  self.rect = async function (args) {
    args = args || {};
    const matched = resolveAll(args);
    if (matched.length === 0) {
      return { ok: false, error: staleRefHint(args) || 'no element matches', matchCount: 0, target: targetEcho(args) };
    }
    if (matched.length > 1 && (args.nth === undefined || args.nth === null)) {
      return { ok: false, matchCount: matched.length, target: targetEcho(args),
        error: 'matched ' + matched.length + ' elements — pass a more specific selector (or nth) to pick one' };
    }
    const el = matched[0];
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
    await new Promise(function (r) {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { requestAnimationFrame(r); });
      else setTimeout(r, 32);
    });
    const r = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return {
      ok: true,
      matchCount: matched.length,
      dpr: dpr,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      page: { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height },
      view: { x: r.left, y: r.top, w: r.width, h: r.height },
      target: describe(el)
    };
  };

  function dispatchPointerClick(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignore */ } }
    const seq = ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    for (const type of seq) {
      let ev;
      const isPointer = type.indexOf('pointer') === 0;
      try {
        ev = isPointer ? new PointerEvent(type, base) : new MouseEvent(type, base);
      } catch (e) {
        try { ev = new MouseEvent(isPointer ? 'mousedown' : type, base); } catch (e2) { ev = null; }
      }
      if (ev) el.dispatchEvent(ev);
    }
  }

  const DIALOG_SELECTOR = '[role=dialog], dialog[open], .modal.show, .gl-modal';
  function dialogCount(trees) {
    let n = qsa(document, DIALOG_SELECTOR).length;
    for (let i = 0; i < trees.length; i++) n += qsa(trees[i].root, DIALOG_SELECTOR).length;
    return n;
  }

  // The page's total element count; the cheapest honest "how much content is
  // here" primitive, and the one that turns "domChanged: true" into "+24 nodes". A
  // LIVE HTMLCollection's length, NOT querySelectorAll('*'), which would allocate a
  // full static NodeList on every read. Never throws: a measurement must not be able
  // to fail the step it is measuring.
  //
  // Shadow roots count too, but only the ones a walk has already entered: finding the rest
  // would take a pass over the whole document on every measurement. invoke() makes that
  // pass before each call, so a root that exists is known before the call is measured.
  //
  // A root's count is the length of the list the walk made when it looked for hosts in it
  // (ShadowRoot has no live collection to ask), so the count at the start of a call costs
  // nothing more. `recount` asks every known root again, once per call, at its end.
  function elementCount(recount) {
    try {
      let n = document.getElementsByTagName('*').length;
      knownRoots.forEach(function (count, root) {
        const host = root.host;
        if (!host || !host.isConnected) { knownRoots.delete(root); return; }
        if (recount) {
          count = qsa(root, '*').length;
          knownRoots.set(root, count);
        }
        n += count;
      });
      return n;
    } catch (e) {
      return undefined;
    }
  }

  // ---- click state confirmation --------------------------------------------
  // A click that toggled the filter and a click that landed on nothing look
  // IDENTICAL at the event layer: dispatchEvent always returns. Filter sidebars
  // are where that gap costs the most; the checkbox is wrapped in a styled
  // <label>, its <input> is hidden or not rendered until the section expands,
  // and a silent no-op means the agent reads an UNFILTERED result set and
  // reports the wrong "cheapest". So: find the control the click was aiming at,
  // read its state before AND after, and refuse to call a toggle "ok" when
  // nothing moved. (Mirrors fill()'s valueReverted contract: a control that did
  // not take the change is ok:false, not a success with a footnote.)

  const CHECKED_ROLES = {
    checkbox: 1, radio: 1, switch: 1, menuitemcheckbox: 1, menuitemradio: 1
  };
  const CHECKED_ROLE_SELECTOR =
    '[role=checkbox],[role=radio],[role=switch],[role=menuitemcheckbox],[role=menuitemradio]';

  function isNativeToggle(n) {
    return !!(n && n.tagName === 'INPUT' && (n.type === 'checkbox' || n.type === 'radio'));
  }

  // The state-bearing control behind a click target. A click almost never lands
  // ON the <input> in a modern filter UI; it lands on the <label>, on a styled
  // <span> inside it, or on a div carrying role="checkbox". Returns null when the
  // target is not toggle-shaped at all (ordinary buttons/links take no penalty),
  // or {missingFor} when a <label for=...> names an id that is not in the
  // document; the virtualized-filter shape, which can never toggle anything.
  function controlFor(el) {
    if (!el || nodeTypeOf(el) !== 1) return null;
    if (isNativeToggle(el)) return { el: el, kind: 'native', via: 'self' };
    const role = attrOf(el, 'role');
    if (role && CHECKED_ROLES[role] && attrOf(el, 'aria-checked') != null) {
      return { el: el, kind: 'aria', via: 'self' };
    }
    const label = el.tagName === 'LABEL' ? el : (el.closest ? el.closest('label') : null);
    if (label) {
      let ctl = null;
      try { ctl = label.control || null; } catch (e) { ctl = null; }
      const forId = attrOf(label, 'for');
      if (!ctl && forId) {
        try { ctl = rootOf(label).getElementById(forId); } catch (e) { ctl = null; }
        if (!ctl) return { missingFor: forId, label: label };
      }
      if (!ctl) { try { ctl = label.querySelector('input[type=checkbox], input[type=radio]'); } catch (e) { ctl = null; } }
      if (isNativeToggle(ctl)) return { el: ctl, kind: 'native', via: 'label' };
      if (ctl && CHECKED_ROLES[attrOf(ctl, 'role')] && attrOf(ctl, 'aria-checked') != null) {
        return { el: ctl, kind: 'aria', via: 'label' };
      }
    }
    // A host that wraps its native input in a shadow root (a component library's checkbox)
    // is a descendant case too.
    let inner = null;
    try { inner = queryDeep(el, 'input[type=checkbox], input[type=radio]'); }
    catch (e) { inner = null; }
    if (inner && inner.length === 1) return { el: inner[0], kind: 'native', via: 'descendant' };
    let ariaAnc = null;
    try { ariaAnc = closestUp(el, CHECKED_ROLE_SELECTOR); } catch (e) { ariaAnc = null; }
    if (ariaAnc && attrOf(ariaAnc, 'aria-checked') != null) {
      return { el: ariaAnc, kind: 'aria', via: 'ancestor' };
    }
    return null;
  }

  function readChecked(ctl) {
    if (!ctl || !ctl.el) return undefined;
    if (ctl.kind === 'native') return !!ctl.el.checked;
    const v = attrOf(ctl.el, 'aria-checked');
    return v === 'true' ? true : (v === 'false' ? false : undefined);
  }

  // The confirm poll below holds a control it resolved BEFORE the click, and a
  // framework routinely answers a click by REPLACING that node (a key change, a
  // list re-render, an innerHTML rewrite). Reading the detached original forever
  // would report a click that worked as one that changed nothing: the exact
  // false negative this whole check exists to prevent, inverted. So re-resolve
  // whenever the node has left the document; by id first (the stable handle
  // across a re-render), then by re-running resolution from the click target.
  function refreshControl(ctl, target) {
    if (!ctl || !ctl.el || ctl.el.isConnected) return ctl;
    const id = ctl.el.id;
    if (id) {
      let fresh = null;
      // the control left its tree, so the tree to look in is the one the click target is in
      try { fresh = (target && target.isConnected ? rootOf(target) : document).getElementById(id); }
      catch (e) { fresh = null; }
      if (fresh) {
        return { el: fresh, kind: ctl.kind, via: ctl.via, reresolved: 'id' };
      }
    }
    if (target && target.isConnected) {
      const again = controlFor(target);
      if (again && again.el) {
        again.reresolved = 'target';
        return again;
      }
    }
    return ctl; // genuinely gone; the caller reports `detached` rather than a no-op
  }

  // Why a click can land on nothing. Computed LAZILY; only once a click has
  // turned out to change nothing, so a hit-test false positive (a transparent
  // overlay that forwards clicks, a mid-animation element) can never block a
  // click that would have worked. Diagnosis only, never a gate.
  function collapsedAncestor(el) {
    let n = parentUp(el);
    let depth = 0;
    while (n && n.nodeType === 1 && depth < 12) {
      try {
        if (n.tagName === 'DETAILS' && !n.open) {
          return { reason: 'inside a closed <details> section', selector: cssPath(n) };
        }
        if (attrOf(n, 'hidden') !== null) {
          return { reason: 'inside an element carrying the [hidden] attribute', selector: cssPath(n) };
        }
        if (attrOf(n, 'aria-hidden') === 'true') {
          return { reason: 'inside an aria-hidden="true" subtree', selector: cssPath(n) };
        }
        const cs = window.getComputedStyle(n);
        if (cs && cs.display === 'none') {
          return { reason: 'inside a display:none ancestor', selector: cssPath(n) };
        }
        if (cs && (cs.overflow === 'hidden' || cs.overflowY === 'hidden') &&
            n.clientHeight === 0 && n.scrollHeight > 0) {
          return {
            reason: 'inside a collapsed (height:0, overflow:hidden) ancestor — a section/accordion that is not expanded',
            selector: cssPath(n)
          };
        }
      } catch (e) { /* ignore */ }
      n = parentUp(n);
      depth++;
    }
    return null;
  }

  function reachability(el) {
    const out = {};
    let r = null;
    try { r = el.getBoundingClientRect(); } catch (e) { r = null; }
    if (r) out.rect = { w: Math.round(r.width), h: Math.round(r.height) };
    const collapsed = collapsedAncestor(el);
    if (collapsed) out.collapsedAncestor = collapsed;
    if (r && (r.width === 0 || r.height === 0)) {
      out.reachable = false;
      out.why = 'the element measures 0x0 — it is clipped or collapsed, so a click at its centre point lands nowhere';
      return out;
    }
    if (!r || typeof document.elementFromPoint !== 'function') return out; // unknown; claim nothing
    // Capability probe: a real layout engine always answers for (0,0). Without
    // one (jsdom, an unpainted window) elementFromPoint reports null/undefined
    // for EVERY point, which would turn every no-op into a bogus "clipped".
    let probe;
    try { probe = document.elementFromPoint(0, 0); } catch (e) { return out; }
    if (probe === undefined || probe === null) return out;
    let hit;
    try {
      const cx = Math.min(Math.max(r.left + r.width / 2, 0), Math.max(0, (window.innerWidth || 0) - 1));
      const cy = Math.min(Math.max(r.top + r.height / 2, 0), Math.max(0, (window.innerHeight || 0) - 1));
      // Inside a shadow root the document's answer is the host, not the element under the
      // point, so ask the tree the element lives in.
      const tree = rootOf(el);
      hit = (typeof tree.elementFromPoint === 'function' ? tree : document).elementFromPoint(cx, cy);
    } catch (e) { return out; }
    if (hit === undefined) return out;
    if (hit === null) {
      out.reachable = false;
      out.why = 'nothing is painted at the element\'s centre point — it is scrolled out of view or clipped by an overflow:hidden ancestor';
      return out;
    }
    if (hit === el || deepContains(el, hit) || deepContains(hit, el)) {
      out.reachable = true;
      return out;
    }
    let cs = null;
    try { cs = window.getComputedStyle(hit); } catch (e) { /* ignore */ }
    if (cs && cs.pointerEvents === 'none') { out.reachable = true; return out; }
    out.reachable = false;
    out.occludedBy = describe(hit);
    out.why = 'another element is painted on top of it (' + roleOf(hit) + ' "' +
      accessibleName(hit).slice(0, 60) + '"), so the click landed on that instead';
    return out;
  }

  function clickNoOpMessage(ctl, res, checkedAfter) {
    let msg = 'clicked, but the control did not change state: ' +
      (ctl.kind === 'native' ? '.checked' : 'aria-checked') + ' is still ' +
      String(checkedAfter) + ' after the click settled';
    const reach = res.reachability || {};
    if (reach.collapsedAncestor) {
      msg += ' — the target is ' + reach.collapsedAncestor.reason + ' (' +
        reach.collapsedAncestor.selector + '). Expand that section first, re-run page_snapshot, then click again.';
    } else if (reach.reachable === false) {
      msg += ' — ' + reach.why + '.';
    } else if (res.structuralChange) {
      msg += '. The page DID re-render, so the site may apply this filter some other way — verify the ' +
        'result count / URL before assuming it applied.';
    } else {
      msg += ' and no DOM structure changed, so the click had no effect. The site probably binds its ' +
        'handler elsewhere or needs the section expanded first. Alternatives that often work: set the ' +
        'state directly with action="check" (value true/false), or drive the same filter through its ' +
        'URL parameter / a plain input on the page.';
    }
    return msg;
  }

  // ---- public methods ------------------------------------------------------

  self.snapshot = function (args) {
    args = args || {};
    // collect() refuses to widen an unresolvable `root` to the document, so without
    // this the snapshot would come back an honest-looking empty list and the server
    // would misdiagnose it ("page may still be loading"). Say the root is missing.
    const rootInfo = resolveScopeInfo(args.root);
    if (rootInfo.given && !rootInfo.el) {
      return {
        ok: false,
        pageState: pageState(),
        error: 'root not found: "' + String(args.root) + '" — ' +
          (rootInfo.invalid ? rootInfo.why : 'no element in the current document matches that selector') +
          '. The snapshot was NOT widened to the whole page (an empty list would have read as "nothing on the ' +
          'page"). Drop `root` to snapshot the document, or re-run without it to find the container\'s new form.'
      };
    }
    const max = args.max || 150;
    const includeHidden = !!args.includeHidden;
    const dedupe = args.dedupe !== false;

    if (args.mode === 'records') {
      // Ahead of collect(): a listing page's records have nothing to do with its
      // interactive-element scan, and that scan is the expensive part.
      return recordsSnapshot(args, pageState(), rootInfo);
    }

    const all = collect(args.root);
    const state = pageState();

    if (args.mode === 'forms') {
      return formsSnapshot(all, state, max);
    }

    const items = [];
    let considered = 0;
    const groups = new Map(); // dedupe key -> first item index
    let deduped = 0;
    for (const el of all) {
      const vis = isVisible(el);
      if (!includeHidden && !vis) continue;
      considered++;
      const d = describeFull(el, vis);
      if (dedupe) {
        // Collapse runs of same-role+name elements (e.g. 450 identical grid
        // buttons) so duplicates don't spend the element cap.
        const key = d.role + '|' + d.name + '|' + d.tag + '|' + (d.enabled ? '1' : '0');
        if (d.name && groups.has(key)) {
          const first = groups.get(key);
          first.dupCount = (first.dupCount || 1) + 1;
          if (!first.dupLastRef || true) first.dupLastRef = d.ref;
          deduped++;
          continue;
        }
        if (d.name) groups.set(key, d);
      }
      if (items.length < max) items.push(d); else break;
    }
    return {
      ok: true,
      pageState: state,
      count: items.length,
      candidates: includeHidden ? all.length : considered,
      dedupedDuplicates: deduped,
      truncated: considered > items.length + deduped,
      elements: items
    };
  };

  // Structured view of form controls: radio/checkbox groups collapsed by name
  // with options + current selection, inputs with values, buttons with state.
  function formsSnapshot(all, state, max) {
    const radioGroups = new Map();
    const checkboxGroups = new Map();
    const hostKeys = new Map();   // shadow host -> a number, so a group key can name its tree
    const inputs = [];
    const selects = [];
    const buttons = [];
    const other = [];
    for (const el of all) {
      if (!isVisible(el)) continue;
      const tag = el.tagName;
      if (tag === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
        const map = el.type === 'radio' ? radioGroups : checkboxGroups;
        // A group is the controls of one name in one tree: a radio group never spans a
        // shadow root's edge, so two copies of a component are two groups of the same name.
        const host = shadowHostOf(el);
        const name = el.name || '(unnamed)';
        if (host && !hostKeys.has(host)) hostKeys.set(host, hostKeys.size + 1);
        const key = (host ? hostKeys.get(host) : 0) + '|' + name;
        if (!map.has(key)) map.set(key, { name: name, host: host, options: [] });
        map.get(key).options.push({
          ref: refFor(el), value: el.value, label: accessibleName(el).slice(0, 80),
          checked: el.checked, enabled: isEnabled(el)
        });
      } else if (tag === 'SELECT') {
        selects.push({
          ref: refFor(el), label: accessibleName(el).slice(0, 80),
          selected: el.value,
          options: Array.prototype.slice.call(el.options, 0, 30).map(o => o.text.trim().slice(0, 60)),
          enabled: isEnabled(el)
        });
      } else if (tag === 'INPUT' || tag === 'TEXTAREA' || editableOf(el)) {
        const role = roleOf(el);
        if (role === 'button') {
          buttons.push({ ref: refFor(el), label: accessibleName(el).slice(0, 80), enabled: isEnabled(el) });
        } else {
          inputs.push({
            ref: refFor(el), label: accessibleName(el).slice(0, 80),
            type: el.type || (editableOf(el) ? 'contenteditable' : tag.toLowerCase()),
            value: (currentValue(el) === undefined ? '' : String(currentValue(el))).slice(0, 120),
            required: !!el.required, enabled: isEnabled(el),
            readonly: isReadOnly(el) || undefined
          });
        }
      } else if (tag === 'BUTTON' || roleOf(el) === 'button') {
        buttons.push({ ref: refFor(el), label: accessibleName(el).slice(0, 80), enabled: isEnabled(el) });
      } else if (other.length < 20) {
        other.push(describe(el));
      }
    }
    const toGroups = (map) => Array.from(map.values()).map((g) => {
      const out = {
        name: g.name,
        options: g.options,
        selected: g.options.filter(o => o.checked).map(o => o.value)
      };
      if (g.host) out.shadowHost = hostLabel(g.host);
      return out;
    });
    return {
      ok: true,
      mode: 'forms',
      pageState: state,
      radioGroups: toGroups(radioGroups),
      checkboxGroups: toGroups(checkboxGroups),
      inputs: inputs.slice(0, max),
      selects: selects,
      buttons: buttons.slice(0, max),
      other: other
    };
  }

  // ---- records: structured extraction from repeated cards ------------------
  // Listing pages (product grids, marketplace search results) are the one shape
  // where the obvious move, two querySelectorAll calls zipped by index, is
  // reliably WRONG: the arrays drift the moment one card contributes a different
  // number of matches than another, and a card that embeds a variant switcher
  // carries several price nodes, so the "price" that lands next to a title can
  // belong to a different capacity entirely. Nothing here reads outside ONE card
  // element, so a field can never be sourced from a sibling; where a card is
  // genuinely ambiguous it is REPORTED as such instead of silently picked; and
  // when no repeated pattern is found with confidence the answer is a refusal,
  // not noise dressed as data.

  function reEscape(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  const CURRENCY_TOKENS = ['zł', 'PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'Kč', 'HUF', 'Ft',
    'SEK', 'NOK', 'DKK', 'UAH', 'RON', 'BGN', 'TRY', 'JPY', 'CNY', 'CAD', 'AUD',
    '€', '$', '£', '¥', '₴', '₽', '₺', '₹'];
  const CUR_ALT = CURRENCY_TOKENS.map(reEscape).join('|');
  // Thousands separators include the space family (Polish/French grouping uses
  // NBSP and NNBSP, which look identical to a normal space in a screenshot).
  const NUM_ALT = '\\d{1,3}(?:[ \\u00a0\\u202f\\u2009.,]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';
  // A number is only a price when a currency sits on one side of it; a bare
  // "14" (capacity, review count, rank) must never be harvested as money.
  const PRICE_RE = new RegExp(
    '(' + CUR_ALT + ')\\s*(' + NUM_ALT + ')|(' + NUM_ALT + ')\\s*(' + CUR_ALT + ')', 'gi');

  function hasPrice(text) {
    if (!text) return false;
    PRICE_RE.lastIndex = 0;
    return PRICE_RE.test(text);
  }

  // "1 199,00" (PL) / "$1,199.00" (US) / "1.199,00" (DE) all mean the same
  // number. Decide the decimal separator from position, never from locale
  // guessing; return null rather than a wrong number when it does not parse.
  function parsePriceNumber(raw) {
    if (raw == null) return null;
    // JS \s already covers NBSP/NNBSP/thin space; the separators PL and FR
    // grouping actually use, and the ones that look like a plain space.
    const s = String(raw).replace(/\s/g, '');
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    let dec = -1;
    if (lastComma >= 0 && lastDot >= 0) {
      dec = Math.max(lastComma, lastDot);           // the LAST one is the decimal point
    } else if (lastComma >= 0) {
      const tail = s.length - lastComma - 1;
      dec = (tail === 1 || tail === 2) ? lastComma : -1;   // 3 trailing digits = grouping
    } else if (lastDot >= 0) {
      const tail = s.length - lastDot - 1;
      dec = (tail === 1 || tail === 2) ? lastDot : -1;
    }
    let intPart = dec >= 0 ? s.slice(0, dec) : s;
    const fracPart = dec >= 0 ? s.slice(dec + 1) : '';
    intPart = intPart.replace(/[.,]/g, '');
    if (!/^\d+$/.test(intPart)) return null;
    if (fracPart && !/^\d+$/.test(fracPart)) return null;
    const n = Number(intPart + (fracPart ? '.' + fracPart : ''));
    return isFinite(n) ? n : null;
  }

  // A struck-through price is the "was" price, not a competing variant; it must
  // not make an otherwise-unambiguous card look ambiguous. Stops at the card so a
  // styled container above it can never mark every price as struck.
  function isStruck(el, stopAt) {
    let n = el;
    let depth = 0;
    while (n && n.nodeType === 1 && depth < 6) {
      const tag = n.tagName;
      if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') return true;
      try {
        const cs = window.getComputedStyle(n);
        const td = String((cs && (cs.textDecorationLine || cs.textDecoration)) || '');
        if (td.indexOf('line-through') !== -1) return true;
      } catch (e) { /* ignore */ }
      if (n === stopAt) break;
      n = parentUp(n);
      depth++;
    }
    return false;
  }

  const PRICE_TEXT_MAX = 48;

  // The OUTERMOST short price-bearing elements in a card. Outermost (not
  // innermost) because sites routinely split one price across spans
  // ("<span>1 199</span><span>,00 zł</span>"), so the parent is the unit that
  // reads correctly; the length cap is what stops the whole card qualifying.
  function priceNodesIn(card) {
    const kept = [];
    let els;
    try { els = queryDeep(card, '*'); } catch (e) { return kept; }
    const limit = Math.min(els.length, 400);
    for (let i = 0; i < limit; i++) {
      const el = els[i];
      const t = textOf(el);
      if (!t || t.length > PRICE_TEXT_MAX) continue;
      if (!hasPrice(t)) continue;
      let covered = false;
      for (let j = 0; j < kept.length; j++) {
        if (deepContains(kept[j], el)) { covered = true; break; }
      }
      if (covered) continue;
      kept.push(el);
    }
    return kept;
  }

  function priceUnitsFrom(node, card) {
    const units = [];
    // When a node holds several price-bearing children (the classic
    // "<del>was</del><span>now</span>" pair) treat each child as its own unit so
    // struck-through classification is per price, not per block.
    const kids = childrenOf(node);
    const matching = [];
    for (let i = 0; i < kids.length; i++) {
      const t = textOf(kids[i]);
      if (t && t.length <= PRICE_TEXT_MAX && hasPrice(t)) matching.push(kids[i]);
    }
    const sources = matching.length >= 2 ? matching : [node];
    for (let s = 0; s < sources.length; s++) {
      const src = sources[s];
      const t = textOf(src);
      const struck = isStruck(src, card);
      const found = pricesIn(t, 4);
      // Labels are worked out after the scan: they run PRICE_RE again, and a nested exec
      // on the shared global regex would move the scan's lastIndex.
      const labels = found.length === 1 ? [lonePriceLabel(src, card)]
        : (holdsHeading(src) ? [] : labelsBetween(t, found));
      for (let f = 0; f < found.length; f++) {
        const m = found[f];
        const cur = m[1] || m[4] || null;
        const value = parsePriceNumber(m[2] || m[3]);
        const u = { text: m[0].trim() };
        if (value !== null) u.value = value;
        if (cur) u.currency = cur;
        if (struck) u.struck = true;
        if (labels[f]) u.label = labels[f];
        units.push(u);
      }
    }
    return units;
  }

  // ---- price labels -------------------------------------------------------------
  // The words printed beside a price inside its card ("z dostawą", "Najniższa cena:",
  // "od", a variant name), so a card with several live prices says which is which. On a
  // marketplace listing where every card shows a price with and without delivery, a bare
  // "AMBIGUOUS" on 62 of 65 rows sent every model in the eval of 2026-10-08 off to scrape
  // the grid with page_eval.
  const PRICE_LABEL_MAX = 40;
  const LABEL_TEXT_MAX = 90;

  function holdsHeading(node) {
    try { return queryDeep(node, 'h1,h2,h3,h4,h5,h6').length > 0; } catch (e) { return true; }
  }

  function pricesIn(text, limit) {
    const out = [];
    PRICE_RE.lastIndex = 0;
    let m;
    while ((m = PRICE_RE.exec(text)) !== null && out.length < (limit || 8)) {
      out.push(m);
      if (m[0].length === 0) PRICE_RE.lastIndex++; // never spin on a zero-width match
    }
    PRICE_RE.lastIndex = 0;
    return out;
  }

  function tidyLabel(s) {
    const t = String(s || '').replace(/\s+/g, ' ')
      .replace(/^[\s:|•·–—,;\/()\[\]-]+|[\s:|•·–—,;\/()\[\]-]+$/g, '').trim();
    if (!t) return '';
    return t.length > PRICE_LABEL_MAX ? t.slice(0, PRICE_LABEL_MAX).trim() + '…' : t;
  }

  // A price alone in its element: the words around it there, else in the nearest of two
  // ancestors whose text still holds this one price and stays short. A wider container
  // would hand this price the words that belong to its neighbour, and one that holds the
  // card's heading would label it with the product's title.
  function lonePriceLabel(src, card) {
    let node = src;
    for (let depth = 0; node && depth < 3; depth++) {
      if (holdsHeading(node)) break;
      const t = textOf(node).replace(/\s+/g, ' ');
      if (t.length > LABEL_TEXT_MAX) break;
      const found = pricesIn(t, 2);
      if (found.length !== 1) break;
      const m = found[0];
      const label = tidyLabel(t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length));
      if (label) return label;
      if (node === card) break;
      node = parentUp(node);
    }
    return '';
  }

  // Several prices in one run of text. Words before the first price and after the last
  // belong to that price. Words between two prices belong to the one before them, unless
  // they end in a colon ("Z dostawą: 47,48 zł"), which introduces the one after.
  function labelsBetween(text, found) {
    const parts = found.map(function () { return []; });
    let prev = 0;
    for (let k = 0; k <= found.length; k++) {
      const end = k < found.length ? found[k].index : text.length;
      const seg = text.slice(prev, end);
      const label = tidyLabel(seg);
      if (label) {
        if (k === 0) parts[0].push(label);
        else if (k === found.length) parts[found.length - 1].push(label);
        else if (/:\s*$/.test(seg)) parts[k].push(label);
        else parts[k - 1].push(label);
      }
      if (k < found.length) prev = found[k].index + found[k][0].length;
    }
    return parts.map(function (p) { return tidyLabel(p.join(' ')); });
  }

  const REDIRECT_PARAMS = ['redirect', 'url', 'u', 'target', 'dest', 'destination'];

  // Sponsored/tracked listings hand out a click-counter URL with the real
  // product URL buried in a query parameter. Passing that through unchanged
  // makes every provenance link in a report point at the tracker.
  // The wrapped value is absolute as often as it is site-root-relative, so both
  // are accepted (and resolved); anything else, a bare id, a flag, or a fragment,
  // is left alone, because inventing a link is worse than reporting the wrapper.
  function unwrapRedirect(href) {
    try {
      const u = new URL(href, location.href);
      for (let i = 0; i < REDIRECT_PARAMS.length; i++) {
        const v = u.searchParams.get(REDIRECT_PARAMS[i]);
        if (!v) continue;
        if (!/^(https?:)?\/\//i.test(v) && v.charAt(0) !== '/') continue;
        try {
          return { href: new URL(v, location.href).href, unwrappedFrom: href };
        } catch (e) { /* unparseable target; keep the wrapper */ }
      }
    } catch (e) { /* not a parseable URL; pass through */ }
    return { href: href };
  }

  function bestLinkIn(card) {
    let links;
    try { links = queryDeep(card, 'a[href]'); } catch (e) { return null; }
    let best = null;
    const limit = Math.min(links.length, 40);
    for (let i = 0; i < limit; i++) {
      const a = links[i];
      const href = a.getAttribute('href');
      if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
      const t = textOf(a);
      let score = Math.min(t.length, 120);
      try { if (a.querySelector('h1,h2,h3,h4,h5,h6')) score += 200; } catch (e) { /* ignore */ }
      try { if (a.closest('h1,h2,h3,h4,h5,h6')) score += 200; } catch (e) { /* ignore */ }
      if (a.getAttribute('aria-label') || a.getAttribute('title')) score += 20;
      if (!best || score > best.score) {
        best = { a: a, score: score, href: href,
                 text: t || a.getAttribute('aria-label') || a.getAttribute('title') || '' };
      }
    }
    return best;
  }

  function cardTitle(card, link) {
    let t = '';
    try {
      const h = queryDeep(card, 'h1,h2,h3,h4,h5,h6')[0];
      if (h) t = textOf(h);
    } catch (e) { /* ignore */ }
    if (!t && link) t = link.text || '';
    if (!t) {
      try {
        const named = queryDeep(card,
          '[itemprop=name],[data-testid*=title],[data-testid*=name],[class*=title],[class*=name]')[0];
        if (named) t = textOf(named);
      } catch (e) { /* ignore */ }
    }
    return t ? t.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  }

  function variantControlsIn(card) {
    try {
      return queryDeep(card,
        'select, input[type=radio], [role=radio], [role=option], [role=listbox], [data-variant]'
      ).length;
    } catch (e) { return 0; }
  }

  function buildRecord(card, index) {
    const rec = { index: index, ref: refFor(card) };
    const link = bestLinkIn(card);
    if (link) {
      let abs = link.href;
      try { abs = new URL(link.href, location.href).href; } catch (e) { /* keep raw */ }
      const un = unwrapRedirect(abs);
      rec.link = un.href;
      if (un.unwrappedFrom) rec.linkUnwrappedFrom = un.unwrappedFrom;
    }
    const title = cardTitle(card, link);
    if (title) rec.title = title;

    const nodes = priceNodesIn(card);
    const units = [];
    for (let i = 0; i < nodes.length; i++) {
      const us = priceUnitsFrom(nodes[i], card);
      for (let j = 0; j < us.length; j++) units.push(us[j]);
    }
    const seen = {};
    const distinct = [];
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      const key = (u.struck ? 'S:' : '') + (u.value !== undefined ? String(u.value) : u.text);
      if (seen[key]) continue;
      seen[key] = 1;
      distinct.push(u);
    }
    const live = distinct.filter(function (u) { return !u.struck; });
    const struck = distinct.filter(function (u) { return !!u.struck; });
    if (distinct.length) rec.prices = distinct;
    if (struck.length) rec.priceWas = struck[0];
    const variants = variantControlsIn(card);
    if (variants) rec.variantControls = variants;

    if (live.length === 1) {
      rec.price = live[0];
    } else if (live.length > 1) {
      rec.price = null;
      rec.ambiguous = true;
      rec.ambiguousReason = live.length + ' different prices sit inside this one card' +
        (variants ? ' and it embeds a variant selector (' + variants + ' control' + (variants === 1 ? '' : 's') +
          '), so which price applies depends on the selected variant' : '') +
        ' — no single price can be attributed to this title. ' +
        (rec.link ? 'Open its own page (' + rec.link + ') to read the real one.'
                  : 'Open the item page to read the real one.');
    } else {
      rec.price = null;
    }

    try {
      const img = queryDeep(card, 'img')[0];
      if (img) {
        let src = img.getAttribute('src') || img.getAttribute('data-src') || '';
        if (!src) {
          const ss = img.getAttribute('srcset') || '';
          src = ((ss.split(',')[0] || '').trim().split(/\s+/)[0]) || '';
        }
        if (src && !/^data:/i.test(src)) {
          let abs = src;
          try { abs = new URL(src, location.href).href; } catch (e) { /* keep raw */ }
          rec.image = { src: abs.slice(0, 300) };
          const alt = (img.getAttribute('alt') || '').trim();
          if (alt) rec.image.alt = alt.slice(0, 120);
        }
      }
    } catch (e) { /* ignore */ }

    rec.text = textOf(card).replace(/\s+/g, ' ').slice(0, 200);
    return rec;
  }

  function normClassKey(el) {
    const cls = el.classList ? Array.prototype.slice.call(el.classList) : [];
    return el.tagName + '|' + cls.slice(0, 6).sort().join('.');
  }

  function childSigKey(el) {
    const kids = childrenOf(el);
    const tags = [];
    for (let i = 0; i < kids.length && i < 8; i++) tags.push(kids[i].tagName);
    return el.tagName + '#' + tags.join(',');
  }

  // textContent, not innerText: scoring touches thousands of nodes and innerText
  // forces a reflow on every one of them.
  function rawText(el) {
    try {
      let t = el.textContent || '';
      // a card that is a custom element keeps its text in a shadow root
      const trees = shadowTreesIn(el);
      for (let i = 0; i < trees.length; i++) t += ' ' + (trees[i].root.textContent || '');
      return t.trim();
    } catch (e) { return ''; }
  }

  function scoreGroup(items) {
    const n = items.length;
    const sampleN = Math.min(n, 12);
    let withLink = 0;
    let withPrice = 0;
    let totalText = 0;
    for (let i = 0; i < sampleN; i++) {
      const it = items[i];
      const t = rawText(it);
      totalText += t.length;
      try { if (queryDeep(it, 'a[href]').length) withLink++; } catch (e) { /* ignore */ }
      if (hasPrice(t)) withPrice++;
    }
    const avgText = totalText / sampleN;
    if (avgText < 12) return { reject: 'items carry almost no text (avg ' + Math.round(avgText) + ' chars) — looks like nav/pagination chrome, not listings' };
    const linkRatio = withLink / sampleN;
    const priceRatio = withPrice / sampleN;
    if (linkRatio < 0.5 && priceRatio < 0.5) {
      return { reject: 'most items have neither a link nor a price (' + Math.round(linkRatio * 100) + '% linked, ' + Math.round(priceRatio * 100) + '% priced)' };
    }
    // What makes a group a LISTING is money, not link count. A footer link matrix
    // out-counts a product grid several times over, so weighting mostly by size
    // (n^1.4, links and prices interchangeable) handed the footer the win;
    // arithmetic worked through on the real shapes, then pinned by
    // footer-link-matrix.html. Hence: a softer size exponent, and prices as a
    // separate MULTIPLIER rather than an alternative to links.
    return {
      score: Math.pow(n, 1.2) * Math.min(avgText, 400) *
             (0.3 + 0.7 * linkRatio) * (1 + 2 * priceRatio),
      avgText: Math.round(avgText),
      linkRatio: linkRatio,
      priceRatio: priceRatio
    };
  }

  function detectItemGroups(rootEl) {
    let desc;
    try { desc = qsa(rootEl, '*'); } catch (e) { return { candidates: [], rejected: [] }; }
    // The ROOT itself is a candidate container: with root="#results" the cards are
    // usually its direct children, and querySelectorAll('*') never returns the node
    // it was called on; omitting it made a correctly-scoped call find nothing.
    const nodes = [rootEl];
    const limit = Math.min(desc.length, RECORDS_NODE_MAX);
    for (let i = 0; i < limit; i++) nodes.push(desc[i]);
    // The document is looked at up to the budget and no further, with or without shadow roots.
    if (desc.length > RECORDS_NODE_MAX) limitHit.records = true;
    // A shadow root is a container like any element: a grid of cards inside a component
    // is its children. They share the budget above, so a page full of roots is bounded
    // the same way a page full of elements is, and a root the budget cut is reported.
    const trees = shadowTreesIn(rootEl);
    for (let t = 0; t < trees.length; t++) {
      const inside = qsa(trees[t].root, '*');
      if (nodes.length + 1 + inside.length > RECORDS_NODE_MAX) limitHit.recordsShadow = true;
      if (nodes.length >= RECORDS_NODE_MAX) break;
      nodes.push(trees[t].root);
      for (let i = 0; i < inside.length && nodes.length < RECORDS_NODE_MAX; i++) nodes.push(inside[i]);
    }
    const groupsFound = [];
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const kids = childrenOf(el);
      if (!kids || kids.length < 3 || kids.length > 400) continue;
      // Two independent groupings: by tag+class (the common case) and by
      // tag+child-tag-signature (sites that mint a unique class per card).
      const keyers = [normClassKey, childSigKey];
      for (let k = 0; k < keyers.length; k++) {
        const buckets = {};
        for (let j = 0; j < kids.length; j++) {
          const key = keyers[k](kids[j]);
          if (!buckets[key]) buckets[key] = [];
          buckets[key].push(kids[j]);
        }
        let best = null;
        for (const key in buckets) {
          if (!Object.prototype.hasOwnProperty.call(buckets, key)) continue;
          if (!best || buckets[key].length > best.length) best = buckets[key];
        }
        // The two keyers usually agree; keep one entry per distinct group so the
        // runner-up reported to the agent is a genuine alternative, not a twin.
        if (best && best.length >= 3) {
          let dup = false;
          for (let d = 0; d < groupsFound.length; d++) {
            const g = groupsFound[d];
            if (g.container === el && g.items.length === best.length && g.items[0] === best[0]) {
              dup = true;
              break;
            }
          }
          if (!dup) groupsFound.push({ container: el, items: best });
        }
      }
    }
    // Score only the most promising groups; scoring walks each item's subtree.
    groupsFound.sort(function (a, b) { return b.items.length - a.items.length; });
    const candidates = [];
    const rejected = [];
    const considered = Math.min(groupsFound.length, 60);
    for (let i = 0; i < considered; i++) {
      const g = groupsFound[i];
      const s = scoreGroup(g.items);
      if (s.reject) {
        if (rejected.length < 3) {
          rejected.push({ selector: containerPath(g.container), count: g.items.length, why: s.reject });
        }
        continue;
      }
      candidates.push({ container: g.container, items: g.items, score: s.score,
                        avgText: s.avgText, linkRatio: s.linkRatio, priceRatio: s.priceRatio });
    }
    candidates.sort(function (a, b) { return b.score - a.score; });
    return { candidates: candidates, rejected: rejected, groupsSeen: groupsFound.length };
  }

  // A selector for a group's container. A shadow root has no selector of its own, so it is
  // named through its host.
  function containerPath(c) {
    if (c && c.nodeType === 11) return (cssPath(c.host) || 'a component') + ' (shadow root)';
    return cssPath(c);
  }

  function guessItemSelector(items) {
    const first = items[0];
    if (!first) return null;
    const cls = first.classList ? Array.prototype.slice.call(first.classList) : [];
    const shared = cls.filter(function (c) {
      if (!c || /^\d/.test(c)) return false;
      for (let i = 0; i < items.length; i++) {
        if (!items[i].classList || !items[i].classList.contains(c)) return false;
      }
      return true;
    }).slice(0, 3);
    const tag = tagOf(first).toLowerCase();
    if (shared.length) {
      return tag + shared.map(function (c) {
        return '.' + (window.CSS ? CSS.escape(c) : c);
      }).join('');
    }
    const parent = cssPath(first.parentElement);
    return parent ? parent + ' > ' + tag : tag;
  }

  // What the agent passes back to reach `items` again: an item selector, and for cards inside
  // a shadow root the host as `root`, because a selector is tried in the document first and
  // `div` would find the page's own divs. Nothing is handed out that the call it invites
  // would not answer with these same items: a host its own selector does not reach (two
  // elements with one id), or light children of the host that match too, leave only the count.
  function itemHandle(items) {
    const selector = guessItemSelector(items);
    const host = shadowHostOf(items[0]);
    if (!host) return { itemSelector: selector };
    const hostSelector = hostLabel(host);
    let reachable = false;
    try {
      const scope = hostSelector ? resolveScopeInfo(hostSelector) : null;
      if (scope && scope.el === host) {
        const again = queryOrShadow(host, selector);
        reachable = again.length === items.length && again.every(function (el, i) { return el === items[i]; });
      }
    } catch (e) { reachable = false; }
    return reachable ? { root: hostSelector, itemSelector: selector } : { itemSelector: null };
  }

  function recordsSnapshot(args, state, rootInfo) {
    const scopeEl = rootInfo.el || null;
    const searchRoot = scopeEl || document.body || document.documentElement;
    if (!searchRoot) {
      return { ok: false, mode: 'records', pageState: state, error: 'the document has no body to search' };
    }
    const cap = Math.min(Math.max(Number(args.max) || 100, 1), 300);
    const wanted = args.item_selector || args.itemSelector || null;
    let items = null;
    let detection = null;

    if (wanted) {
      let list;
      try {
        list = queryOrShadow(scopeEl || document, wanted);
      } catch (e) {
        return { ok: false, mode: 'records', pageState: state,
          error: 'invalid item_selector "' + wanted + '": ' + ((e && e.message) || e) +
            ' (plain CSS only — :contains()/:has() with text predicates do not parse here)' };
      }
      if (list.length === 0) {
        return { ok: false, mode: 'records', pageState: state,
          error: 'item_selector "' + wanted + '" matched no elements' +
            (scopeEl ? ' inside root "' + String(args.root) + '"' : '') +
            '. Drop item_selector to let the repeated-card pattern be detected automatically, ' +
            'or re-run page_snapshot to see the current DOM.' };
      }
      items = list;
      detection = { method: 'item_selector', itemSelector: wanted };
    } else {
      const found = detectItemGroups(searchRoot);
      if (found.candidates.length === 0) {
        let msg = 'no repeated-card pattern could be identified with confidence on this page';
        if (found.rejected.length) {
          msg += '. The closest repeated groups were rejected: ' +
            found.rejected.map(function (r) {
              return r.count + '× under ' + r.selector + ' (' + r.why + ')';
            }).join('; ');
        }
        msg += '. Rather than return a guess as data: pass item_selector="<css matching ONE card>" ' +
          '(page_snapshot or page_eval will show you the card class), or root="<container>" to scope ' +
          'the search to the listing grid.';
        return { ok: false, mode: 'records', pageState: state, error: msg,
          rejectedCandidates: found.rejected, groupsSeen: found.groupsSeen };
      }
      const best = found.candidates[0];
      items = best.items;
      const handle = itemHandle(best.items);
      detection = {
        method: 'auto',
        score: Math.round(best.score),
        candidatesConsidered: found.candidates.length,
        containerSelector: containerPath(best.container),
        itemSelector: handle.itemSelector,
        avgTextLength: best.avgText,
        linkedShare: Math.round(best.linkRatio * 100) / 100,
        pricedShare: Math.round(best.priceRatio * 100) / 100
      };
      if (handle.root) detection.root = handle.root;
      if (found.candidates.length > 1) {
        const second = itemHandle(found.candidates[1].items);
        detection.runnerUp = { count: found.candidates[1].items.length, selector: second.itemSelector };
        if (second.root) detection.runnerUp.root = second.root;
      }
    }

    const records = [];
    for (let i = 0; i < items.length && records.length < cap; i++) {
      records.push(buildRecord(items[i], i));
    }
    const ambiguous = records.filter(function (r) { return r.ambiguous; }).length;
    const priced = records.filter(function (r) { return r.price; }).length;
    // A short, price-free repeated group IS a real pattern; a related-posts list,
    // a footer nav, a breadcrumb trail all qualify, and returning its rows is
    // honest. But on an article page it is almost certainly not the listing the
    // caller meant, so say the detection is weak instead of letting a confident-
    // looking table stand in for one. (Only for AUTO detection: an explicit
    // item_selector is the caller's own claim about what a card is.)
    if (detection.method === 'auto' && priced === 0 && records.length < 8) {
      detection.lowConfidence =
        'these ' + records.length + ' rows carry no prices, and there are few of them — this ' +
        'may be a related-links / navigation list rather than the listing you meant. Pin the ' +
        'real grid with item_selector="<css for one card>" or root="<container>" if so.';
    }
    return {
      ok: true,
      mode: 'records',
      pageState: state,
      detection: detection,
      count: records.length,
      totalItems: items.length,
      truncated: items.length > records.length,
      ambiguousCount: ambiguous,
      withPrice: priced,
      records: records
    };
  }

  self.click = async function (args) {
    args = args || {};
    const matched = resolveAll(args);
    if (matched.length === 0) {
      const state = pageState();
      const res = { ok: false, error: staleRefHint(args) || 'No element matched', target: targetEcho(args) };
      if (!state.painted) { res.pageState = state; }
      return res;
    }
    const visible = matched.filter(isVisible);
    const actionable = visible.filter(isEnabled);
    const target = actionable[0] || visible[0] || matched[0];
    const vis = isVisible(target);
    const enabled = isEnabled(target);
    if (!vis) {
      const state = pageState();
      const res = { ok: false, error: state.painted ? 'Element is not visible' : 'Element has no box because the page is not painted', target: describe(target), candidates: matched.length };
      if (!state.painted) res.pageState = state;
      return res;
    }
    if (!enabled) {
      return { ok: false, error: 'Element is disabled', target: describe(target), candidates: matched.length };
    }
    // The roots to watch and to count dialogs in are found once, before the click: a
    // component's own work (a modal, a re-rendered list) happens inside its root, and a
    // document-wide observer never sees it.
    const rootsBefore = shadowTreesIn(document);
    const before = { url: location.href, dialogs: dialogCount(rootsBefore), active: activeDeep(), expanded: attrOf(target, 'aria-expanded') };
    // What state-bearing control is this click aiming at, and where is it now?
    let ctl = controlFor(target);
    const checkedBefore = (ctl && ctl.el) ? readChecked(ctl) : undefined;
    let mutations = 0;
    let childListMutations = 0;
    let attrMutations = 0;
    let nodesAdded = 0;
    let nodesRemoved = 0;
    let checkedAfter = checkedBefore;
    // A mutation RECORD count cannot tell "8 new rows arrived" from "the same
    // 40 rows were re-rendered". Count the element nodes that actually entered and
    // left, so a net delta of 0 against a high added/removed pair reads as a
    // RE-RENDER rather than as new content.
    function countElements(nodeList) {
      let n = 0;
      for (let i = 0; i < nodeList.length; i++) {
        if (nodeList[i] && nodeList[i].nodeType === 1) n++;
      }
      return n;
    }
    const mo = new MutationObserver(list => {
      mutations += list.length;
      for (const m of list) {
        if (m.type === 'childList') {
          childListMutations++;
          nodesAdded += countElements(m.addedNodes);
          nodesRemoved += countElements(m.removedNodes);
        } else attrMutations++;
      }
    });
    const MO_OPTIONS = { childList: true, subtree: true, attributes: true };
    mo.observe(document.documentElement, MO_OPTIONS);
    for (let r = 0; r < rootsBefore.length; r++) {
      try { mo.observe(rootsBefore[r].root, MO_OPTIONS); } catch (e) { /* ignore */ }
    }
    try {
      try { target.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
      dispatchPointerClick(target);
      await sleep(70);
      // A framework-driven toggle commits on its own tick, and a controlled one
      // can re-render a beat later (the live evidence: .checked still read false
      // in the same synchronous tick in which the URL had ALREADY gained the
      // filter). Read it back a few times and stop the moment it moves. Only a
      // toggle-shaped target pays this latency.
      if (ctl && ctl.el) {
        ctl = refreshControl(ctl, target);
        checkedAfter = readChecked(ctl);
        if (checkedAfter === checkedBefore) {
          for (const d of [80, 120, 200]) {
            await sleep(d);
            ctl = refreshControl(ctl, target);   // the re-render can land on any tick
            checkedAfter = readChecked(ctl);
            if (checkedAfter !== checkedBefore) break;
          }
        }
      }
    } finally {
      mo.disconnect(); // never leak the observer, even if dispatch throws
    }
    const after = { url: location.href, dialogs: dialogCount(shadowTreesIn(document, true)), active: activeDeep(), expanded: attrOf(target, 'aria-expanded') };
    const urlChanged = before.url !== after.url;
    const dialogOpened = after.dialogs > before.dialogs;
    const expandedChanged = before.expanded !== after.expanded;
    const res = {
      ok: true,
      clicked: true,
      target: describe(target),
      visible: vis,
      enabled: enabled,
      ambiguous: actionable.length > 1,
      candidates: actionable.length || visible.length,
      domChanged: mutations > 0 || urlChanged || before.dialogs !== after.dialogs || before.active !== after.active,
      urlChanged: urlChanged,
      dialogOpened: dialogOpened,
      expandedChanged: expandedChanged,
      mutations: mutations,
      // Attribute-only churn is what a focus ring / :hover class produces, so a
      // bare mutation count says "something happened" even for a click that did
      // nothing. childList (or a URL/dialog change) is the signal that the page
      // actually re-rendered.
      structuralChange: childListMutations > 0 || urlChanged || dialogOpened,
      mutationBreakdown: { childList: childListMutations, attributes: attrMutations },
      nodesAdded: nodesAdded,
      nodesRemoved: nodesRemoved
    };
    // Anything OTHER than the toggle that visibly happened; enough to say the
    // click did land, even if the control's own state reads unchanged.
    const somethingElseHappened = urlChanged || dialogOpened || expandedChanged;

    if (ctl && ctl.el) {
      const detached = !ctl.el.isConnected;
      res.control = {
        ref: refFor(ctl.el),
        kind: ctl.kind,
        via: ctl.via,
        role: roleOf(ctl.el),
        name: accessibleName(ctl.el).slice(0, 80),
        checkedBefore: checkedBefore,
        checked: detached ? undefined : checkedAfter,
        checkedChanged: !detached && checkedAfter !== checkedBefore
      };
      if (ctl.reresolved) res.control.reresolved = ctl.reresolved;
      if (detached) {
        // The control left the document and could not be re-resolved. That IS a
        // re-render, i.e. the click did something; reporting "the toggle never
        // moved" would be a confident lie about a node that no longer exists.
        res.control.detached = true;
        res.controlDetached = true;
      }
      // `self` and `label` are EXPLICIT associations (the element is the toggle, or
      // HTML says it labels it), so a re-render elsewhere is no excuse; that is
      // precisely the observed filter-sidebar failure: the page repaints, the
      // checkbox does not move, nothing is filtered. `descendant`/`ancestor` are
      // INFERRED (a row that happens to contain one checkbox), so a structural
      // change there is decent evidence the click did the thing it was aimed at.
      const inferred = ctl.via === 'descendant' || ctl.via === 'ancestor';
      if (!detached && checkedAfter !== undefined && checkedAfter === checkedBefore &&
          !somethingElseHappened && !(inferred && res.structuralChange)) {
        res.ok = false;
        res.checkedUnchanged = true;
        res.reachability = reachability(target);
        res.error = clickNoOpMessage(ctl, res, checkedAfter);
      }
    } else if (ctl && ctl.missingFor) {
      // A <label for="x"> whose x is not in the document can never toggle
      // anything, however cleanly the click dispatches. This is the virtualized
      // filter-sidebar shape: the inputs are rendered only once their section
      // expands, so every click on the visible labels is a guaranteed no-op.
      res.labelForMissing = ctl.missingFor;
      if (!somethingElseHappened && !res.structuralChange) {
        res.ok = false;
        res.reachability = reachability(target);
        res.error = 'clicked, but nothing changed — this <label> points at for="' + ctl.missingFor +
          '" and no element with that id exists in the document, so there was no control to toggle. ' +
          'Filter sidebars commonly render their inputs only once the section is expanded: expand it ' +
          '(click the section header), re-run page_snapshot, then target the control itself.';
      }
    }
    if (res.ok && !res.domChanged) {
      // Nothing observable at all. Say WHY it could not have worked, if we can.
      const reach = reachability(target);
      if (reach.reachable === false || reach.collapsedAncestor) {
        res.reachability = reach;
        res.noEffectHint = reach.collapsedAncestor
          ? 'the target is ' + reach.collapsedAncestor.reason + ' (' + reach.collapsedAncestor.selector + ')'
          : reach.why;
      }
    }
    return res;
  };

  function targetEcho(args) {
    const t = {};
    for (const k of ['target', 'ref', 'selector', 'text', 'role', 'nth', 'within']) {
      if (args[k] !== undefined && args[k] !== null) t[k] = args[k];
    }
    return t;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  // Read the value back AFTER the framework's reactive flush: a controlled
  // component (React/Vue/Vueform "sync" mode) that ignores synthetic edits
  // re-renders its bound value on the next tick, so a read taken synchronously
  // reports a value that is about to be thrown away. Only an exact revert to
  // the pre-write value fails; a transformed value (formatter, mask,
  // uppercase) is a commit, just not verbatim. Never report success on a
  // no-op write.
  async function confirmValueTook(el, before, wanted) {
    await sleep(80);
    const after = currentValue(el);
    if (after === undefined) return { took: true, after: after }; // element exposes no readable value; can't verify
    if (after !== wanted && after === before) {
      return {
        took: false, after: after,
        error: 'value did not take — the field re-rendered its previous value ' +
          JSON.stringify(before) + ' right after the synthetic edit. This is a ' +
          'framework-controlled input that ignores untrusted events (MV2 cannot ' +
          'forge trusted ones). Try driving it via its real UI (click the option, ' +
          'press keys), or set the app\'s own model via page_eval world="main".'
      };
    }
    return { took: true, after: after };
  }

  async function fillOne(f) {
    const el = resolveAll(f)[0];
    if (!el) return { target: targetEcho(f), ok: false, error: staleRefHint(f) || 'not found' };
    if (!isVisible(el)) return { target: describe(el), ok: false, error: 'not visible' };
    if (!isEnabled(el)) return { target: describe(el), ok: false, error: 'disabled' };
    if (isReadOnly(el)) return { target: describe(el), ok: false, error: 'read-only (the field has ' + (el.readOnly ? 'the readonly attribute' : 'aria-readonly="true"') + ')' };
    if (el.tagName === 'SELECT') {
      // route to select so fill "just works" on dropdowns
      return self.select({ ref: refFor(el), value: f.value, label: f.value });
    }
    if (f.value === undefined || f.value === null) {
      return { target: describe(el), ok: false, error: 'no value provided (checkboxes need true/false)' };
    }
    const before = currentValue(el);
    let wanted;
    try {
      try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      if (editableOf(el)) {
        wanted = String(f.value);
        el.textContent = wanted;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      } else if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
        wanted = f.value === true || f.value === 'true' || f.value === '1' || f.value === 1;
        if (el.checked !== wanted) {
          el.checked = wanted;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        wanted = String(f.value);
        // native setter defeats React/Vue's overridden value setter
        setNativeValue(el, wanted);
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      } else {
        wanted = String(f.value);
        // some other element exposing a value property; plain assignment
        try { el.value = wanted; } catch (e) { /* ignore */ }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      }
      if (f.submit) {
        const ko = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 };
        el.dispatchEvent(new KeyboardEvent('keydown', ko));
        el.dispatchEvent(new KeyboardEvent('keyup', ko));
      }
      try { el.blur(); } catch (e) { /* ignore */ }
      const check = await confirmValueTook(el, before, wanted);
      if (!check.took) {
        return { target: describe(el), ok: false, valueReverted: true, value: check.after, error: check.error };
      }
      return { target: describe(el), ok: true, confirmedValue: check.after };
    } catch (e) {
      return { target: describe(el), ok: false, error: String((e && e.message) || e) };
    }
  }

  self.fill = async function (args) {
    args = args || {};
    // A batch fill's top-level `within` scopes every field it doesn't override;
    // otherwise each field would resolve document-wide and the scope would be
    // silently dropped for the whole batch. `within: null` on a field is "no scope
    // given" everywhere else (resolveScopeInfo treats null and undefined alike), so it
    // inherits too; a serializer that writes nulls must not widen the field to the page.
    const scoped = (v) => v !== undefined && v !== null;
    const fields = (args.fields || [args]).map(f =>
      (scoped(args.within) && f && !scoped(f.within) && f !== args)
        ? Object.assign({}, f, { within: args.within })
        : f);
    const results = [];
    for (const f of fields) results.push(await fillOne(f)); // in order; later fields may depend on earlier ones
    if (results.length === 1) return results[0];
    return {
      ok: results.every(r => r.ok),
      filled: results.filter(r => r.ok).length,
      failed: results.filter(r => !r.ok).length,
      results: results
    };
  };

  self.select = async function (args) {
    args = args || {};
    const el = resolveAll(args)[0];
    if (!el) return { ok: false, error: staleRefHint(args) || 'not found', target: targetEcho(args) };
    if (el.tagName !== 'SELECT') return { ok: false, error: 'target is not a <select> (for custom dropdowns: click to open, then click the option)', target: describe(el) };
    if (!isEnabled(el)) return { ok: false, error: 'disabled', target: describe(el) };
    const before = currentValue(el);
    let chosen = null;
    if (args.value !== undefined && args.value !== null) {
      el.value = String(args.value);
      if (el.value === String(args.value)) chosen = el.value;
    }
    // fall back to matching the visible label; with args.value when no
    // explicit label was given, so select "just works" with either
    const labelWanted = (args.label !== undefined && args.label !== null) ? args.label : args.value;
    if (chosen === null && labelWanted !== undefined && labelWanted !== null) {
      const opt = Array.prototype.slice.call(el.options).find(o =>
        o.text.trim() === String(labelWanted) || o.text.trim().toLowerCase().indexOf(String(labelWanted).toLowerCase()) !== -1);
      if (opt) { el.value = opt.value; chosen = opt.value; }
    }
    if (chosen === null) return { ok: false, error: 'option not found', target: describe(el), available: Array.prototype.slice.call(el.options).map(o => o.text.trim().slice(0, 80)).slice(0, 30) };
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const check = await confirmValueTook(el, before, chosen);
    if (!check.took) {
      return { ok: false, valueReverted: true, target: describe(el), value: check.after, error: check.error };
    }
    const sel = el.options[el.selectedIndex];
    return { ok: true, target: describe(el), selectedValue: el.value, selectedLabel: sel ? sel.text.trim() : null };
  };

  self.press = function (args) {
    args = args || {};
    const key = args.key || args.value;
    if (!key) return { ok: false, error: 'no key provided (e.g. "Enter", "Escape", "ArrowDown", "a")' };
    // press is the one action that runs with NO target (it keys whatever has focus),
    // so it never reaches resolveAll's scope refusal on its own: check the scope here
    // or "press Enter inside the login modal" would, once that modal is gone, submit
    // whichever form happens to hold focus on the live page.
    const scopeErr = scopeMissHint(args);
    if (scopeErr) return { ok: false, error: scopeErr, target: targetEcho(args) };
    let el = activeDeep() || document.body;
    if (args.target || args.ref || args.selector || args.text) {
      const m = resolveAll(args)[0];
      if (!m) return { ok: false, error: staleRefHint(args) || 'not found', target: targetEcho(args) };
      el = m;
      try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    } else {
      const scopeEl = resolveScope(args.within);
      if (scopeEl && !deepContains(scopeEl, el)) {
        return { ok: false, target: describe(el),
          error: 'no target given and the focused element is OUTSIDE within "' + String(args.within) + '" — ' +
            'the key was not sent. Pass a target inside the container, or click it first to move focus there.' };
      }
    }
    const KEYCODES = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 };
    const code = KEYCODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const base = { bubbles: true, cancelable: true, composed: true, key: key, code: KEYCODES[key] ? key : ('Key' + key.toUpperCase()), keyCode: code, which: code };
    el.dispatchEvent(new KeyboardEvent('keydown', base));
    if (key.length === 1) el.dispatchEvent(new KeyboardEvent('keypress', base));
    el.dispatchEvent(new KeyboardEvent('keyup', base));
    return { ok: true, pressed: key, target: describe(el) };
  };

  self.hover = function (args) {
    args = args || {};
    const el = resolveAll(args)[0];
    if (!el) return { ok: false, error: staleRefHint(args) || 'not found', target: targetEcho(args) };
    if (!isVisible(el)) return { ok: false, error: 'not visible', target: describe(el) };
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const type of ['pointerover', 'pointerenter', 'pointermove', 'mouseover', 'mouseenter', 'mousemove']) {
      let ev;
      try { ev = type.indexOf('pointer') === 0 ? new PointerEvent(type, base) : new MouseEvent(type, base); }
      catch (e) { ev = null; }
      if (ev) el.dispatchEvent(ev);
    }
    return { ok: true, hovered: true, target: describe(el) };
  };

  self.scroll = function (args) {
    args = args || {};
    // Same target-optional fallback as press: without this, a scroll whose `within`
    // has vanished would silently scroll the window instead.
    const scopeErr = scopeMissHint(args);
    if (scopeErr) return { ok: false, error: scopeErr, target: targetEcho(args) };
    if (args.target || args.ref || args.selector || args.text) {
      const el = resolveAll(args)[0];
      if (!el) return { ok: false, error: staleRefHint(args) || 'not found', target: targetEcho(args) };
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
      return { ok: true, scrolledTo: describe(el), scrollY: Math.round(window.scrollY) };
    }
    const to = args.to !== undefined ? args.to : args.value; // act steps carry it as `value`
    // A targetless scroll with a `within` that RESOLVES scrolls THAT CONTAINER. Dropping
    // the scope and moving the viewport instead would be the same call getting opposite
    // treatment (an unresolvable scope is refused above) and would leave the panel the
    // caller named exactly where it was; its overflow, not the window's, is what scrolls.
    const scopeEl = resolveScope(args.within);
    if (scopeEl) {
      const maxTop = Math.max(0, scopeEl.scrollHeight - scopeEl.clientHeight);
      const from = scopeEl.scrollTop || 0;
      let next;
      if (to === 'top') next = 0;
      else if (to === 'bottom') next = maxTop;
      else if (typeof to === 'number') next = to;
      else if (typeof args.by === 'number') next = from + args.by;
      else next = from + Math.round(scopeEl.clientHeight * 0.8); // default: one container viewport
      // assigning scrollTop (rather than el.scrollTo/scrollBy) is what a scrollable
      // element actually reads; browsers clamp the assignment, so clamp here too and the
      // reported position stays the real one.
      scopeEl.scrollTop = Math.max(0, Math.min(maxTop, Math.round(next)));
      return {
        ok: true,
        scrolledContainer: describe(scopeEl),
        scrollTop: Math.round(scopeEl.scrollTop || 0),
        maxScrollTop: maxTop
      };
    }
    if (to === 'top') window.scrollTo(0, 0);
    else if (to === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
    else if (typeof to === 'number') window.scrollTo(0, to);
    else if (typeof args.by === 'number') window.scrollBy(0, args.by);
    else window.scrollBy(0, Math.round(window.innerHeight * 0.8)); // default: one viewport down
    return { ok: true, scrollY: Math.round(window.scrollY), maxScrollY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight) };
  };

  // ---- gestures: tap, drag, swipe, pinch -------------------------------------
  // Synthetic (isTrusted: false) pointer, touch, mouse and drag events aimed at the
  // element's on-screen centre. They reach page scripts only: nothing here scrolls or
  // zooms the page, and a step that changed nothing says so (NO_EFFECT_NOTE).
  //
  // Touch events need constructors Firefox desktop does not have (no Touch, no TouchEvent,
  // and document.createEvent('TouchEvent') throws). They are looked up at run time, never
  // by engine name: where they are missing, or are the stand-ins BrowserPlug's own touch
  // faking installs in a page (marked __browserplugFake), a plain Event gets touches,
  // targetTouches and changedTouches as arrays of plain touch objects, which is all a
  // handler reading e.touches[0].clientX needs.
  const GESTURE_STEPS = 10;
  const GESTURE_STEP_MS = 25;
  const PLAIN_TOUCH_NOTE = 'touch events sent as plain Events (no TouchEvent in this browser)';
  const NO_EFFECT_NOTE = 'synthetic gestures reach page scripts only; they do not scroll or zoom the page natively';
  const FAST_PACE_NOTE = "the tab is in the background, so the gesture's events are milliseconds apart; a page that measures swipe speed sees a flick";
  const OFFSET_RE = /^[+-]?\d+,\s*[+-]?\d+$/;
  // Touch identifiers and pointer ids start high and rise, so a gesture never reuses the
  // id of the mouse (0 or 1) or of an earlier gesture.
  let gesturePointerSeq = 1000;

  // Pacing between the events of a gesture. In a visible tab a timer spaces them as a finger
  // would (a swipe takes about 250 ms, which velocity-based handlers read). A background tab,
  // which is where the viewport harness lives, has its timers clamped (Firefox: about 1 s),
  // so there a gesture would take ten seconds; a message-port round trip is not clamped and
  // still gives the page a macrotask between events. The events' own timestamps come from the
  // browser and cannot be set, so a hidden tab's gesture reads as instantaneous.
  function macrotask() {
    return new Promise(function (resolve) {
      if (typeof MessageChannel !== 'function') { setTimeout(resolve, 0); return; }
      const ch = new MessageChannel();
      ch.port1.onmessage = function () { try { ch.port1.close(); } catch (e) { /* ignore */ } resolve(); };
      ch.port2.postMessage(0);
    });
  }
  // Set when a pause ran the hidden-tab way, so the step can say its events were not spaced in time.
  let gestureFast = false;
  function gesturePause(ms) {
    if (document.hidden) { gestureFast = true; return macrotask(); }
    return sleep(ms);
  }

  function nativeTouchUsable() {
    const T = window.Touch;
    const TE = window.TouchEvent;
    if (typeof T !== 'function' || typeof TE !== 'function') return false;
    if (T.__browserplugFake === true || TE.__browserplugFake === true) return false;
    try {
      const t = new T({ identifier: 1, target: document.documentElement });
      new TE('touchstart', { touches: [t], targetTouches: [t], changedTouches: [t] });
      return true;
    } catch (e) { return false; }
  }

  // Sets a property on an event so PAGE scripts see it. In Firefox's content-script world
  // an expando on the event is visible to the extension only; the page reads the unwrapped
  // object, so the value is cloned into the page's side. Elsewhere (Chromium's isolated
  // world, jsdom) a plain defineProperty is enough.
  function setOnEvent(ev, name, value) {
    let raw = null;
    try { raw = ev.wrappedJSObject; } catch (e) { raw = null; }
    if (raw && typeof cloneInto === 'function') {
      raw[name] = cloneInto(value, window, { wrapReflectors: true });
      return;
    }
    Object.defineProperty(ev, name, { value: value, enumerable: true, configurable: true });
  }

  function gesturePointerEvent(type, x, y, o) {
    const init = {
      bubbles: true, cancelable: !/(enter|leave)$/.test(type), composed: true, view: window,
      clientX: x, clientY: y, screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0),
      button: /^pointer(down|up)$/.test(type) ? 0 : -1, buttons: o.buttons, pointerId: o.id, pointerType: o.type,
      isPrimary: o.primary, width: 1, height: 1, pressure: o.pressure
    };
    try { return new PointerEvent(type, init); } catch (e) { /* no PointerEvent: a mouse event wearing its fields */ }
    const ev = new MouseEvent(type, init);
    for (const k of ['pointerId', 'pointerType', 'isPrimary', 'width', 'height', 'pressure']) {
      Object.defineProperty(ev, k, { value: init[k], enumerable: true, configurable: true });
    }
    return ev;
  }

  function gestureMouseEvent(type, x, y, buttons, detail) {
    return new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0),
      button: 0, buttons: buttons, detail: detail || 0
    });
  }

  // One finger as the Touch object a TouchEvent takes, or as the plain object the
  // fallback hands to handlers.
  function touchFinger(native, target, id, x, y) {
    const base = {
      identifier: id, target: target, clientX: x, clientY: y,
      pageX: x + (window.scrollX || 0), pageY: y + (window.scrollY || 0),
      screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0),
      radiusX: 1, radiusY: 1, force: 0.5
    };
    if (native) return new window.Touch(Object.assign({ rotationAngle: 0 }, base));
    return base;
  }

  // Dispatches one touch event. `active` is every finger on the screen once the event is
  // done (empty after a touchend), `changed` the fingers this event is about. Returns
  // false when a page handler cancelled it.
  function sendTouch(type, target, native, active, changed) {
    let ev;
    if (native) {
      ev = new window.TouchEvent(type, {
        bubbles: true, cancelable: true, composed: true, view: window,
        touches: active, targetTouches: active, changedTouches: changed
      });
    } else {
      ev = new Event(type, { bubbles: true, cancelable: true, composed: true });
      setOnEvent(ev, 'touches', active);
      setOnEvent(ev, 'targetTouches', active);
      setOnEvent(ev, 'changedTouches', changed);
    }
    return target.dispatchEvent(ev);
  }

  // Where a point lands, but only on a page that has layout: a real engine answers for
  // (0,0), while jsdom or an unpainted window answers null for every point, which would
  // read as "nothing is there" (the same probe `reachability` makes).
  function hasLayout() {
    if (typeof document.elementFromPoint !== 'function') return false;
    try {
      const p = document.elementFromPoint(0, 0);
      return p !== undefined && p !== null;
    } catch (e) { return false; }
  }

  function elementAt(layout, x, y, home, fallback) {
    if (!layout || x < 0 || y < 0 || x >= (window.innerWidth || 0) || y >= (window.innerHeight || 0)) return fallback;
    try {
      const tree = rootOf(home);
      const hit = (typeof tree.elementFromPoint === 'function' ? tree : document).elementFromPoint(x, y);
      return hit || fallback;
    } catch (e) { return fallback; }
  }

  // What receives the events for a gesture that starts at the element's centre: the
  // element under that point when it is the target or inside it (a real finger lands on
  // the innermost element), otherwise the target itself. An element painted on top is
  // reported but never blocks the gesture; like click, this is diagnosis, not a gate.
  function gestureStart(el, x, y, layout, notes) {
    const hit = elementAt(layout, x, y, el, el);
    if (hit === el || deepContains(el, hit)) return hit;
    if (!deepContains(hit, el)) {
      notes.push('another element is painted over the centre of the target (' + roleOf(hit) + ' "' +
        accessibleName(hit).slice(0, 60) + '"); the events were sent to the target itself');
    }
    return el;
  }

  function gestureWatch(target) {
    const roots = shadowTreesIn(document);
    const before = { url: location.href, dialogs: dialogCount(roots), active: activeDeep(), expanded: attrOf(target, 'aria-expanded') };
    const w = { mutations: 0, childList: 0, attributes: 0, added: 0, removed: 0 };
    const count = function (nodes) {
      let n = 0;
      for (let i = 0; i < nodes.length; i++) if (nodes[i] && nodes[i].nodeType === 1) n++;
      return n;
    };
    const mo = new MutationObserver(function (list) {
      w.mutations += list.length;
      for (const m of list) {
        if (m.type === 'childList') {
          w.childList++;
          w.added += count(m.addedNodes);
          w.removed += count(m.removedNodes);
        } else w.attributes++;
      }
    });
    const opts = { childList: true, subtree: true, attributes: true };
    mo.observe(document.documentElement, opts);
    for (let r = 0; r < roots.length; r++) {
      try { mo.observe(roots[r].root, opts); } catch (e) { /* ignore */ }
    }
    let out = null;
    return {
      // Idempotent: the caller closes it in a finally block and reads it afterwards.
      finish: function () {
        if (out) return out;
        mo.disconnect();
        const after = { url: location.href, dialogs: dialogCount(shadowTreesIn(document, true)), active: activeDeep(), expanded: attrOf(target, 'aria-expanded') };
        const urlChanged = before.url !== after.url;
        const dialogOpened = after.dialogs > before.dialogs;
        out = {
          domChanged: w.mutations > 0 || urlChanged || before.dialogs !== after.dialogs || before.active !== after.active,
          urlChanged: urlChanged,
          dialogOpened: dialogOpened,
          expandedChanged: before.expanded !== after.expanded,
          mutations: w.mutations,
          structuralChange: w.childList > 0 || urlChanged || dialogOpened,
          mutationBreakdown: { childList: w.childList, attributes: w.attributes },
          nodesAdded: w.added,
          nodesRemoved: w.removed
        };
        return out;
      }
    };
  }

  function hasTargetArg(a) { return !!(a.target || a.ref || a.selector || a.text); }

  function gestureExample(kind, fields) {
    return 'page_act(tab_id=5, steps=[{"action": "' + kind + '", ' + fields + '}])';
  }

  // Resolves the element a gesture acts on, the way click does (first actionable visible
  // match, ambiguity reported). {fail} is a finished ok:false result.
  function gestureTarget(args, needEnabled) {
    gestureFast = false;       // every gesture starts here; the pause that follows sets it again
    const matched = resolveAll(args);
    if (matched.length === 0) {
      const state = pageState();
      const res = { ok: false, error: staleRefHint(args) || 'No element matched', target: targetEcho(args) };
      if (!state.painted) res.pageState = state;
      return { fail: res };
    }
    const visible = matched.filter(isVisible);
    const actionable = visible.filter(isEnabled);
    const el = actionable[0] || visible[0] || matched[0];
    if (!isVisible(el)) {
      const state = pageState();
      const res = { ok: false, error: state.painted ? 'Element is not visible' : 'Element has no box because the page is not painted', target: describe(el), candidates: matched.length };
      if (!state.painted) res.pageState = state;
      return { fail: res };
    }
    if (needEnabled && !isEnabled(el)) {
      return { fail: { ok: false, error: 'Element is disabled', target: describe(el), candidates: matched.length } };
    }
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
    return { el: el, ambiguous: actionable.length > 1, candidates: actionable.length || visible.length };
  }

  function centreOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }

  // The part of a result every gesture shares: the target and how it was chosen, the
  // change report, and the notes the server prints under the step.
  function gestureResult(verb, picked, report, notes, native, extra) {
    const res = Object.assign({
      ok: true,
      target: describe(picked.el),
      ambiguous: picked.ambiguous,
      candidates: picked.candidates
    }, report, extra);
    res[verb] = true;
    if (native === false) {
      res.touchEvents = 'plain';
      notes.unshift(PLAIN_TOUCH_NOTE);
    } else if (native === true) {
      res.touchEvents = 'native';
    }
    // A moved focus alone is not an effect worth reporting (every tap on a button moves it).
    const effect = report.mutations > 0 || report.urlChanged || report.dialogOpened || report.expandedChanged ||
      res.controlChanged || (res.dnd && res.dnd.dropped);
    if (!effect) notes.push(NO_EFFECT_NOTE);
    // A tap has no movement for a page to time; the others do.
    if (gestureFast && verb !== 'tapped') notes.push(FAST_PACE_NOTE);
    if (notes.length) res.notes = notes;
    return res;
  }

  // ---- tap ----
  self.tap = async function (args) {
    args = args || {};
    if (!hasTargetArg(args)) {
      return { ok: false, error: 'tap needs a target: a ref from page_snapshot, a CSS selector or visible text. Example: ' +
        gestureExample('tap', '"target": "e12"') };
    }
    const picked = gestureTarget(args, true);
    if (picked.fail) return picked.fail;
    const el = picked.el;
    const notes = [];
    const layout = hasLayout();
    const c = centreOf(el);
    const T = gestureStart(el, c.x, c.y, layout, notes);
    const native = nativeTouchUsable();
    const id = gesturePointerSeq++;
    const touch = { id: id, type: 'touch', primary: true };
    const finger = touchFinger(native, T, id, c.x, c.y);
    let ctl = controlFor(T);
    const checkedBefore = (ctl && ctl.el) ? readChecked(ctl) : undefined;
    const watch = gestureWatch(T);
    let suppressed = null;
    try {
      const pe = (type, buttons, pressure) =>
        T.dispatchEvent(gesturePointerEvent(type, c.x, c.y, Object.assign({ buttons: buttons, pressure: pressure }, touch)));
      pe('pointerover', 0, 0);
      pe('pointerenter', 0, 0);
      const pointerDownOk = pe('pointerdown', 1, 0.5);
      const startOk = sendTouch('touchstart', T, native, [finger], [finger]);
      await gesturePause(20);
      pe('pointerup', 0, 0);
      const endOk = sendTouch('touchend', T, native, [], [finger]);
      pe('pointerout', 0, 0);
      pe('pointerleave', 0, 0);
      // Browsers synthesize the mouse events and the click after a tap, unless the page
      // cancelled touchstart or touchend. A cancelled pointerdown only drops the mouse
      // events that stand between, not the click.
      if (startOk && endOk) {
        if (pointerDownOk) {
          T.dispatchEvent(gestureMouseEvent('mousemove', c.x, c.y, 0, 0));
          const downOk = T.dispatchEvent(gestureMouseEvent('mousedown', c.x, c.y, 1, 1));
          if (downOk) {
            try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignore */ } }
          }
          T.dispatchEvent(gestureMouseEvent('mouseup', c.x, c.y, 0, 1));
        }
        T.dispatchEvent(gestureMouseEvent('click', c.x, c.y, 0, 1));
      } else {
        suppressed = startOk ? 'touchend' : 'touchstart';
      }
      await gesturePause(70);
      if (ctl && ctl.el) {
        ctl = refreshControl(ctl, T);
        let now = readChecked(ctl);
        if (now === checkedBefore && !suppressed) {
          for (const d of [80, 120, 200]) {
            await gesturePause(d);
            ctl = refreshControl(ctl, T);
            now = readChecked(ctl);
            if (now !== checkedBefore) break;
          }
        }
      }
    } finally {
      watch.finish();
    }
    const report = watch.finish();
    const extra = {};
    if (ctl && ctl.el) {
      const checkedAfter = ctl.el.isConnected ? readChecked(ctl) : undefined;
      extra.control = {
        ref: refFor(ctl.el), kind: ctl.kind, via: ctl.via, role: roleOf(ctl.el),
        name: accessibleName(ctl.el).slice(0, 80),
        checkedBefore: checkedBefore, checked: checkedAfter,
        checkedChanged: checkedAfter !== undefined && checkedAfter !== checkedBefore
      };
      extra.controlChanged = extra.control.checkedChanged;
    }
    if (suppressed) {
      notes.push('the page cancelled ' + suppressed + ', so no mouse events or click followed (as in a browser)');
    }
    return gestureResult('tapped', picked, report, notes, native, extra);
  };

  // ---- drag and swipe ----
  // The value of a drag or swipe: an offset in CSS px from the start, or a target.
  function parseMoveValue(kind, raw) {
    const s = (raw === undefined || raw === null) ? '' : String(raw).trim();
    const example = kind === 'drag'
      ? gestureExample('drag', '"target": "e12", "value": "e30"')
      : gestureExample('swipe', '"target": "e12", "value": "-300,+0"');
    if (!s) {
      return { error: kind + ' needs a destination in "value": a target (ref, selector or text) or an offset in CSS px ' +
        'such as "+0,+200" or "-300,+0". Example: ' + example };
    }
    if (OFFSET_RE.test(s)) {
      const parts = s.split(',');
      const dx = parseInt(parts[0], 10);
      const dy = parseInt(parts[1], 10);
      if (dx === 0 && dy === 0) {
        return { error: kind + ' offset "' + s + '" moves nothing. Give a distance in CSS px, e.g. "+0,+200". Example: ' + example };
      }
      return { offset: { dx: dx, dy: dy } };
    }
    return { target: s };
  }

  // A minimal DataTransfer for a page whose engine has no constructor for it (jsdom).
  function stubDataTransfer() {
    const store = {};
    const dt = {
      dropEffect: 'none', effectAllowed: 'uninitialized', files: [], items: [],
      setData: function (type, data) { store[type] = String(data); },
      getData: function (type) { return Object.prototype.hasOwnProperty.call(store, type) ? store[type] : ''; },
      clearData: function (type) { if (type === undefined) { for (const k in store) delete store[k]; } else delete store[type]; },
      setDragImage: function () {}
    };
    Object.defineProperty(dt, 'types', { enumerable: true, get: function () { return Object.keys(store); } });
    return dt;
  }

  function makeDataTransfer() {
    try { if (typeof DataTransfer === 'function') return new DataTransfer(); } catch (e) { /* use the stub */ }
    return stubDataTransfer();
  }

  function dragEvent(type, x, y, dt, related) {
    const init = {
      bubbles: true, cancelable: type !== 'dragleave' && type !== 'dragend', composed: true, view: window,
      clientX: x, clientY: y, screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0),
      button: 0, buttons: type === 'dragend' || type === 'drop' ? 0 : 1, relatedTarget: related || null, dataTransfer: dt
    };
    try { if (typeof DragEvent === 'function') return new DragEvent(type, init); } catch (e) { /* mouse event below */ }
    const ev = new MouseEvent(type, init);
    setOnEvent(ev, 'dataTransfer', dt);
    return ev;
  }

  function defaultDropEffect(dt) {
    const a = String(dt.effectAllowed || '');
    if (a === 'none') return 'none';
    if (a === 'copy' || a === 'copyLink' || a === 'copyMove') return 'copy';
    if (a === 'link') return 'link';
    return 'move';
  }

  async function runMove(kind, args) {
    args = args || {};
    const touch = kind === 'swipe';
    if (!hasTargetArg(args)) {
      return { ok: false, error: kind + ' needs a target: a ref from page_snapshot, a CSS selector or visible text. Example: ' +
        (kind === 'drag' ? gestureExample('drag', '"target": "e12", "value": "e30"') : gestureExample('swipe', '"target": "e12", "value": "-300,+0"')) };
    }
    const dest = parseMoveValue(kind, args.value);
    if (dest.error) return { ok: false, error: dest.error, target: targetEcho(args) };
    const picked = gestureTarget(args, false);
    if (picked.fail) return picked.fail;
    const el = picked.el;
    const notes = [];
    const layout = hasLayout();
    const s = centreOf(el);
    let destEl = null;
    let ex;
    let ey;
    if (dest.offset) {
      ex = s.x + dest.offset.dx;
      ey = s.y + dest.offset.dy;
    } else {
      // The destination is resolved on its own, without the step's `within`: a drop zone
      // is often outside the container the source was picked in.
      const found = resolveAll({ target: dest.target });
      if (found.length === 0) {
        return { ok: false, target: describe(el),
          error: staleRefHint({ target: dest.target }) ||
            kind + ' destination "' + dest.target + '" matched no element. A destination is a ref, a CSS selector, ' +
            'visible text or an offset such as "+0,+200". Re-run page_snapshot if the page changed.' };
      }
      const visible = found.filter(isVisible);
      destEl = visible[0] || found[0];
      if (!visible.length) {
        return { ok: false, target: describe(el), error: kind + ' destination "' + dest.target + '" is not visible' };
      }
      if (visible.length > 1) {
        notes.push('destination "' + dest.target + '" matched ' + visible.length + ' elements; used the first (pass a ref to pin one)');
      }
      const d = centreOf(destEl);
      ex = d.x;
      ey = d.y;
      if (ex < 0 || ey < 0 || ex >= (window.innerWidth || 0) || ey >= (window.innerHeight || 0)) {
        notes.push('the destination is outside the visible viewport; the events carry its off-screen coordinates');
      }
    }
    const startT = gestureStart(el, s.x, s.y, layout, notes);
    const native = touch ? nativeTouchUsable() : undefined;
    const dragEl = touch ? null : closestUp(el, '[draggable="true"]');
    const id = touch ? gesturePointerSeq++ : 1;
    const ptr = { id: id, type: touch ? 'touch' : 'mouse', primary: true };
    const at = function (i) { return { x: s.x + (ex - s.x) * i / GESTURE_STEPS, y: s.y + (ey - s.y) * i / GESTURE_STEPS }; };
    const watch = gestureWatch(startT);
    const dnd = { started: false, dropped: false, cancelledStart: false };
    try {
      const pe = (type, tgt, p, buttons, pressure) =>
        tgt.dispatchEvent(gesturePointerEvent(type, p.x, p.y, Object.assign({ buttons: buttons, pressure: pressure }, ptr)));
      const start = { x: s.x, y: s.y };
      let finger = null;
      let moveOk = true;
      if (touch) {
        finger = touchFinger(native, startT, id, s.x, s.y);
        pe('pointerover', startT, start, 0, 0);
        pe('pointerenter', startT, start, 0, 0);
        pe('pointerdown', startT, start, 1, 0.5);
        sendTouch('touchstart', startT, native, [finger], [finger]);
      } else {
        pe('pointerdown', startT, start, 1, 0.5);
        const downOk = startT.dispatchEvent(gestureMouseEvent('mousedown', s.x, s.y, 1, 1));
        if (downOk) {
          try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignore */ } }
        }
      }
      // HTML5 drag and drop state, for a draggable source.
      const dt = dragEl ? makeDataTransfer() : null;
      let current = null;
      let overCancelled = false;
      let last = startT;
      for (let i = 1; i <= GESTURE_STEPS; i++) {
        await gesturePause(GESTURE_STEP_MS);
        const p = at(i);
        if (touch) {
          // A touch is captured by the element it started on: every later event goes there.
          const moved = touchFinger(native, startT, id, p.x, p.y);
          finger = moved;
          pe('pointermove', startT, p, 1, 0.5);
          moveOk = sendTouch('touchmove', startT, native, [moved], [moved]) && moveOk;
          continue;
        }
        const lastStep = i === GESTURE_STEPS && destEl;
        const under = elementAt(layout, p.x, p.y, lastStep ? destEl : el, lastStep ? destEl : startT);
        last = under;
        pe('pointermove', under, p, 1, 0.5);
        under.dispatchEvent(gestureMouseEvent('mousemove', p.x, p.y, 1, 0));
        if (dragEl && !dnd.cancelledStart) {
          if (!dnd.started) {
            dnd.started = true;
            const ok = dragEl.dispatchEvent(dragEvent('dragstart', p.x, p.y, dt));
            if (!ok) { dnd.cancelledStart = true; dnd.started = false; continue; }
          }
          dragEl.dispatchEvent(dragEvent('drag', p.x, p.y, dt));
          if (under !== current) {
            try { dt.dropEffect = defaultDropEffect(dt); } catch (e) { /* ignore */ }
            under.dispatchEvent(dragEvent('dragenter', p.x, p.y, dt, current));
            if (current) current.dispatchEvent(dragEvent('dragleave', p.x, p.y, dt, under));
            current = under;
          }
          try { dt.dropEffect = defaultDropEffect(dt); } catch (e) { /* ignore */ }
          overCancelled = !current.dispatchEvent(dragEvent('dragover', p.x, p.y, dt));
        }
      }
      const endP = { x: ex, y: ey };
      if (touch) {
        pe('pointerup', startT, endP, 0, 0);
        sendTouch('touchend', startT, native, [], [finger]);
        pe('pointerout', startT, endP, 0, 0);
        pe('pointerleave', startT, endP, 0, 0);
      } else {
        pe('pointerup', last, endP, 0, 0);
        last.dispatchEvent(gestureMouseEvent('mouseup', ex, ey, 0, 1));
        if (dnd.started) {
          if (overCancelled && current) {
            current.dispatchEvent(dragEvent('drop', ex, ey, dt));
            dnd.dropped = true;
          } else {
            if (current) current.dispatchEvent(dragEvent('dragleave', ex, ey, dt, null));
            try { dt.dropEffect = 'none'; } catch (e) { /* ignore */ }
          }
          dragEl.dispatchEvent(dragEvent('dragend', ex, ey, dt));
        }
      }
      await gesturePause(70);
    } finally {
      watch.finish();
    }
    const report = watch.finish();
    const extra = { moved: { dx: Math.round(ex - s.x), dy: Math.round(ey - s.y) } };
    if (destEl) extra.to = describe(destEl);
    if (dnd.started) {
      extra.dnd = { dropped: dnd.dropped };
      if (!dnd.dropped) {
        notes.push('the source is draggable and drag events were sent, but the destination did not cancel dragover, so no drop event was sent (a drop zone must call preventDefault in its dragover handler)');
      }
    } else if (dnd.cancelledStart) {
      notes.push('the page cancelled dragstart, so no drag events followed');
    }
    return gestureResult(touch ? 'swiped' : 'dragged', picked, report, notes, native, extra);
  }

  self.drag = function (args) { return runMove('drag', args); };
  self.swipe = function (args) { return runMove('swipe', args); };

  // ---- pinch ----
  // A positive number, or a string holding one. Anything else is null.
  function parsePinchScale(v) {
    let n = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\s*(\d+(\.\d*)?|\.\d+)\s*$/.test(v)) n = parseFloat(v);
    return (n !== null && isFinite(n) && n > 0) ? n : null;
  }

  self.pinch = async function (args) {
    args = args || {};
    const example = gestureExample('pinch', '"target": "e12", "value": 2');
    if (!hasTargetArg(args)) {
      return { ok: false, error: 'pinch needs a target: a ref from page_snapshot, a CSS selector or visible text. Example: ' + example };
    }
    const scale = parsePinchScale(args.value);
    if (scale === null) {
      const given = (args.value === undefined || args.value === null || args.value === '') ? 'none was given' : 'got ' + JSON.stringify(args.value);
      return { ok: false, target: targetEcho(args),
        error: 'pinch needs a scale factor greater than 0 in "value" (2 spreads the fingers to twice the distance, 0.5 brings them to half); ' +
          given + '. Example: ' + example };
    }
    const picked = gestureTarget(args, false);
    if (picked.fail) return picked.fail;
    const el = picked.el;
    const notes = [];
    const layout = hasLayout();
    const c = centreOf(el);
    const T = gestureStart(el, c.x, c.y, layout, notes);
    const native = nativeTouchUsable();
    // Two fingers on a horizontal line through the centre, about 100 px apart (less on a
    // small element). The end distance is clamped to the viewport.
    const room = 2 * Math.max(1, Math.min(c.x, (window.innerWidth || 0) - c.x) - 1);
    const d0 = Math.min(Math.max(20, Math.min(100, c.w)), Math.max(2, room));
    let d1 = Math.max(1, d0 * scale);
    if (d1 > room) {
      d1 = room;
      notes.push('the fingers stopped at the viewport edge: they ended ' + Math.round(d1) + ' px apart, a scale of ' +
        (d1 / d0).toFixed(2) + ' rather than ' + scale);
    }
    const idA = gesturePointerSeq++;
    const idB = gesturePointerSeq++;
    const fingersAt = function (d) {
      return [
        { id: idA, primary: true, x: c.x - d / 2, y: c.y },
        { id: idB, primary: false, x: c.x + d / 2, y: c.y }
      ];
    };
    const watch = gestureWatch(T);
    try {
      const pe = (type, f, buttons, pressure) =>
        T.dispatchEvent(gesturePointerEvent(type, f.x, f.y,
          { id: f.id, type: 'touch', primary: f.primary, buttons: buttons, pressure: pressure }));
      const touches = function (list) { return list.map(function (f) { return touchFinger(native, T, f.id, f.x, f.y); }); };
      let fs = fingersAt(d0);
      for (const f of fs) { pe('pointerover', f, 0, 0); pe('pointerenter', f, 0, 0); }
      for (const f of fs) pe('pointerdown', f, 1, 0.5);
      let ts = touches(fs);
      sendTouch('touchstart', T, native, ts, ts);
      for (let i = 1; i <= GESTURE_STEPS; i++) {
        await gesturePause(GESTURE_STEP_MS);
        fs = fingersAt(d0 + (d1 - d0) * i / GESTURE_STEPS);
        for (const f of fs) pe('pointermove', f, 1, 0.5);
        ts = touches(fs);
        sendTouch('touchmove', T, native, ts, ts);
      }
      for (const f of fs) pe('pointerup', f, 0, 0);
      sendTouch('touchend', T, native, [], ts);
      for (const f of fs) { pe('pointerout', f, 0, 0); pe('pointerleave', f, 0, 0); }
      await gesturePause(70);
    } finally {
      watch.finish();
    }
    const report = watch.finish();
    return gestureResult('pinched', picked, report, notes, native,
      { pinch: { from: Math.round(d0), to: Math.round(d1), scale: Math.round(d1 / d0 * 100) / 100 } });
  };

  // A wait predicate arrives COMPILED. The agent's expression is a string on the wire,
  // and this file used to run it through eval in place, which addons-linter reports as
  // DANGEROUS_EVAL on every submission and which a reviewer cannot tell apart from an
  // extension evaluating strings it did not write. The background now hands over
  // `args.predicateFn` instead, built on its own side of the injection: gecko inlines
  // it into the executeScript code string, where page_eval's wrapper already lives;
  // chromium evaluates the string in the same user-scripts world page_eval uses and
  // hands over a function that replays the outcome (its isolated world refuses eval
  // under the extension CSP). Either way this file never evaluates a string, and a
  // string that arrives without its function is a caller bug: reported, never read as
  // false.
  //
  // Two kinds of throw. A predicate that does not PARSE can never start matching and is
  // returned as a syntaxError; a predicate that THROWS at run time (a global that is not
  // there yet) is an unknown and stays a predicateError the poll loop keeps retrying.
  const PREDICATE_SYNTAX_PREFIX = 'predicate is not valid JavaScript: ';
  function runPredicate(args) {
    if (typeof args.predicateFn !== 'function') {
      return { error: 'predicate was not compiled by the background (predicateFn missing)' };
    }
    try {
      return { truth: !!args.predicateFn() };
    } catch (e) {
      if (e && e.name === 'SyntaxError') return { syntaxError: String(e.message || e) };
      return { error: String((e && e.message) || e) };
    }
  }

  // One-shot wait condition check. The BACKGROUND drives the polling loop
  // (re-injecting this check), so waits survive navigations mid-wait and
  // always evaluate against the CURRENT document; the in-page poll version
  // could keep matching a stale, pre-navigation DOM.
  self.waitCheck = function (args) {
    args = args || {};
    const gone = !!args.gone;
    let predicateError = null;
    let matched = null;
    let selectorMatchCount;
    let selectorVisible;
    // A predicate that does not parse fails the wait outright when it is the ONLY
    // condition (nothing else could ever satisfy it, so polling to the deadline would
    // only delay the same answer). Beside a selector, text or url condition it is
    // reported as a predicateError and the other conditions still decide.
    const predicateOutcome = () => {
      const p = runPredicate(args);
      if (!p.syntaxError) return p;
      const msg = PREDICATE_SYNTAX_PREFIX + p.syntaxError;
      if (!args.selector && !args.textContains && !args.urlContains) return { fail: msg };
      return { error: msg };
    };
    // `within` scopes the SELECTOR and TEXT conditions only; urlContains and predicate
    // are page-global and cannot be scoped.
    //
    // A missing container is NOT an error: a wait POLLS, so it may simply not have
    // rendered yet. But it can never SATISFY the check either, not even a `gone` one.
    // "Nothing is visible inside a container that isn't there" is VACUOUS TRUTH: it would
    // make "click Submit, then wait for the spinner inside the results panel to be gone"
    // pass INSTANTLY, before the panel exists, handing the next act step a still-loading
    // page (and a typo'd container name would pass every gone-wait the same way). This
    // check is ONE-SHOT and cannot know whether the scope was ever there, so it reports
    // the miss (matched:null + scopeMissing) and background's actWait, which owns the
    // wait's history, decides whether a scope that WAS seen and is now gone means done.
    // A malformed selector still fails fast: polling it can never succeed.
    const scopeInfo = resolveScopeInfo(args.within);
    if (scopeInfo.invalid) return { matched: null, error: scopeMissHint(args) };
    if (scopeInfo.given && !scopeInfo.el) {
      // The container `within` names is absent (not rendered yet, or removed). It scopes
      // the SELECTOR and TEXT conditions, so those match nothing here, but urlContains
      // and predicate are PAGE-GLOBAL and must STILL be evaluated: otherwise a positive
      // url/predicate wait that happens to carry a `within` would falsely time out, and a
      // gone one would hinge on the wrong signal. The missing scope is reported alongside.
      let m = null;
      if (args.urlContains) {
        const has = location.href.indexOf(args.urlContains) !== -1;
        if (gone ? !has : has) m = 'url';
      }
      if (!m && args.predicate) {
        const p = predicateOutcome();
        if (p.fail) return { error: p.fail };
        if (p.error) predicateError = p.error;
        else if (gone ? !p.truth : p.truth) m = 'predicate';
      }
      return {
        matched: m,
        url: location.href,
        readyState: document.readyState,
        predicateError: predicateError,
        selectorMatchCount: 0,
        selectorVisible: false,
        scopeMissing: String(args.within)
      };
    }
    const scopeEl = scopeInfo.el || document;
    if (args.selector) {
      // The wait `target` is the universal target (ref | CSS | accessible-name); same as
      // every other action, NOT raw CSS. A ref ("e7") or a name ("Saving") fed straight to
      // querySelectorAll is a valid-but-unmatched TYPE selector, so a gone-wait would
      // VACUOUSLY succeed the instant it ran. Resolve it the way targets resolve everywhere
      // (ref -> CSS -> accessible name), honoring `within`.
      const sel = String(args.selector);
      let list;
      if (/^e\d+$/.test(sel)) {
        const el = self.refs[sel];
        list = (el && el.isConnected && (!scopeInfo.el || deepContains(scopeInfo.el, el))) ? [el] : [];
      } else {
        try { list = queryOrShadow(scopeEl, sel); }
        catch (e) { return { matched: null, error: 'invalid selector: ' + e.message }; }
        if (list.length === 0 && !/[.#\[\]>+~:()]/.test(sel)) {
          // a bare word that matched no element AS CSS (querySelectorAll("Saving") looks for
          // <Saving>); the universal target also accepts accessible-name text, so track that.
          list = collectIn(scopeEl).filter(el => nameMatches(accessibleName(el), sel));
        }
      }
      // Visibility is a property of the MATCH SET, not of list[0]: a hidden template/stale
      // twin often precedes the live element; testing only the first would time out a wait
      // whose element is on screen, and, inverted with gone:true, call a still-visible
      // modal dismissed. Diagnostics for the timeout report: match count + any-visible.
      selectorMatchCount = list.length;
      selectorVisible = list.some(isVisible);
      const present = args.requireVisible ? selectorVisible : list.length > 0;
      if (gone ? !present : present) matched = 'selector';
    }
    if (!matched && args.textContains) {
      const root = scopeInfo.el || document.body;
      const has = !!root && textHas(root, args.textContains, scopeInfo.el ? null : document);
      if (gone ? !has : has) matched = 'text';
    }
    if (!matched && args.urlContains) {
      const has = location.href.indexOf(args.urlContains) !== -1;
      if (gone ? !has : has) matched = 'url';
    }
    if (!matched && args.predicate) {
      // gone inverts the predicate exactly as it inverts the other conditions; a
      // gone-wait written as a predicate ("the overlay is still up") must match when the
      // predicate goes FALSE. A THROWN predicate is an unknown, never a "gone".
      const p = predicateOutcome();
      if (p.fail) return { error: p.fail };
      if (p.error) predicateError = p.error;
      else if (gone ? !p.truth : p.truth) matched = 'predicate';
    }
    const out = { matched: matched, url: location.href, readyState: document.readyState, predicateError: predicateError };
    if (selectorMatchCount !== undefined) {
      out.selectorMatchCount = selectorMatchCount;
      out.selectorVisible = selectorVisible;
    }
    return out;
  };

  // Legacy in-page polling wait (kept for direct invocation/tests; the act()
  // pipeline uses waitCheck + background-driven polling instead).
  self.waitFor = function (args) {
    args = args || {};
    const timeout = Math.min(args.timeoutMs || 5000, 25000);
    const interval = Math.max(args.intervalMs || 100, 30);
    const start = Date.now();
    return new Promise(resolve => {
      (function poll() {
        const r = self.waitCheck(args);
        // A malformed `within`/selector can never START matching; polling it to the
        // deadline would report a bare TIMEOUT, the one outcome that reads as "just wait
        // longer", and bury the fixable cause waitCheck already diagnosed.
        if (r.error) {
          resolve({ ok: false, error: r.error, elapsedMs: Date.now() - start, url: location.href });
          return;
        }
        if (r.matched) {
          resolve({ ok: true, matched: r.matched, elapsedMs: Date.now() - start, url: location.href });
          return;
        }
        const remaining = timeout - (Date.now() - start);
        if (remaining <= 0) {
          resolve({ ok: false, timedOut: true, elapsedMs: Date.now() - start, url: location.href, predicateError: r.predicateError, scopeMissing: r.scopeMissing, waitedFor: { selector: args.selector, textContains: args.textContains, urlContains: args.urlContains, predicate: args.predicate, gone: !!args.gone } });
          return;
        }
        setTimeout(poll, Math.min(interval, remaining));
      })();
    });
  };

  // Describe the current state of "watch" targets (selectors/refs) so an
  // action result can report semantic effects (e.g. "submit is now enabled")
  // without a follow-up call, and COUNT what the caller named.
  self.inspect = function (args) {
    args = args || {};
    const targets = args.watch || [];
    const out = [];
    for (const w of targets.slice(0, 10)) {
      const els = resolveAll(typeof w === 'string' ? { target: w } : w);
      if (els.length === 0) { out.push({ watch: w, found: false }); continue; }
      const el = els[0];
      const d = describeFull(el, isVisible(el));
      d.watch = w;
      d.found = true;
      out.push(d);
    }
    const res = { ok: true, watched: out };
    // An agent that names WHAT it cares about gets that quantity measured
    // rather than a boolean. Raw querySelectorAll on purpose; the point is a
    // stable, cheap, repeatable NUMBER, so ref / accessible-name resolution would
    // only add ambiguity. Exactly one entry per input selector, in input order, so
    // the background's before/after pairing can never drift the way two result
    // lists zipped by index do. A selector that cannot parse, or a `within` that
    // is not in the document, reports an ERROR; never a silent 0, which would
    // read as "the rows disappeared".
    if (Array.isArray(args.count) && args.count.length) {
      const scopeInfo = resolveScopeInfo(args.within);
      const scopeEl = scopeInfo.el || document;
      // A count is the whole answer, not a first match, so shadow roots always add to it.
      const trees = lazyTrees(scopeEl);
      res.counts = args.count.slice(0, 8).map(function (sel) {
        if (scopeInfo.given && !scopeInfo.el) {
          return { selector: String(sel), error: 'the within scope "' + String(args.within) + '" is not in the document' };
        }
        try {
          return { selector: String(sel), count: queryDeep(scopeEl, String(sel), trees).length };
        } catch (e) {
          return { selector: String(sel), error: 'invalid selector: ' + String((e && e.message) || e) };
        }
      });
    }
    return res;
  };

  // The methods that report a node delta walk the document themselves before they run (see
  // invoke); inspect, which is what a step is measured against, walks too but may reuse a walk
  // made a moment ago, as a poll may.
  const COUNTS_NODES = { click: 1, fill: 1, select: 1, check: 1, press: 1, scroll: 1, hover: 1, tap: 1, drag: 1, swipe: 1, pinch: 1 };
  // tap, drag, swipe and pinch are counted like every other step, and the gesture code makes no
  // element of its own (no overlay, probe or hit-test helper: it dispatches events and asks
  // elementFromPoint), so a gesture's nodesAtStart and nodesAtEnd differ only by what the page did
  // in between. The background reads the count once more after its settle window, which is where
  // a loader that removes itself, or any late page mutation, lands: a "-1 element nodes" on the
  // first tap of a page is that, not the gesture (tests/js/gestures.test.mjs, "adds and removes no
  // element").
  const MAY_REUSE_WALK = { wait_check: 1, inspect: 1, page_state: 1 };

  // ---- dispatcher ----------------------------------------------------------
  // async so a single try/catch covers both synchronous throws and rejected
  // promises from the async methods (click/waitFor/fill); the structured
  // {ok:false,error} contract is preserved on every path. Firefox awaits the
  // returned promise from executeScript.
  //
  // Every result leaves here carrying the document's element count before and
  // after the method ran, so the background can subtract without paying for an extra
  // injection on the common path. The dispatch switch itself lives in invokeMethod
  // because it must stay BETWEEN these two anchors; parity_lib.parse_automation_methods
  // reads the method registry out of exactly this window.
  self.invoke = async function (method, args, env) {
    args = args || {};
    // `env` is what the background knows and the page does not: the user's switch for closed
    // shadow roots. A call without it reads open roots only.
    setClosedAllowed(!!(env && env.readClosedRoots === true));
    hostLabels = new Map();
    // One pass over the document before a call that reports a node delta, so the roots that
    // exist now are in the element count this call starts from (see elementCount). A root the
    // page attached since the last call, or that a scroll or a key press brought in, would
    // otherwise be met for the first time by this call's own walk and show up as nodes the call
    // added. inspect is the other end of that subtraction: the count it returns is what a step
    // is measured against. It runs before the limits reset: what this pass runs into is not
    // what the call itself read. A call that measures no delta (a poll, page_state, a snapshot,
    // which walks for itself) does not pay for it: a walk of 90000 elements is 25 to 35 ms in
    // Chromium and 35 to 85 ms in Firefox.
    pollsMayReuse = !!MAY_REUSE_WALK[method];
    if (COUNTS_NODES[method] || method === 'inspect') {
      try { shadowTreesIn(document, !!COUNTS_NODES[method]); } catch (e) { /* a measurement aid; never fails a call */ }
    }
    resetLimits();
    const nodesAtStart = elementCount(false);
    let out;
    try {
      out = await invokeMethod(method, args);
    } catch (e) {
      out = { ok: false, error: String((e && e.message) || e) };
    }
    if (out && typeof out === 'object') {
      out.nodesAtStart = nodesAtStart;
      out.nodesAtEnd = elementCount(true);
      // Omitted rather than sent as null: the background distinguishes "no docId in this
      // response" (unknown) from a value, and an explicit null invites reading it as an
      // answer. See documentIdOrNull above.
      if (self.docId) out.docId = self.docId;
      // The shadow DOM limits this call hit, each by name. Omitted when there are none; the
      // server says so when a snapshot lists, or a step fails to find, what may be in there.
      const hit = shadowLimits();
      if (hit.length) out.shadowLimits = hit;
    }
    return out;
  };

  async function invokeMethod(method, args) {
    switch (method) {
      case 'snapshot': return self.snapshot(args);
      case 'click': return await self.click(args);
      // `await` (not a bare `return`): a returned promise settles AFTER the try block
      // is left, so a rejection would escape this catch and lose the {ok:false} envelope.
      case 'fill': return await self.fill(args);
      case 'select': return await self.select(args);
      case 'check': return await self.fill(args);
      case 'press': return self.press(args);
      case 'hover': return self.hover(args);
      case 'scroll': return self.scroll(args);
      case 'tap': return await self.tap(args);
      case 'drag': return await self.drag(args);
      case 'swipe': return await self.swipe(args);
      case 'pinch': return await self.pinch(args);
      case 'wait_for': return await self.waitFor(args);
      case 'wait_check': return self.waitCheck(args);
      case 'page_state': return { ok: true, pageState: pageState() };
      case 'inspect': return self.inspect(args);
      case 'rect': return await self.rect(args);
      default: return { ok: false, error: 'unknown automation method: ' + method };
    }
  }

  window.__browserplugAuto = self;
})();
