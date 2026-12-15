# The extension: popup, options and toolbar button

## The toolbar button

The plug's position says whether the extension's connection to the server is open, and its
colour says whether the server answers:

| Plug | Meaning |
|---|---|
| seated, green | connected, and the server answered its last health check |
| seated, amber | connected, but the server is not answering health checks |
| pulled back, amber | connecting, reconnecting, or connected with the first health check running |
| pulled out, red | disconnected, stopped, or given up after too many attempts |

A seated plug with an orange `!` on it means the connection works, but the server is older
than the extension. That happens when the browser's store has updated the extension and
nobody has updated the server. The tooltip says so, and the popup shows a notice with a link
to [Updating the BrowserPlug server](update.md). The button shows no `!` while the plug is
amber or red, or when the server's version cannot be read.

Hover for the detail, such as the server address or the retry countdown. The icon follows the
browser's light or dark theme (a custom Chrome theme is not detected). Right-click the button
and choose Options to open the options page. The popup and the options page are in English;
that right-click entry follows the browser's language, in 30 locales.

A left click opens the interface chosen under Options ▸ General ▸ Extension interface: Popup,
Detached Popup (a window that stays open), Sidebar (the side panel on Chromium) or Separate
tab.

## The popup

Status shows the connection line with a Stop, Reconnect or Re-authorize button, then the
Connections list: the server, each browser and each MCP client with its last activity (hover
a row for its working directory). Click a client for its sessions and recent tool calls.
Right-click a row, or press and hold it for three seconds, to copy its connection info or PID.

The line mirrors the toolbar tooltip, with two additions. `Connected but scripts are blocked`
(Chrome, Edge, Brave) means "Allow user scripts" is off, so `page_eval` fails; click "scripts
are blocked" to reach the switch. `Token rejected` means the server refuses the token this
browser had been using; Re-authorize fetches a new one when it can.

Permissions has a card for each capability you grant yourself: reading `file://` tabs, SOCKS
proxy routing ([proxy-and-tor.md](proxy-and-tor.md)) and, on Chrome, Edge and Brave, "Allow
user scripts". Usage shows the provider panels below and disappears when all are Disabled.

## Options

### General ▸ Server connection

Hostname, WebSocket Port (8772) and Server HTTP Port (2830) say where the server is. On the
server's machine the defaults are right and the extension fetches its token itself.

The Connection row's two dots differ on purpose: the WebSocket dot shows the saved connection,
the HTTP dot checks the hostname as typed. An unsaved new address shows "Reachable" next to
"Disconnected"; save, then press Reconnect.

Copy next to Connection token makes a device token for a browser on another machine, and works
only on the server's machine ([browsers.md](browsers.md#browsers-on-other-machines) covers
tokens).

The Local, LAN and WAN panels move the server's WebSocket off `localhost` so other machines
can connect; "Set & Restart" applies the choice. `BROWSERPLUG_WS_HOST` overrides and locks
them.

- LAN lists the server machine's addresses.
- WAN probes `http://<your address>:8772/reachable` through check-host.net when you show the
  panel, and reads your public address from 4.ident.me unless you type one. If the port is
  unreachable it diagnoses why (listener, Windows Firewall profile, gateway) and offers a
  firewall fix command.
- Test connection (LAN and WAN), run from the remote browser, opens and closes a WebSocket to
  the hostname and port on screen. It shows that the server runs and the network lets the
  connection through, not that the token is right.

### General ▸ Default browser

See [browsers.md](browsers.md#the-default-browser).

### General ▸ Captured bodies

`requests(action="get")` returns bodies as sent, so a login form's password reaches the agent.
"Censor secrets in captured bodies" (off by default) replaces the values of credential-looking
keys (`password`, `token`, `api_key`, `cookie` and similar) with `<redacted>` in JSON, form and
multipart bodies, and in `key: value` or `key=value` text.

With the switch on, "Custom patterns" takes up to 20 regular expressions of up to 200
characters, one per line; each match becomes `<redacted>`. They are case-sensitive (use
`(?i:…)`), and a pattern that could run away on a large body, such as `(a+)+`, is ignored.
Type the shape of a secret (`sk-[A-Za-z0-9]{20,}`), never a secret: the switch and patterns
sync to your other devices. The Test box previews a pasted sample, which stays on this device.

The setting also covers traffic already captured. Credential headers (`Authorization`,
`Cookie`, `Set-Cookie`, API-key, session and CSRF headers) are always `<redacted>`.

### Usage

The provider cards live here: Anthropic, Google Gemini, OpenAI, GitHub Copilot, Mistral AI, DeepSeek and Kilo.
Google Gemini sits between Anthropic and OpenAI, here and on the Usage tab.
See [AI provider usage panels](#ai-provider-usage-panels) for what each one does.

### Advanced

"Advanced connection settings" holds Retry Interval (5000 ms), Max Retry Attempts (-1, no
limit) and Ping Timeout (5000 ms). "Reset all settings to Defaults" asks first, then clears
the extension's settings, including a typed Connection token, and deletes the server's
`config.json` (network mode, default browser). A server bound beyond `localhost` restarts onto
the default bind. The server's master token stays.

"Closed shadow roots" has one checkbox, "Read closed shadow roots", off by default. A web
component can keep its content in a closed shadow root, and with the box off BrowserPlug reads
open roots only: the agent is told when a page has an element that may hold a closed one, and
that the content in closed roots is not read. Turn it on and the agent can list and click
inside closed roots. That includes what other extensions draw there: a password manager's
account suggestions are in a closed root, so its text (account emails, for example) and buttons
can reach the agent. The switch covers closed roots and the snapshot, act, wait and read tools,
nothing more: an overlay drawn in an open shadow root is always read, `page_screenshot` shows
overlay pixels whatever the setting, and `page_eval` runs any code the agent sends, which in
Firefox can read closed roots itself. The setting belongs to this browser and is not synced to
your other profiles. A change applies to the next tool call, with no reload.

"Multi-size screenshots" has one checkbox, "Keep the viewport tab open after a multi-size
screenshot (so page_act can use it)", on by default. When an agent shows a page at several
sizes, BrowserPlug opens one extra tab on the same site to hold the frames. With the box ticked
that tab stays, so the agent can act in each size and shoot them again; clear it and the tab
closes as soon as the picture is taken. The setting follows your browser account to your other
profiles (unlike "Read closed shadow roots", which stays in this browser). See [Screen sizes and touch gestures](viewports.md).

### Health

The connection map shows each tool call's path from MCP client to browser, with per-hop
timings. "Server health" has the health report and a "Restart server…" button.

## AI provider usage panels

The popup can show how much of a provider's allowance is left, next to the client that spends
it, using the profile's logged-in session. Each provider's card under Options ▸ Usage
offers "Disabled", "Visible only in Usage tab" and "Visible in Usage tab and below client".
Disabled stops the requests too. Google Gemini offers the first two only, because the server
names no Google client, so there is no row to put a bar on.

| Provider | Shows | Default |
|---|---|---|
| Anthropic | Claude session and weekly usage, on Claude Code rows | below client |
| Google Gemini | 5-hour and weekly usage and your plan name, read from the Google account that has a Gemini plan, from Antigravity, or both, which is the default once the card is on (Source select); a card on the Usage tab only, no client row | disabled |
| OpenAI | ChatGPT/Codex 5-hour and weekly windows, on Codex CLI rows | disabled |
| GitHub Copilot | monthly quotas, on GitHub Copilot Chat rows | below client |
| Mistral AI | monthly Vibe & Studio and API allowances (amount spent, percentage, reset) and your plan name; the Mistral Vibe row shows the Vibe & Studio one | disabled |
| DeepSeek | a peak and off-peak price clock, on DSH rows (no request) | disabled |

Signed out of a provider's site, its panel shows nothing (Anthropic keeps its peak-hours
clock). If the browser's GitHub account differs from VS Code's, the Copilot row says "other
account". A reading is cached for the card's refresh rate (5 minutes; 30 for Google Gemini). "Query every N min to
update the usage progress bar" (off by default) refreshes it with nothing on screen. While
you are signed out of that site it asks less often (every 2nd, 3rd, 5th tick and so on, down
to about once an hour) and goes back to the full rate once you are signed in, or when you open the popup or press Re-check.

A site that sends no answer within 15 seconds gets a "no answer" card and an Options line
that say so, in place of the usual "sign in" advice. If that site opens normally in a tab,
the browser is holding a stuck connection for the extension's requests, and only a browser
restart clears it; reloading the extension does not.

A browser can be signed in to several Google accounts. There is no setting for the Gemini
one: BrowserPlug finds the account that has Gemini usage limits and reads that one, and the
Options line names it, so you can see which account the numbers belong to. The Usage card
does not show the account.
When none of the signed-in accounts has limits (a Workspace account has no usage page), the
card says "no limits". A free account is checked again for a paid one every 6 hours.

The Google Gemini card also has a Source select: Both (the default), Gemini app or
Antigravity. Switching the card from Disabled to "Visible only in Usage tab" therefore reads
both sources unless you pick another one; Disabled reads neither, apart from the one read a press of Re-check on Options makes. Gemini app is what the
paragraph above describes. Antigravity is Google's IDE. Choose it
and BrowserPlug shows the limits of Antigravity's Gemini models and of its Claude and GPT
models, which the BrowserPlug server reads from the running Antigravity app through the app's
own local interface. So Antigravity has to run on the computer the BrowserPlug server runs on;
an Antigravity on the machine of a remote browser is not seen. The BrowserPlug server reads
Antigravity's local interface from the moment the card is on with Both or Antigravity, and not
at all while the card is Disabled (a press of Re-check reads once). With Antigravity alone BrowserPlug starts no new request to gemini.google.com (a read already
under way when you switch finishes first).
That interface is Antigravity's private one and can change with an update. With Both, and
when both sources have numbers, the meters sit in two columns: Antigravity on the left, Gemini
app on the right, each with a 5-hour row and a weekly row. An Antigravity bar is split in half
lengthwise. The top half is the Gemini models, the bottom half the Claude and GPT models, and the
row's text shows both percentages, top first (for example `14% · 0%`); hover for the details and
reset times. The chart draws four lines, in
this order: Gemini 5-hour, Gemini weekly, Antigravity 5-hour and Antigravity weekly (the Gemini
models). The Claude and GPT models get meters and no line. Its legend groups them to save a
row: `Usage since reset`, then `Gemini` with its 5-hour and weekly entries, then `Antigravity`
with its own. The group names are plain text without a dot. The legend wraps without separating
a name from its first entry. When Antigravity is signed out, or only one source is selected, the
card keeps the single-column layout, and the note for the silent source says why while the other
keeps working.

When Antigravity is installed but cannot be read (it is not running, or its local service does
not answer), the card keeps its last reading for up to seven days, dimmed, with `as of 23:31` in
the Antigravity heading (`14 Dec 23:31` when the reading is from another day). A window that has
reset since then shows as 0%. There is no note line; hover the heading for the reason. Options ▸
Usage tells the full story. If a read fails because Antigravity's local service does not answer,
restarting Antigravity usually fixes it. When Antigravity was never installed on the computer the
server runs on, the card with Both looks exactly like the Gemini app alone, and Options says that
the card shows the Gemini app only. With Antigravity alone the card says it is not installed.

Kilo CLI, pi and GitHub Copilot Chat rows also show a badge with the session's provider and
model, read by the server from those clients' log files. Clear "Load Kilo session details from
its logs" (Usage ▸ Kilo sessions) to stop that. [PRIVACY.md](../PRIVACY.md) lists every host
the extension contacts.
