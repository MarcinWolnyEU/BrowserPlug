// Version skew between this extension and the server it is connected to. Shared by both
// trees, byte-identical, pure logic only.
//
// The store updates the extension by itself; the server is usually a git checkout that
// nobody updates. When the server is the older of the two, background.js badges the
// toolbar button and the popup says so (see updateActionIndicator() there). This file
// answers only the question "is the server older?".
//
// parseVersion() and compareVersions() mirror parse_version() and compare_versions() in
// server/reporting/version_check.py on purpose, so the server's own version_warning and
// this badge cannot disagree about which of two builds is newer. A change to one is a
// change to the other. In particular a pre-release tag is not ordered: "1.7.5-beta" and
// "1.7.5" read as the same release.

(function () {
    'use strict';

    // The guide the badge and the popup notice point at. It links `main` on purpose: the
    // guide describes updating to the newest release, and the repo has no per-version tags
    // to link instead. tests/js/version-skew.test.mjs fails if the file moves or is renamed.
    const UPDATE_DOC_URL = 'https://github.com/MarcinWolnyEU/browserplug/blob/main/docs/update.md';

    // "1.7.5" -> [1, 7, 5]; null when nothing is comparable. Reads leading digits of each
    // dot- or dash-separated part and stops at the first part without any ("1.7.5-beta"
    // stops at "beta"; "1.7.5b" reads as 5).
    function parseVersion(value) {
        if (typeof value !== 'string') return null;
        const text = value.trim().replace(/^[vV]+/, '');
        if (!text) return null;
        const out = [];
        for (const part of text.replace(/-/g, '.').split('.')) {
            const m = /^(\d+)/.exec(part);
            if (!m) break;
            out.push(parseInt(m[1], 10));
        }
        return out.length ? out : null;
    }

    // -1 / 0 / 1 for a < b / a == b / a > b; null if either side is unreadable. A missing
    // trailing part counts as 0, so "1.7" equals "1.7.0".
    function compareVersions(a, b) {
        const pa = parseVersion(a);
        const pb = parseVersion(b);
        if (!pa || !pb) return null;
        const width = Math.max(pa.length, pb.length);
        for (let i = 0; i < width; i++) {
            const x = i < pa.length ? pa[i] : 0;
            const y = i < pb.length ? pb[i] : 0;
            if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
    }

    // True only when both versions read and the server is the lower one. An unknown
    // server version is never "older": the badge must not guess.
    function serverIsOlder(extensionVersion, serverVersion) {
        return compareVersions(serverVersion, extensionVersion) === -1;
    }

    globalThis.browserplugVersionSkew = {
        UPDATE_DOC_URL: UPDATE_DOC_URL,
        parseVersion: parseVersion,
        compareVersions: compareVersions,
        serverIsOlder: serverIsOlder
    };
}());
