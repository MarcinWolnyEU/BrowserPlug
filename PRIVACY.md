# BrowserPlug privacy policy

Last updated: 2026-12-14. Applies to the BrowserPlug browser extension (Firefox, Chrome, Edge,
Brave) and the BrowserPlug server that runs on your own machine.

## Summary

- BrowserPlug has no account and no service of its own. The author runs no server that
  receives your data and cannot see it.
- What the extension reads goes to the BrowserPlug server on your computer, which passes it to
  the MCP client you connected (your coding agent, editor or CLI). That client's privacy
  policy governs what happens next.
- The extension makes a few requests of its own, listed below. Five use your logged-in
  session (`claude.ai`, `chatgpt.com`, `github.com`, `admin.mistral.ai`, `gemini.google.com`)
  and each has an off switch. The `chatgpt.com`, `admin.mistral.ai` and `gemini.google.com`
  ones are off until you turn them on.
- The server downloads and runs the Tor client, but only when a tool call asks for `proxy="tor"`.
- If you turn on the Google Gemini card, the server also reads usage from Antigravity's local
  service on `127.0.0.1` (the card defaults to Both; pick Gemini app to skip Antigravity).
  Nothing is read while the card is Disabled unless you press Re-check in Options, and
  Antigravity data stays on your machine.

## What the extension can reach

BrowserPlug lets an AI tool drive the browser you are already signed in to, so its reach is
wide. On a tool call from your MCP client, the extension can:

- read the text, HTML and article content of any tab, and list tabs with URLs and titles.
  Snapshots and click targets include what sits inside open shadow DOM. Closed shadow roots are
  not read unless you turn on "Read closed shadow roots" in Options ▸ Advanced; it is off by
  default and applies to that browser only (it is not synced). Firefox and Chromium both let an
  extension read a closed root, and that reaches past the page's own components: a password
  manager or autofill extension draws its overlay in a closed root of its own, so with the
  setting on its text (account emails, for example) and controls can appear in a snapshot and
  reach your agent. The setting covers closed roots and the snapshot, act, wait and read tools,
  nothing more: an overlay drawn in an open shadow root is always read, `page_screenshot` shows
  overlay pixels whatever the setting, and `page_eval` runs whatever code your agent supplies
  (in Firefox that code can read closed roots itself);
- take screenshots, navigate, click, type into forms and select options;
- record a page's network requests (method, URL, status, timing, headers) and, when a capture
  is armed, response bodies;
- collect `console` output and uncaught errors (a content script runs in every page for this);
- run JavaScript your agent supplies (Chrome, Edge and Brave also need the per-extension
  "Allow user scripts" toggle, which only you can turn on).

Any page open in your browser can be read, signed in or not. `Authorization`, `Cookie`,
`Set-Cookie` and the common API-key and CSRF headers are replaced with `<redacted>` in
captured requests. Bodies are reported as sent unless you turn on Options ▸ General ▸ Captured
bodies ▸ Censor secrets in captured bodies. Nothing else is filtered.

## Where it goes

To the BrowserPlug server over a WebSocket, `localhost:8772` by default, and from there to
the MCP client that asked. The socket is encrypted with a device token that belongs to that
browser. The handshake proves the token without sending it. Remote debug logging is compiled
off.

If you point the extension at another host, or bind the server to a LAN or internet address
(to drive a phone, say), page data travels to that host over the encrypted socket. That bind is
off by default, and Options says when it is on. The tool surface (`/mcp`) stays loopback-only
either way, so a leaked token exposes the server's status, not your pages.

The server keeps these records locally:

- `browserplug-server.log` (beside the server, or at `BROWSERPLUG_LOG_FILE`): wire action
  names, request ids, connection events, versions and error locations, never tool arguments
  or page content. It rotates at 2 MB and keeps two older files.
- `/health` and the popup: each connected MCP client's name, working directory and command line
  (values after secret-looking flags masked), and recent tool calls reduced to shape: names,
  lengths, and the host and path of URLs.

To name MCP clients the server inspects local processes. For Kilo, pi and Copilot Chat badges
it also reads their local logs and session stores for the provider, model and account. When
the Google Gemini card uses Antigravity (the default once enabled), the server also reads
usage from Antigravity's local service. None of this leaves your machine.

## Connections the extension makes on its own

None goes to the author.

| Host | Purpose | When | Cookies sent |
|---|---|---|---|
| `claude.ai` | Claude usage percentages for the Claude Code row (an organization lookup, then usage) | When the popup or Options asks and the cache is older than the refresh interval (5 minutes by default); in the background only if you tick "Query every N min". On by default | Yes |
| `chatgpt.com` | ChatGPT and Codex limit windows (a short-lived token, then usage) | As for `claude.ai`, after you enable the panel | Yes |
| `github.com` | Copilot quotas and plan, plus the GitHub login they belong to (two requests), to flag a mismatch with VS Code's account | As for `claude.ai`. On by default | Yes |
| `admin.mistral.ai`, `auth.mistral.ai` | From `admin.mistral.ai`, the two included Mistral allowances (Vibe & Studio and API: spent, limit, reset date) and your plan name; from `auth.mistral.ai`, your Mistral account id, to keep one usage history per account (three requests). The plan answer is a large organization record (its id, name, domain, roles and more); the extension reads two fields of it, the plan tier and plan code, and discards the rest. The account id answer also holds your email, name and device list; the extension discards them and keeps only the id | As for `claude.ai`, after you enable the panel | Yes |
| `gemini.google.com` | Gemini 5-hour and weekly usage and your plan. If you are signed in to multiple Google accounts, it checks up to 10 accounts to find the highest Gemini plan, then reuses that account (one request). The page also contains your name and a Gemini access token; the extension reads only the account id, email address, plan tier and usage limits, and discards the rest | As for `claude.ai`, after you enable the panel (no new requests while the source is Antigravity; free accounts re-check for a paid plan every 6 hours) | Yes |
| `models.dev` | Readable model and provider names for Kilo, pi and Copilot Chat badges; a public catalog, nothing about you is sent | When a badge needs a name the cache lacks | No |
| `4.ident.me`, `4.tnedi.me` | Your public IPv4 address, for the Options WAN panel | Each time Options opens while a server answers on this machine and no public address is saved | No |
| `check-host.net` | Whether `http://<your public address>:<WS port>/reachable` answers from the internet | Whenever the WAN panel is showing and an address is known, and on its Refresh button. A custom check URL in that panel replaces this host | No |

The account requests read usage numbers, plan and reset times (plus your GitHub login, and
your Mistral or Google account id), never conversations. Your Gemini email address is shown on
the Options page so you can see which Google account is active, and is not saved. To stop
one, set its card to Disabled under Options ▸ Usage (Anthropic, OpenAI, GitHub Copilot,
Mistral AI or Google Gemini sessions). Disabled stops the request, not just the display, and
so does signing out of the site in this profile.
For `models.dev`, untick Kilo sessions ▸ "Clarify model & provider names". The WAN requests have
no switch: saving your own public address skips `ident.me`, and not opening the WAN panel skips
`check-host.net`. The DeepSeek panel is a local clock and fetches nothing.

## Connections the server makes

- Tor. The first tool call with `proxy="tor"` makes the server download the Tor Expert Bundle
  (19 to 32 MB) from `archive.torproject.org`, check it against a SHA-256 pinned in the code,
  unpack it into `server/tor/runtime/` and run it as a loopback SOCKS client. Tor then talks to
  the Tor network, and the tab's traffic goes through it. Nothing downloads at startup, and
  `BROWSERPLUG_TOR_BIN` points at a `tor` you installed yourself instead. A `proxy` argument
  can also name any other SOCKS address.
- Antigravity. When the Google Gemini card is enabled and set to Antigravity or Both (the
  default), the extension asks the server to read Antigravity's usage on the same machine. The
  server reads Antigravity's discovery file (`~/.gemini/antigravity/daemon/`) for a local
  `127.0.0.1` port and token, checks that Antigravity's language server owns that port, and
  makes two read-only requests over plain HTTP for your usage limits, plan name and signed-in
  email. The token is sent only to that port and is never logged. The server returns your
  usage, reset times, plan, email address (shown on the Options page, not saved) and a hash of the
  email. It caches that last reading in memory only and drops it after about an hour without
  requests. Any other browser connected to the server can request the same reading, email
  included. Because this uses Antigravity's private local interface, an Antigravity update
  could change or break it.
- Installing the server's Python dependencies contacts PyPI, and `uv` may fetch a Python
  interpreter. That is your package manager's traffic.

## What is stored, and where

In your browser profile:

- `storage.sync`, which Firefox Sync or Chrome Sync copies to your other devices through your
  browser vendor: server host and ports, a connection token if you typed one in, retry and
  timeout values, interface and provider-panel options (including the Google Gemini source),
  the censoring switch and patterns, and the WAN panel's public address and check URL. No page
  content.
- `storage.local`, this device only: the instance id, the device token fetched from your local
  server, cached usage numbers, usage history per account (up to six accounts per provider,
  keyed by claude.ai organization id, ChatGPT account id, GitHub login, Mistral account id,
  Google account id or a hash of your Antigravity email), cached model names, proxy routing
  state, and any sample you paste into the censoring Test box. For Mistral, history keeps
  separate lines for Vibe & Studio and API. For Gemini and Antigravity, your email address is
  not saved; BrowserPlug stores only the last `/u/N` Google account index, a retry timer when
  signed out of the Gemini app, and the last Antigravity reading (kept for up to seven days as
  a dimmed fallback while Antigravity is unavailable).
- Memory, until the tab or browser closes: per-tab rings of recent requests, console lines and
  navigations. On Chrome, Edge and Brave a service worker restart clears them.

The server keeps its settings, master token and Python environment in
`%LOCALAPPDATA%\browserplug\` (Linux and macOS: `$XDG_STATE_HOME/browserplug`, else
`~/.local/state/browserplug`), plus the log above.

## Permissions

`tabs` (list, open, close, activate; read URL and title) · `storage` · `alarms` (re-dialling
the server) · `menus` or `contextMenus` (entries that open the extension's own pages) ·
`webRequest` and `webNavigation` (the request log; landed versus failed navigations) ·
`webRequestBlocking` (Firefox: reading a response body during a capture you armed) ·
`clipboardWrite` (the Copy buttons) · `scripting` and `userScripts` (Chrome, Edge, Brave: reads,
clicks and fills) · `sidePanel` (Chrome, Edge, Brave) · `offscreen` (Chrome, Edge, Brave:
detecting a light or dark theme for the toolbar icon) · `proxy` · all sites (your agent picks
the page at call time) · `127.0.0.1` and `localhost` (your own server). Firefox declares the
data categories browsing activity, website activity and website content.

Two capabilities stay off until you enable them. Proxy routing: on Firefox `proxy` is optional
and routes one tab. Chrome, Edge and Brave cannot make it optional, so the extension holds it
but routes nothing until you press "Allow the browser-wide proxy" in the popup, which then
proxies the whole browser. Reading `file://` pages needs a per-extension switch on Chrome,
Edge, Brave and Firefox 153 and later; earlier Firefox allows it through the all-sites
permission.

## Children

BrowserPlug is a developer tool, not directed at children, and collects nothing from anyone. An
AI agent given a browser can act online in ways nobody intended, so switch BrowserPlug off
before a child uses your computer.

## Changes

Material changes update the date at the top and appear in the release notes.

## Contact

Open an issue at <https://github.com/MarcinWolnyEU/browserplug/issues>.
