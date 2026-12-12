/*
 * BrowserPlug Safari Extension - build/test config (first in background.scripts)
 * Copyright 2026 Marcin Wolny
 * Licensed under the MIT License - see LICENSE file for details
 */

// Production ships BUILD_CONFIG = null. The Safari test harness OVERWRITES this whole
// file in the per-session baked copy of the tree with
//   const BUILD_CONFIG = { wsPort: <test port>, wsHost: "localhost", testMode: true, storageSeed: {...} };
// and loads that copy as a temporary extension. When BUILD_CONFIG is non-null it wins
// over storage config unconditionally, so a test browser dials only the test port.
//
// Fail-closed: if the bake failed, this file is missing, and background.js refuses to
// start (it checks typeof BUILD_CONFIG first), so a test profile can never fall back to
// the developer's live :8772.
const BUILD_CONFIG = null;
