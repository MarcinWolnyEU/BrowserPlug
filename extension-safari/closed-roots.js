/*
 * closed-roots.js: the switch for reading closed shadow roots (Options > Advanced).
 *
 * A web component can hide its content in a closed shadow root, which the page itself cannot
 * reach. Firefox and Chromium give an extension a way in anyway, and by default BrowserPlug
 * does not use it: closed roots are where other extensions draw their overlays, a password
 * manager's account suggestions among them, and reading them would hand that text to the AI
 * agent. The user can turn the reading on. With it off, automation.js and the read cache
 * walk open roots only and report a host that looks closed (the `closed` limit).
 *
 * Storage. The switch is `readClosedShadowRoots` in storage.local, not storage.sync: what it
 * exposes depends on the extensions installed in this browser, and Sync would carry an
 * "on" to the user's other profiles and to their phone, where they never chose it.
 *
 * Two halves in one shared file. `createReader` is for the background: it reads the key
 * once, keeps the answer, and replaces it from storage.onChanged, so a change in Options
 * applies to the next call with no reload. The background hands the answer to the page with
 * every call (automation.js `invoke`'s third argument, the read drivers' argument), and the
 * read cache starts over when it differs from the one the cache was made with. `init`,
 * `load` and `reset` are for options.js and touch the card; the background never calls them.
 * It registers `globalThis.BrowserplugClosedRoots`.
 */
(() => {
    'use strict';

    const KEY = 'readClosedShadowRoots';
    const BOX = 'readClosedShadowRoots';

    // Anything but a real `true` is off, so a damaged value can never switch it on.
    const normalize = (value) => value === true;

    const extensionApi = () => globalThis.browser ?? globalThis.chrome;

    // The background's reader over `api` (the extension API object). get() answers a promise
    // of true or false; a read that fails answers false and is tried again next time.
    function createReader(api) {
        let current = null;
        api.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes && changes[KEY]) {
                current = Promise.resolve(normalize(changes[KEY].newValue));
            }
        });
        function get() {
            if (current) return current;
            const read = Promise.resolve()
                .then(() => api.storage.local.get({ [KEY]: false }))
                .then((stored) => normalize(stored && stored[KEY]));
            current = read;
            return read.catch(() => {
                if (current === read) current = null;
                return false;
            });
        }
        return Object.freeze({ get });
    }

    // ---- the card in Options > Advanced -----------------------------------------------------

    let showStatus = () => {};

    async function save() {
        const box = document.getElementById(BOX);
        const on = !!(box && box.checked);
        try {
            await extensionApi().storage.local.set({ [KEY]: on });
            showStatus(on ? 'Closed shadow roots will be read' : 'Closed shadow roots will not be read', 'success');
        } catch (error) {
            console.error('Error saving the closed shadow roots setting:', error);
            if (box) box.checked = !on;
            showStatus(`Closed shadow roots setting not saved: ${(error && error.message) || error}`, 'error');
        }
    }

    async function load() {
        const box = document.getElementById(BOX);
        if (!box) return;
        let stored = {};
        try {
            stored = await extensionApi().storage.local.get({ [KEY]: false });
        } catch (error) {
            console.error('Error loading the closed shadow roots setting:', error);
        }
        box.checked = normalize(stored[KEY]);
    }

    // Reset to defaults clears storage.sync; this switch is in storage.local, so it goes too.
    async function reset() {
        try {
            await extensionApi().storage.local.remove(KEY);
        } catch (error) {
            console.error('Error resetting the closed shadow roots setting:', error);
        }
    }

    function init(opts) {
        if (opts && typeof opts.showStatus === 'function') showStatus = opts.showStatus;
        const box = document.getElementById(BOX);
        if (box) box.addEventListener('change', save);
    }

    globalThis.BrowserplugClosedRoots = Object.freeze({ KEY, normalize, createReader, init, load, reset });
})();
