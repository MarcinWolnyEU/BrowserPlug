# Updating the BrowserPlug server

You are probably here because the BrowserPlug toolbar button grew an orange `!`, and its
tooltip or popup said the server is older than the extension. Nothing is broken. This guide
explains what that means and how to bring the server up to date, which takes a few minutes.

![The BrowserPlug toolbar button in Firefox with an orange exclamation mark badge](images/update/toolbar-badge.png)

![The BrowserPlug popup showing "This extension is newer than the BrowserPlug server it is connected to." and a How to update link](images/update/popup-notice.png)

## What the badge means

BrowserPlug has two parts that you install separately:

- The extension lives in your browser. The browser's store (Firefox Add-ons, Chrome Web
  Store, Edge Add-ons or the Whale Store) updates it by itself.
- The server runs on your computer, from a checkout of this repository or from the server
  zip of a release. Nothing updates it automatically.

So the extension sometimes gets ahead. The orange `!` says that the extension is newer than
the server it is connected to. BrowserPlug keeps working, but the newest extension features
may need the newer server. The fix is to update the server. You do not need to touch the
extension.

## What you will do

1. Close your MCP clients and stop the server.
2. Update the server's files.
3. Update its Python packages (venv installs only).
4. Start the server.
5. Open your MCP clients again.
6. Check that the badge is gone.

## Which install do I have?

You answer two questions, and the steps below tell you which parts apply.

### Git checkout or server zip?

Open the folder that holds `server`, `launcher` and `shared-py`. This is the folder your MCP
client's registration points into: it names `<folder>\server\launcher.py`
([mcp-clients.md](mcp-clients.md#where-each-client-keeps-its-registration) lists where each
client keeps that entry; for Claude Code, `claude mcp get browserplug` prints it).

- A `.git` folder in it (it may be hidden) means a git checkout, the clone from the README's
  quick start. Folders such as `extension-gecko` and `docs` sit beside `server`.
- No `.git` folder, and only `server`, `launcher`, `shared-py` plus the README and licence
  files, means the server zip. A zip unpacks to one folder named `server-package`.

### Venv or uv?

Look at how your MCP client starts the launcher.

- The registration has an `env` block that sets `BROWSERPLUG_SERVER_PYTHON` to a python
  inside a venv you created: a venv install ([install.md](install.md#a-venv)). Your own
  environment usually has the variable as well, which `echo $env:BROWSERPLUG_SERVER_PYTHON`
  (PowerShell) or `echo "$BROWSERPLUG_SERVER_PYTHON"` shows.
- No such variable, and the command is `uv`, or uv's own python: a uv install. uv has to be
  installed, and it builds the environment itself.

`python server/preflight.py` confirms it. Its `interpreter` line names the python the server
would run on, and a path with `server-env` in it is the environment uv builds. It reads the
variable from your terminal, so for a venv install set it first (next section).

### Set two variables

The commands below use `$dir` for the server folder you found above and, for a venv, `$py`
for its interpreter. Replace the paths with yours.

```powershell
# Windows (PowerShell)
$dir = "C:\path\to\browserplug"
cd $dir
$py = "$env:LOCALAPPDATA\browserplug\venv\Scripts\python.exe"   # venv installs only
$env:BROWSERPLUG_SERVER_PYTHON = $py                              # venv installs only, this terminal
```
```bash
# macOS / Linux
dir=/path/to/browserplug
cd "$dir"
py=~/.local/state/browserplug/venv/bin/python                     # venv installs only
export BROWSERPLUG_SERVER_PYTHON="$py"                            # venv installs only, this terminal
```

`python` in the commands below is any Python 3.10 or later. `control.py` and `preflight.py`
use only the standard library. On Windows, `py -3` works if `python` is not found.

To see which versions you have now, run `python server/control.py status`. The output
holds `"server_version"` and `"version_warning"`. The Options page shows both versions under
Health. When something is out of step, a "Version mismatch" row names the browser or MCP
client that differs, says what to do about it, and links this guide if the server is the
older one:

![The extension's Options page, Health tab, listing Server version, Extension version and a Version mismatch row](images/update/options-health.png)

## 1. Close your MCP clients and stop the server

Quit every MCP client that uses BrowserPlug: Claude Code, Codex, VS Code, Claude Desktop and
the rest. Each client runs a small launcher from your server folder, and a launcher starts
the server again within seconds of a shutdown. A server that comes back in the middle of an
update would run from half-updated files or packages. Closing the clients also gives you
launchers from the new files when you open them again (step 5).

Then stop the server:

```powershell
# Windows
python server\control.py shutdown
```
```bash
# macOS / Linux
python server/control.py shutdown
```

If it answers `no BrowserPlug server answers on the MCP port range`, no server was running,
and you can go on. The toolbar button turns red or amber while the server is down. That is
expected.

## 2. Update the server's files

### With git

```
git pull
```

This is the same on every system. It fetches the newest code of the branch you are on,
normally `main`.

If git refuses, read its message and use the matching row:

| Git says | What to do |
|---|---|
| `Your local changes to the following files would be overwritten by merge` | Run `git status` to see which files. If you edited them on purpose, run `git stash`, then `git pull`, then `git stash pop`. If you did not (a tool or the line endings touched them), `git restore <file>` drops your change to that file, and then `git pull` works. |
| `untracked working tree files would be overwritten by merge` | A file you created has the name of a file in the update. Move it away, then pull again. |
| `You are not currently on a branch` | Run `git switch main`, then pull. |
| `Need to specify how to reconcile divergent branches` or `have diverged` | You have commits of your own. Run `git pull --rebase`, or ask whoever made them. |
| `not a git repository` | This is a zip install. Use the next section. |

### With the server zip

1. Open the [latest release](https://github.com/MarcinWolnyEU/browserplug/releases/latest) and
   download `browserplug-server-<version>.zip`. Pick a version at least as high as the
   extension's. The toolbar tooltip names it (`this extension (v<number>)`), and Options shows
   it under "Version" in the sidebar. To check the download, see
   [Verifying a download](install.md#verifying-a-download).
2. Replace the old folder with the new one at the same path. Your client configs and your
   login task name that path, so it must not change. Close terminals and editors that have
   the old folder open first.

   ```powershell
   # Windows
   $zip = "$env:USERPROFILE\Downloads\browserplug-server-<version>.zip"
   cd ..
   Move-Item $dir "$dir.old"
   Expand-Archive $zip -DestinationPath "$env:TEMP\browserplug-new" -Force
   Move-Item "$env:TEMP\browserplug-new\server-package" $dir
   cd $dir
   ```
   ```bash
   # macOS / Linux
   zip=~/Downloads/browserplug-server-<version>.zip
   tmp=$(mktemp -d)
   cd ..
   mv "$dir" "$dir.old"
   unzip -q "$zip" -d "$tmp"
   mv "$tmp/server-package" "$dir"
   cd "$dir"
   ```

3. Copy back anything of your own that sat in the old folder. The zip holds only the server,
   the launcher and the shared code, so files you added are not in it: the
   `run-browserplug.vbs` wrapper from [install.md](install.md#starting-the-server-at-login),
   or a `custom-scripts` folder ([predefined-scripts.md](predefined-scripts.md)). The server's
   settings and token are not in this folder, they are in the state directory
   ([server.md](server.md#where-the-state-lives)), so they carry over.
4. If your venv was inside the old folder (preflight warns about that), it is now in
   `$dir.old`. Make a new one outside the folder as in [install.md](install.md#a-venv).
5. When everything works again, delete `$dir.old`.

## 3. Update the Python packages

### Venv

Rerun the pip line from [install.md](install.md#a-venv). pip changes only what the new
dependency block asks for, and prints `Requirement already satisfied` for the rest.

```powershell
# Windows
& $py -m pip install --requirements-from-script server\server.py
```
```bash
# macOS / Linux
"$py" -m pip install --requirements-from-script server/server.py
```

If pip says a package needs a newer Python than your venv has, the release raised its
minimum. Build a new venv with a supported Python ([install.md](install.md#prerequisites)),
install into it, and point `BROWSERPLUG_SERVER_PYTHON` at it in each client's `env` block and
in your own environment.

### uv

Nothing to do. The next start compares `server/server.py.lock` with the environment uv keeps
and rebuilds it if they differ.

## 4. Start the server

```powershell
# Windows
python server\control.py start
```
```bash
# macOS / Linux
python server/control.py start
```

Once the server answers, it prints one line such as `{"status": "started", "port": 2830,
"server_pid": 1234, "server_version": "<new version>"}`. With uv, the first start after an
update can take a minute while uv builds the environment. With a venv, run it in a terminal
that has `BROWSERPLUG_SERVER_PYTHON` set (the variables section above did that). Without the
variable, the start falls back to uv, or fails if uv is not installed.

If you start the server at login, that task keeps working: it runs the same command from the
same path.

`python server/control.py restart` and the "Restart server" button under Options ▸ Health
also load new code. This guide uses shutdown and start because a restart does not update
packages, and with uv it is refused after a dependency change (`deps_changed`).

## 5. Open your MCP clients again

Start the clients you closed in step 1. Each one starts a launcher from the updated files.
A launcher from before the update may still work, but the server reports it as an older
version in `server_info` until its client is restarted.

For Claude Code, `claude mcp get browserplug` should report the server as connected.

## 6. Check that it worked

- The plug on the toolbar button is seated and green, and the orange `!` is gone. It can take
  a few seconds after the server starts. If the button stays red or amber, open the popup and
  press Reconnect. The popup no longer shows the "This extension is newer than the
  BrowserPlug server" notice.

  ![The BrowserPlug toolbar button with the plug seated and green and no badge](images/update/toolbar-ok.png)

- `python server/control.py status` reports a `server_version` equal to or higher than the
  extension's, and `"version_warning": null`:

  ```powershell
  # Windows
  python server\control.py status | ConvertFrom-Json | Select-Object server_version, version_warning
  ```
  ```bash
  # macOS / Linux
  python server/control.py status | grep -E -o '"(server_version|version_warning)": [^,]*'
  ```

- `python server/preflight.py` reports that all checks passed, and its `server_process` line
  shows the new version with no "Version mismatch" text.
- An agent that calls `server_info` sees no "Version mismatch" line.

If the `version_warning` still names something, it tells you what: a launcher whose client
was not restarted, or another browser with a different extension version. Restart that
client, or update that browser.

## Troubleshooting

| Symptom | Fix |
|---|---|
| The badge is still there, and `server_version` has not changed | The old server never stopped, or you started it from another folder. Compare `server_pid` in `python server/control.py status` with the one before the update, and run `shutdown` and `start` again from the folder your clients name. |
| The badge is still there, and `server_version` is below the extension's | The newest code or release is older than the store's extension, for example because the store published first. Check that `git pull` says `Already up to date` or that you downloaded the newest release, then wait for the next release. BrowserPlug works meanwhile. |
| `version_warning` is empty but the badge stays | Press Reconnect in the popup so the extension asks the server again. |
| `shutdown` fails, or the server still answers after 10 seconds | Run `python server/preflight.py`. It names the process and the command that ends it. |
| The server is running again right after `shutdown` | An MCP client is still open and its launcher started the server. Quit the client, then `shutdown` again. |
| `start` fails after the update, or preflight lists missing dependencies | Venv: rerun the pip line, then `start`. uv: run `python server/control.py shutdown`, then `start`. |
| `restart` is refused with `deps_changed` (uv) | `shutdown`, then `start`. The start rebuilds the environment. |
| A client's log shows `BROWSERPLUG_SERVER_PYTHON names …, which does not exist` | The venv was inside the folder you replaced. Make a new one ([install.md](install.md#a-venv)) and update the path in the client's `env` block. |
| `uv was not found` | Install uv, or set `BROWSERPLUG_UV` to its full path ([server.md](server.md#environment-variables)). |
| After a zip update a client cannot find `launcher.py` | The new folder is at a different path than before. Move it back to the old path, or change the client's registration ([install.md](install.md#registering-mcp-clients)). |
| You need the logs | `browserplug-server.log` and any `*.startup.log` files in the server folder ([server.md](server.md#logs)). |

The rest of the install troubleshooting is in [install.md](install.md#troubleshooting).
