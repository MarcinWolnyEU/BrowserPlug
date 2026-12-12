# Installing BrowserPlug

The README's quick start is the short path. This guide adds the alternatives, every client,
starting the server at login and troubleshooting. The server runs from a checkout of this
repository; the extension comes from your browser's store.

## Prerequisites

- Python 3.11 or 3.12 for the server (its dependency block asks for `>=3.11,<3.13`). 3.13 and
  later are not supported yet. The launcher, `control.py` and
  `gen_ws_token.py` use only the standard library and run on 3.10 or later, `preflight.py` on
  3.9 or later.
- pip, inside a virtual environment. Upgrade it first: the pip that ships with Python 3.12 is
  too old for `--requirements-from-script`.
- Optional: [uv](https://docs.astral.sh/uv/getting-started/installation/), in place of the venv.
- Firefox 140 or later, or Chrome, Edge, Brave or Naver Whale 138 or later. Zen and
  LibreWolf run the Firefox extension; [browsers.md](browsers.md#supported-versions) has the
  versions. Safari on macOS is experimental and is built from source ([Safari](#safari)).

## The server's Python

### A venv

```powershell
# Windows (PowerShell), from the checkout
py -3.12 -m venv "$env:LOCALAPPDATA\browserplug\venv"
$py = "$env:LOCALAPPDATA\browserplug\venv\Scripts\python.exe"
& $py -m pip install --upgrade pip
& $py -m pip install --requirements-from-script server\server.py
```
```bash
# macOS / Linux, from the checkout
python3.12 -m venv ~/.local/state/browserplug/venv
py=~/.local/state/browserplug/venv/bin/python
"$py" -m pip install --upgrade pip
"$py" -m pip install --requirements-from-script server/server.py
```

Keep the venv outside the checkout: preflight warns about a client config that names
`<checkout>/.venv`. `--requirements-from-script` reads the dependency list from the PEP 723
block at the top of `server/server.py`. pip picks the newest releases inside its ranges, while
`server/server.py.lock` pins the versions the test suite runs on.

Then hand the interpreter to BrowserPlug as `BROWSERPLUG_SERVER_PYTHON`, in two places: each
MCP client's `env` block ([below](#registering-mcp-clients)), and your own environment, so
that `control.py` and a login task find it:

```powershell
# Windows: takes effect in new terminals
[Environment]::SetEnvironmentVariable('BROWSERPLUG_SERVER_PYTHON', "$env:LOCALAPPDATA\browserplug\venv\Scripts\python.exe", 'User')
```
```bash
# macOS / Linux: add to ~/.profile, ~/.zshrc or similar
export BROWSERPLUG_SERVER_PYTHON=~/.local/state/browserplug/venv/bin/python
```

After a `git pull` that changes the dependency block, stop the server, rerun the last `pip
install` line, and start it again ([server.md](server.md#which-python-runs-the-server)).

### uv instead

With uv installed and `BROWSERPLUG_SERVER_PYTHON` unset, uv builds the server's environment
from `server/server.py.lock` on the first start and keeps it current. Skip the venv and
register the launcher in one of the two uv forms in
[mcp-clients.md](mcp-clients.md#where-each-client-keeps-its-registration).

### On macOS

Install uv with Homebrew (`brew install uv`) or uv's own installer, then register the
launcher as `uv run --script` ([mcp-clients.md](mcp-clients.md#where-each-client-keeps-its-registration)).
Name uv by absolute path (`which uv`; `/opt/homebrew/bin/uv` for Homebrew on Apple Silicon,
`/usr/local/bin/uv` on Intel). A client started from the Dock or Spotlight does not read your
shell profile and may not have Homebrew's folder on its `PATH`, so a bare `uv` fails there
with "command not found". A venv registration names its interpreter by absolute path anyway.

uv's managed-interpreter form is not offered on macOS; use the venv or `uv run --script`.

BrowserPlug keeps its state in `~/.local/state/browserplug/`, not under `~/Library`
([server.md](server.md#where-the-state-lives)).

A client config copied from a Windows machine does not work here. `python server/preflight.py`
reports it as broken, with a note that it was written for Windows, because its `C:\...` paths
cannot exist on a Mac. Register BrowserPlug again with this machine's paths.

## The server package

A release carries `browserplug-server-<version>.zip`: `server/`, `launcher/` and `shared-py/`
plus the README and the three licence files, all under one `server-package/` folder. Its layout
matches the checkout's, so the paths in this guide apply under `server-package/`. It holds no
tests, extension sources or build scripts, and leaves out bytecode, logs, the managed Tor
install and any local state. `python build_server_zip.py` makes the same zip from a checkout,
as `dist/packages/browserplug-server.zip`.

## Firefox

Install BrowserPlug from [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/browserplug/). The store copy is signed, so release
Firefox, Developer Edition, Nightly and ESR all keep it across restarts. Zen and LibreWolf
install it from the same page.

## Chrome, Edge, Brave and Whale

- Chrome and Brave: [Chrome Web Store](https://chromewebstore.google.com/detail/browserplug/mfiaeoflaepchfclanddegejibplgefd)
- Edge: [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/aocmiocnkmcinklhhgehgajmghamogjo)
- Naver Whale: [Whale Store](https://store.whale.naver.com/detail/oepafegkokefdllehmiecacailkeocni)

`page_eval` needs "Allow user scripts" on the extension's Details page, and only you can turn
it on. Without it every other tool works and `page_eval` returns
`EVAL_UNAVAILABLE`. The popup then reads "Connected but scripts are blocked"; click "scripts
are blocked" to reach the switch.

## Safari

Safari support is experimental. There is no store listing and no signed build: you build the
extension on your Mac from this checkout, and Safari loads it as an unsigned extension. No
Apple Developer account is needed. It works on macOS only.

You need a Mac with Xcode installed (the full app, not only the command line tools) and uv. From
the checkout:

```bash
uv run --script scripts/build_safari.py
```

The script converts `extension-safari/` into a small app with Apple's converter and builds it
with an ad-hoc signature. It prints where the app is (`dist/safari-app` by default). Open that
app once so macOS registers the extension. Then, in Safari:

1. Settings ▸ Advanced: turn on "Show features for web developers".
2. Settings ▸ Developer: turn on "Allow unsigned extensions". Safari switches this off every
   time it quits, so turn it on again after each restart of Safari, or the extension disappears
   from the list.
3. Settings ▸ Extensions: tick BrowserPlug.
4. With BrowserPlug selected there, choose "Always Allow on Every Website…" and confirm.

Step 4 matters. Without it Safari asks for permission one website at a time, and while a
question is open Safari holds page loads for every site. A tool call that touches a tab of a
website Safari has not allowed waits for your answer, and BrowserPlug gives up after a few
seconds with `SITE_ACCESS_PENDING`. The prompt appears as a badge on the toolbar button, and the popup shows a notice until the
grant is in place. Dismissing a prompt with Escape counts as Deny for that website. The first
connect to the server can also raise a prompt for `127.0.0.1`; answer "Always Allow".

If you deny a single website, that choice stays in force even after "Always Allow on Every
Website", and tools on that site fail with `SITE_ACCESS_DENIED`. Switch the website back to
Allow in Settings ▸ Websites ▸ Extensions.

What does not work on Safari:

- Proxy routing. Safari has no proxy API, so a `proxy` argument to a Safari tab is refused
  ([proxy-and-tor.md](proxy-and-tor.md)).
- `file://` pages. Safari does not let the extension read or open them.
- Private windows, unless you allow BrowserPlug in private browsing in its Extensions settings.
  Without that, a request for a private window is refused and no window opens.
- `page_eval` in the page's own world (`world="main"`) on a website with a strict Content
  Security Policy. It returns `EVAL_UNAVAILABLE`; the default isolated world still works.
- Response bodies in `requests`, except for `fetch` and XHR.

## Verifying a download

A GitHub release lists the two extension packages, the source and server zips, `SHA256SUMS`
and a provenance bundle, `browserplug-<version>.intoto.jsonl`. These commands check a download against both, from the
folder holding the files:

```bash
sha256sum --check SHA256SUMS
gh attestation verify browserplug-<version>.xpi --repo MarcinWolnyEU/browserplug
```

The second command needs the [GitHub CLI](https://cli.github.com/) and confirms that GitHub
Actions built the file from this repository. To check offline against the bundle, add
`--bundle browserplug-<version>.intoto.jsonl`. The XPI on a release is unsigned, so release
Firefox will not keep it; install the signed copy from [Firefox Add-ons](#firefox).

## Registering MCP clients

Register `server/launcher.py`, not `server/server.py`. Most clients accept this entry, with the
venv's interpreter and the checkout by absolute path:

```jsonc
{
  "mcpServers": {
    "browserplug": {
      "command": "/abs/path/to/venv/bin/python",
      "args": ["/abs/path/to/browserplug/server/launcher.py"],
      "env": { "BROWSERPLUG_SERVER_PYTHON": "/abs/path/to/venv/bin/python" }
    }
  }
}
```

Clients with another schema take the same command, argument and variable in their stdio
option. [mcp-clients.md](mcp-clients.md) lists where each client keeps its entry.

### Claude Code

```
claude mcp add --scope user browserplug -e BROWSERPLUG_SERVER_PYTHON=/abs/path/to/venv/bin/python -- /abs/path/to/venv/bin/python /abs/path/to/browserplug/server/launcher.py
```

`claude mcp get browserplug` then reports it as connected.

### Codex

From a terminal on the same machine, with your paths:

```powershell
codex mcp add browserplug --env 'BROWSERPLUG_SERVER_PYTHON=C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe' -- 'C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe' 'C:\path\to\browserplug\server\launcher.py'
codex mcp get browserplug
```

`get` should show `enabled: true`, `transport: stdio`, the interpreter as `command`, the
launcher in `args` and the variable under `env`. Codex passes a stdio server only a short list
of variables, so the `--env` flag is what delivers the interpreter; one set in your shell does
not reach it. Running `add` with the same name replaces an existing entry. Start a new Codex
task to load the tools, or restart the app or CLI if they do not appear, then ask it to call
`server_info` and `tabs`.

On Windows, Codex's sandbox may block a checkout outside its workspace, and reading that
folder or writing the global Codex config can each need an approval. The launcher and the venv
must stay reachable whenever Codex starts the server, so register the real paths and approve
access to them. If your policy forbids that, use a copy inside the permitted workspace, or run
the commands yourself in a normal terminal. A sandboxed command that reports `failed to resolve
CODEX_HOME` or `Could not find home directory` needs the same: approved access to your user
environment, or your own terminal. `python server\preflight.py --json` checks the checkout
before you register; its client-config check may describe another client, so confirm Codex
with `codex mcp get browserplug` and a tool call.

### pi

pi 0.99 and later has MCP support built in, so there is nothing to install. From a terminal, with
your paths:

```powershell
pi mcp add browserplug --exposure direct --env 'BROWSERPLUG_SERVER_PYTHON=C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe' -- 'C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe' 'C:\path\to\browserplug\server\launcher.py'
pi mcp list
```

`add` writes `%USERPROFILE%\.pi\agent\mcp.json` (`~/.pi/agent/mcp.json` elsewhere), replaces an
entry of the same name and does not connect. `list` does connect: it should print `browserplug:
connected` with the tool names. Run `/reload` in a session that is already open.

By default pi keeps a server's tools out of the model's tool list, and the model reaches them
only by writing `codemode` scripts. `--exposure direct` declares the BrowserPlug tools like pi's
own, which suits a set this small. pi starts a stdio server with your shell's environment plus
`env`, so `--env` is a convenience here, not a requirement. If you installed the
`pi-mcp-adapter` extension, it takes over `/mcp` and pi's built-in support is not used in
sessions; check the connection with `/mcp` inside pi.

### Hermes Agent

Hermes Agent (Nous Research) reads MCP servers from the `mcp_servers` mapping in `config.yaml`,
in its home folder: `%LOCALAPPDATA%\hermes` on native Windows, `~/.hermes` on macOS, Linux and
WSL2. Add this, with your paths:

```yaml
mcp_servers:
  browserplug:
    command: 'C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe'
    args: ['C:\path\to\browserplug\server\launcher.py']
    env:
      BROWSERPLUG_SERVER_PYTHON: 'C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe'
```

Single quotes keep the backslashes literal. Hermes does not hand your shell environment to a
stdio server: only a short list (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TERM`, `SHELL`,
`TMPDIR` and `XDG_*`) passes, plus what the entry's `env` names. A variable set in your shell
does not reach the launcher, so the `env` block is the way to deliver the interpreter.

`hermes mcp test browserplug` connects, lists the discovered tools and exits 0 when the
connection works. Run `/reload-mcp` in a session that is already open. Hermes names the tools
`mcp_browserplug_<tool>`.

### Mistral Vibe

From a terminal, with your paths:

```powershell
vibe mcp add browserplug --transport stdio --command 'C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe' --arg 'C:\path\to\browserplug\server\launcher.py' --env 'BROWSERPLUG_SERVER_PYTHON=C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe'
```

This appends a `[[mcp_servers]]` table to `config.toml` in Vibe's home folder
(`%USERPROFILE%\.vibe` on Windows, `~/.vibe` elsewhere; `VIBE_HOME` moves it). You can write the
same entry by hand:

```toml
[[mcp_servers]]
name = "browserplug"
transport = "stdio"
command = "C:/Users/YOUR_USERNAME/AppData/Local/browserplug/venv/Scripts/python.exe"
args = ["C:/path/to/browserplug/server/launcher.py"]

[mcp_servers.env]
BROWSERPLUG_SERVER_PYTHON = "C:/Users/YOUR_USERNAME/AppData/Local/browserplug/venv/Scripts/python.exe"
```

Vibe starts a stdio server with a short list of variables (on Windows `PATH`, `USERPROFILE`,
`APPDATA` and a few more) plus the entry's `env` table, so a variable set in your shell does not
reach the launcher. Start a new Vibe session and run `/mcp` to see the server; its tools appear
as `browserplug_<tool>`. `vibe mcp remove browserplug` deletes the entry.

### Direct HTTP

For a client that only speaks HTTP, or when you start the server yourself:

```jsonc
{
  "mcpServers": {
    "browserplug": {
      "type": "http",                      // some clients say "streamable-http" or "remote"
      "url": "http://localhost:2830/mcp"   // no trailing slash
    }
  }
}
```

`/mcp/` answers 307, and some clients (GitLab Duo among them) do not follow it. For Codex:
`codex mcp add browserplug --url http://localhost:2830/mcp`. An HTTP client does not follow
the server to another port; if 2830 is taken on your machine, see
[server.md](server.md#ports).

## Starting the server at login

The first client's launcher starts the server, so this is optional. It lets a browser connect
before any client runs. Run `server/control.py start` at login with `BROWSERPLUG_SERVER_PYTHON`
in its environment; it returns once the server answers, or at once if one is running. Keep
ports out of these scripts ([server.md](server.md#ports) says why).

- Windows: a Scheduled Task, triggered at log on, that runs a windowless wrapper:

  ```vbscript
  ' run-browserplug.vbs
  Set sh = CreateObject("WScript.Shell")
  sh.Environment("PROCESS")("BROWSERPLUG_SERVER_PYTHON") = "C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe"
  sh.Run """C:\Users\YOUR_USERNAME\AppData\Local\browserplug\venv\Scripts\python.exe"" ""C:\path\to\browserplug\server\control.py"" start", 0, False
  ```
  ```powershell
  $a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument '"C:\path\to\browserplug\run-browserplug.vbs"'
  $t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  Register-ScheduledTask -TaskName "BrowserPlug Server" -Action $a -Trigger $t -Force
  Start-ScheduledTask -TaskName "BrowserPlug Server"
  ```

- macOS: a LaunchAgent in `~/Library/LaunchAgents/` with `RunAtLoad` true, running
  `/abs/path/to/venv/bin/python /abs/path/to/browserplug/server/control.py start`, and
  `BROWSERPLUG_SERVER_PYTHON` under `EnvironmentVariables`. launchd does not read `~/.zshrc` or
  `~/.profile`, so every path in the plist has to be absolute and the variable has to be in
  the plist itself.
- Linux: a `systemd --user` unit running the same command, with
  `Environment=BROWSERPLUG_SERVER_PYTHON=/abs/path/to/venv/bin/python`, `Type=oneshot`,
  `RemainAfterExit=yes` (so systemd leaves the started server alone) and
  `WantedBy=default.target`.

## Verifying

- The plug on the extension's toolbar button is seated and green
  ([extension.md](extension.md#the-toolbar-button)). If not, open the popup and press
  Reconnect.
- `server_info` lists the connected browsers and every MCP client; `tabs` lists your open tabs.
- `python server/preflight.py` (add `--json` for JSON) checks the interpreter, the
  dependencies, client configs, the port, the server and the extension. It answers while the
  server is down, and each failure names its fix.

## Troubleshooting

| Symptom | Fix |
|---|---|
| A tool returns `No extension connection available` | No browser with the extension is connected. Open the browser and press Reconnect in the popup. |
| A client cannot reach `http://localhost:2830/mcp` | Check that the server runs (`python server/control.py status`), that the client's port matches `BROWSERPLUG_MCP_PORT`, and that the URL has no trailing slash. |
| Clients time out after about 30 s while `/health` answers on another port | A port set in an autostart script put the server outside 2830 to 2942. Remove it, run `python server/control.py shutdown`, then start the server again. |
| `claude mcp get browserplug` does not report it as connected | Run `python server/preflight.py`; it names the step that failed. |
| `python server/preflight.py` says a client config "was written for Windows" (macOS and Linux) | The config was copied from a Windows machine. Register BrowserPlug again with this machine's paths ([On macOS](#on-macos)). |
| On macOS a client reports `uv: command not found`, or exits at once | The client was started from the Dock and has no Homebrew on its `PATH`. Register uv by absolute path ([On macOS](#on-macos)). |
| Firefox does not keep the extension after a restart | It was loaded as a temporary add-on or from an unsigned XPI. Install it from [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/browserplug/). |
| `page_eval` returns `EVAL_UNAVAILABLE` on Chrome, Edge or Brave | Turn on "Allow user scripts" on the extension's Details page. |
| Safari: BrowserPlug is gone from Settings ▸ Extensions after a restart | "Allow unsigned extensions" switches off whenever Safari quits. Turn it on again in Settings ▸ Developer ([Safari](#safari)). |
| Safari: a tool fails with `SITE_ACCESS_PENDING` or `SITE_ACCESS_DENIED` | Choose "Always Allow on Every Website…" for BrowserPlug in Settings ▸ Extensions and answer any open permission prompt. For a denied website, switch it back to Allow in Settings ▸ Websites ▸ Extensions. |
| A `proxy` argument is refused | Proxy routing is off until you allow it ([proxy-and-tor.md](proxy-and-tor.md#turning-it-on)). |
| Tools act on the wrong browser | Several browsers are connected. `browsers(action="list")` shows them and `browsers(action="use", target=<n>)` switches. Tab ids and snapshot refs do not carry over: run `tabs` or `page_snapshot` again. |
| The server exits with `Another healthy BrowserPlug server already holds the instance lock` | A server is already running; use it. `python server/control.py restart` replaces it. |
| The server exits with `Refusing to start a second instance` | A stuck server holds the lock. `python server/preflight.py` names the process and how to end it. |
| The launcher's log shows `uv was not found` or `BROWSERPLUG_SERVER_PYTHON names …, which does not exist` | Set `BROWSERPLUG_SERVER_PYTHON` to the venv's python in the client's `env` block, then restart the client. |
| The toolbar button shows an orange `!`: the server is older than the extension | Update the server: [update.md](update.md). |
| The server fails after an update, or preflight lists missing dependencies | Run `python server/control.py shutdown`, rerun the `pip install --requirements-from-script` line, then `python server/control.py start`. |
| With uv: `ServerEnvError`, a restart refused with `deps_changed`, or `server_env_damaged` in `/health` | Run `python server/control.py shutdown`, then `python server/control.py start`; the start rebuilds the environment. |
| You need the logs | `browserplug-server.log` in the checkout, or `BROWSERPLUG_LOG_FILE`; a failed start leaves `*.startup.log` files beside it ([server.md](server.md#logs)). |
