# OpenBitFun CLI

OpenBitFun CLI provides an interactive terminal UI, non-interactive Agent runs,
session management, and machine-owned background tasks. The executable and
command name is `openbitfun`.

## Install

From the repository root:

```bash
pnpm run cli:install
```

The installer builds and installs the `openbitfun` entrypoint for the current
platform. The default install directory is `~/.local/bin` on macOS/Linux and
`%LOCALAPPDATA%\OpenBitFun\bin` on Windows. Open a new terminal after installation
so the updated `PATH` is visible.

Extract an official archive as a whole. Keep its `resources` directory next to
`openbitfun` or `openbitfun.exe`. It contains the plugin host and the Remote
Desktop helper, viewer and third-party notices.

The executable carries the web UI that browsers load when they control this
CLI as a device (`https://super.openbitfun.com/`). The installer and
`pnpm run cli:build` build it from the same tree using the product’s patched NSH web runtime.
They embed the result through
`OPENBITFUN_CLI_WEB_UI_DIR`. It is embedded rather than installed next to the
binary so it can never drift from the binary through self-update, `cargo
install` or a copied executable. A build without it (a plain `cargo build`,
`OPENBITFUN_CLI_WEB_UI=off`, or an installer run without `nsh`) still works
from the terminal, desktops and phones; a browser gets an explicit "update
OpenBitFun on this device" state (`ui_bundle_unavailable`) instead of a UI
from another build.

Installation and self-update share an OS-backed lock. On macOS/Linux without
the `flock` command, the installer uses available Perl, Python, or the packaged
CLI lock helper. A PID-file-only `shlock` is not sufficient. Installing an older
release without the helper requires `flock`, Perl, or Python; a missing compatible
lock stops installation before replacing existing files.

Prerequisites for a source install are a Rust toolchain and this repository.
See the repository [contribution guide](../../../CONTRIBUTING.md) for development
setup and build commands.

## Quick start

```bash
openbitfun                                  # interactive TUI
openbitfun web                              # print the daemon's Web UI URL (or serve in foreground without TUI)
openbitfun exec "summarize this project"   # one non-interactive Agent run
openbitfun exec "run tests" --auto         # approve interactive tool asks for this run
openbitfun sessions list
openbitfun doctor
```

The interactive TUI asks before protected Agent tool calls. Non-interactive
`exec` rejects permission requests by default; use `--auto` only when the
current invocation may approve them.

Run `openbitfun --help` or `openbitfun <command> --help` for the complete command and
option reference.

## Computer Use

CLI chat and `exec` can use the same native Computer Use provider as Desktop on
Linux, macOS and Windows. It is enabled by default when the executing machine has
a graphical user session; no enable command is needed on a fresh configuration:

```bash
openbitfun computer-use status
# macOS: explicitly request the permissions needed by the terminal/CLI host.
openbitfun computer-use request-permission accessibility
openbitfun computer-use request-permission screen-recording
```

`status` reports JSON with the setting, graphical-session availability and OS
permission states. Availability does not imply consent or an active capture.
`disable` turns the shared setting off; `enable` restores it. These are persistent,
optional controls, not startup steps. Existing saved `false` values are preserved
on upgrade; use `enable` once to change that preference. CLI and Desktop share it;
OS permission is tied to the executing application and may need separate consent.
The existing tool approval policy still applies (`exec` rejects asks by default).
Cancel the active turn with the normal interrupt control to revoke its native
action lease; process shutdown also stops capture and input.

On macOS, window capture requires macOS 12.3 or newer and Screen Recording;
Accessibility is needed for application trees and directed input. Windows
requires an interactive user window station, not a service/session 0. Linux
requires an X11/Wayland session and its D-Bus session bus. Native capture and
foreground input use the desktop portal's consented PipeWire surface; AT-SPI
provides supported background semantic actions. The system portal chooser and
native permission dialogs appear on the executing machine.

Linux capture needs GStreamer with PipeWire, base and good plugins; OCR needs
Tesseract with English data (`tesseract-ocr-eng` on Ubuntu). These runtime
libraries load only when used; their absence does not prevent ordinary CLI
commands from starting. Source builds additionally need `pkg-config`,
`libgstreamer1.0-dev`, `libgstreamer-plugins-base1.0-dev`, `libtesseract-dev` and
`libleptonica-dev` on Ubuntu, or the equivalent development packages.

SSH/headless sessions and remote workspaces do not fall back to the controller's
desktop. Detached jobs, ACP and the stdio server do not acquire an implicit GUI
provider. Peer/mobile control can use the executing CLI host's Agent only when
that host has a graphical provider and local OS consent. Shared TUI uses the
Shared Runtime host's provider.

## Remote Desktop

A signed-in CLI peer can share its own graphical session with another device on
the same account. Check the host's setting with `openbitfun daemon remote-control`,
grant the OS permissions for screen capture and input, then select the host in
the controller's device list. A headless server has no screen to share.

To allow automatic unlock, enable it locally in OpenBitFun Desktop on the host,
using the same OS account and OpenBitFun profile as the CLI. The CLI does not
accept a device password or install a privileged service. If an older helper
needs an upgrade, enable the option again in Desktop and approve the local
system prompt. View-only connections cannot unlock the host. Locking the screen
again ends the session.

The Linux media helper needs `libpipewire-0.3.so.0` even on X11. Ubuntu 24.04
provides this library in `libpipewire-0.3-0t64`. A Wayland session also needs a
desktop portal that supports screen sharing. Linux archives include a
`libglass_gst.so` bridge that tries the system's GStreamer NVENC and VA-API H.264
encoders. When the bridge, runtime, plugin or GPU is unavailable, OpenH264
handles encoding in software.

For a source installation, set `OPENBITFUN_CLI_REMOTE_DESKTOP=1` before running
`pnpm run cli:install`. This builds the media helper and stages its matching
viewer and notices. Node.js and the platform's native media build dependencies
are required. For Linux builds, follow the [media dependencies and Ubuntu
22.04 header setup](../desktop/README.md#host-permissions-and-unlock).
Repeat this option on source upgrades to refresh the media files. When
installing from a release archive, extract the full archive so the executable
can find its matching viewer and media files under `resources`.

## Interactive TUI

The most frequently used commands follow established OpenCode names where an
equivalent exists:

| Input | Effect |
| --- | --- |
| `/sessions` | Browse and restore sessions. |
| `/new` or `/clear` | Start a new session. |
| `/queue` | Manage the current session’s pending messages on the embedded runtime. |
| `/timeline` | Navigate persisted user messages without changing the session. |
| `/fork` | Fork the full session or fork immediately before a selected prompt. |
| `/goal <objective>` | Start a persistent goal through the shared runtime; while working, steer the active turn toward it. |
| `/prune [N]` | Free context without a model call. Keep the latest N dialog turns (default 3), replace images with text, and retain older user prompts within the compaction budget. Use `/prune 0` for user prompts only. The saved transcript stays available. |
| `/compact` or `/summarize` | Compact model context without deleting the saved transcript. |
| `/undo` / `/redo` | Move the persisted session timeline backward or forward. |
| `/diff` | Review staged, unstaged, and untracked workspace changes. |
| `/editor` | Edit the current draft with `VISUAL`, then `EDITOR`. |
| `/copy` / `/export` | Copy or export the visible transcript as Markdown. |
| `/status` / `/usage` | Inspect current-session status or cumulative usage. |
| `/reload [skills\|instructions]` | Refresh declarative context for the next message. |

The command palette and shortcut help show the bindings active in the current
configuration. The OpenCode-compatible **View subagents** palette action has no
slash alias or default shortcut. It opens the current conversation's child
Session tree without replacing the root Session or its draft. The selected
transcript is read-only: use `Up` for its parent, `Left`/`Right` for siblings,
`Esc` for the root conversation, and the normal interrupt action to cancel the
selected child Session's active execution subtree.

`/editor` does not install or guess an editor. For GUI editors,
configure a command that waits until the file is closed; missing commands,
non-zero exits, and empty editor output leave the current draft unchanged.

### Pending messages

`/queue` displays the execution host's pending messages. Use Up/Down to select,
Shift+Up/Down to reorder, Enter to send now, Delete to remove, and `r` to refresh.
The visible list refreshes every two seconds and changes only after the host confirms the operation. Failed requests
retain the visible list and require a refresh before another mutation. Sending
now hands off after the current atomic action; removing a pending message does
not cancel the active turn.

Shared TUI currently reports queue management as unsupported. Queue controls do
not change normal running-turn input or Detached Dispatch behavior.

### Long-running goals

A prompt beginning with `/goal <objective>` activates the goal on the executing
host, including interactive input and `exec`. `exec` and detached dispatch keep
observing the goal's continuation turns; a successful intermediate turn does not
finish the job. Completion finishes successfully; blocked, paused, quota-limited,
or budget-limited goals return an incomplete/error outcome with the saved session
available for inspection and explicit resumption where supported.

Plain `/goal` prompts have no token budget by default. The optional `create_goal`
tool budget is set only on explicit request and accounts for non-cached input plus
output on the main session, not provider-wide billing or child-session usage. It
is a soft budget checked by the runtime, with one final wrap-up turn. An existing
100-continuation safety stop marks an unfinished goal blocked; explicit resume
starts a fresh continuation window without resetting accumulated usage.

The host must contain this behavior; a newer mobile or peer controller cannot add
it to an older target. Goal state survives in session storage, but host shutdown
is not automatic restart/recovery. Review the saved session and explicitly resume
after an interruption. Completion still depends on the model verifying the user's
requirements against real evidence; the runtime does not prove arbitrary tasks.

### Scheduled tasks

The Agent can create, list, edit, remove, and run scheduled tasks through the
`Cron` tool in ordinary interactive CLI sessions and Peer Device sessions hosted
by that CLI, including the always-on `daemon run` host. The executing host owns
the schedule; a remote controller does not need to stay connected. Existing
workspace and permission rules still apply.

Keep the CLI host running until tasks are due. Schedules survive process restarts,
and due tasks resume when a scheduling host starts again. `exec` also exposes
`Cron`, but exits after its turn; it does not stay alive to wait for future tasks.
Shared TUI (`--shared`), ACP, and the stdio `server` host do not start a scheduler.

Only one process schedules tasks for a shared user data directory. If another
CLI or Desktop instance already owns scheduling, this instance can list tasks
but cannot edit or manually run them. It takes over after the owner exits.

### Prompt continuity

Unsent drafts stay with their session while the TUI remains open. Switching,
creating, or forking a session swaps the existing composer state, including
structured `@` references, image attachments, and Shell/Chat mode, instead of
putting UI drafts into Runtime session persistence.

The command palette also follows OpenCode's prompt-stash entrypoints: **Stash
prompt**, **Stash pop**, and **Stash list**. They intentionally have no slash
aliases or default key bindings. Stashes are shared across CLI processes in a
bounded `prompt-stash.jsonl` file and preserve text plus structured workspace
references. Image drafts are rejected with an explicit message because the
persistent stash does not copy image bytes. When a stash is restored from a
different workspace, its text is kept but structured references are detached
with a visible warning so a relative path cannot silently bind another file.

### Terminal notifications

Terminal attention notifications are off by default. Enable them in the CLI
config when completed turns, failures, permission requests, and question
prompts should emit a terminal notification:

```toml
[ui]
notifications = true
notification_method = "auto" # auto, osc9, or bel
```

`auto` uses OSC 9 for terminals known to support it and falls back to the
terminal bell. Notification text is bounded and strips terminal control
characters.

### Shell mode

With an empty composer, type `!` to enter **SHELL** mode, matching OpenCode's
entry flow. The `!` marker becomes the input label and is not part of the
command. Press `Esc`, or press `Backspace` while the command is empty, to return
to chat mode. Shell and chat keep separate input histories.

Press Enter to run the command in the session workspace. Shell mode is
non-interactive: it does not allocate a PTY and does not accept image or
structured `@` attachments. A leading `/` is shell text, not an OpenBitFun slash
command. The command uses the shared Agent Runtime, normal `ExecCommand` tool,
workspace binding, cancellation, audit, and static permission rules. Because
the command was explicitly typed by the user, an interactive `ask` is approved
without a second prompt; a configured `deny` still blocks execution.

The command and tool result are saved as a standard turn. Restoring the session
therefore shows the same tool card in CLI and Desktop instead of a CLI-only
transcript item.

### Image attachments

In Embedded TUI, use the configured paste action (`Ctrl+V` by default) or
terminal bracketed paste to attach a clipboard image or a local PNG, JPEG, GIF,
or WebP path. Quoted paths, `file://` URLs, and POSIX shell-escaped paths are
accepted. A message may contain up to five images, each no larger than 20 MiB.

A primary model with image input support receives the image pixels directly.
With a text-only primary model, configure an enabled image-capable model
(dedicated image-understanding slot, or a multimodal primary/fast default)
and keep the `view_image` tool enabled for the agent. The host saves uploaded
images as durable runtime attachments so analysis and restored turns can read
them; image handling also applies when this CLI hosts mobile or peer sessions.

Images are read when pasted, so later file changes do not alter the submitted
turn and local absolute paths are not sent to the Runtime. Slash commands and
Shell mode do not accept images. Shared TUI currently reports image paste as
unsupported and keeps the draft unchanged.

### Shared TUI

```bash
openbitfun chat --shared
```

Shared TUI lets multiple terminal processes reuse one workspace Runtime. Each
TUI controls at most one session and a session has one controller. Core chat,
Shell mode, session navigation, read-only subagent transcript inspection,
model/mode selection, permissions, and transcript events use the same behavior
as Embedded TUI. Some local management and attachment capabilities remain
Embedded-only and report that limitation instead of silently falling back.

Exit all Shared TUI clients and wait briefly before returning to the default
Embedded mode for the same workspace.

## Non-interactive output

Select output with `--output-format text|json|stream-json`:

| Format | stdout contract |
| --- | --- |
| `text` | Final Assistant text. Progress and diagnostics use stderr. |
| `json` | One final result object, including session/turn identity and usage when available. |
| `stream-json` | JSONL containing existing Agent events. |

`Ctrl+C` requests cancellation of the active turn. Session writer conflicts,
unsuccessful completion, an invalid event stream, and requested Patch failures
produce a non-zero result instead of reporting partial success.

## Other command groups

```bash
openbitfun agents --help
openbitfun models --help
openbitfun mcp --help
openbitfun plugins --help
openbitfun hooks --help
openbitfun config --help
openbitfun acp --help
openbitfun server --help
```

`openbitfun mcp import` is an explicit preview/apply snapshot. It does not copy
credentials, headers, environment values, or explicit working directories, and
new native entries remain disabled until reviewed.

### Persistent tasks

`openbitfun dispatch` is the machine-readable target-side interface used by other
OpenBitFun surfaces. Jobs remain owned by this machine after the submitting client
disconnects. Controllers should call `dispatch probe` and honor the returned
protocol version before submitting or inspecting jobs. See the
[detached task architecture](../../../docs/architecture/detached-task-dispatch.md)
for the transport and workspace-snapshot contract.

To dispatch from this machine, use the controller commands. They print JSON and
work from any Git checkout:

```bash
openbitfun dispatch outbound targets
openbitfun dispatch outbound submit --target "MacBook-Pro-2.local" \
  --approval-policy reject-and-report "Run the integration tests and fix failures"
openbitfun dispatch outbound status <job-id> --cursor 0
openbitfun dispatch outbound list
openbitfun dispatch outbound cancel <job-id>
```

`--target` accepts an account device name or alias, `device:<deviceId>`, or
`ssh:<connectionId>`. Device targets need this machine to be signed in to the
same account; an offline device is an error, never a local fallback. The target
works in its own worktree branched from `--base-ref` (default `HEAD`).

The `remote` approval policy lets a controller answer pending tool permissions.
Interactive questions from `AskUserQuestion` are unavailable for dispatch jobs;
provide required task choices in the prompt instead of waiting for a question.

### App server

`openbitfun server` starts the OpenBitFun App Server surface over stdio. stdout carries
JSON-RPC traffic only, so an App Server client (for example an editor
integration) can connect by spawning this command; logs go to stderr. The
server scope is the current directory, matching the CLI's cwd-only session
scope, and reuses the CLI product runtime. Host management capabilities
(models, skills, subagents, hooks, and external sources) are served from the
local configuration; account sync, MCP management, and local worktree
management are reported as unavailable by this host.

The server is a reviewed stdio Server Host with an explicit method allowlist
(read-only session, agent, permission, workspace, git, config, and i18n
methods plus management catalogs; state-changing config, model, MCP, account,
worktree, and hook mutations are not served). Frames are limited to 16 MiB and
the limit is enforced at the stdin reader. stdin EOF is a deterministic
disconnect: the Host cancels in-flight turns and exits. `app/initialize`
advertises only the methods this Host actually serves.

### Managing Pages

After `/login`, Standard and Claw sessions use `PageManage` to list, publish,
update, delete, and manage access to Pages. `list` returns published Pages with
their name, absolute URL, visibility, and update time; set `published_only=false`
to include unpublished Pages. `publish` saves a complete content bundle;
`update` changes an existing Page's title or content while preserving visibility.
Both save a preview unless `deploy=true` is requested. `permissions` sets
`private` (owner), `relay` (signed-in Relay users), or `public` access.
`versions` lists saved versions; `deploy` promotes or rolls back to one;
`unpublish` takes a Page offline without deleting versions. `delete` removes the
whole Page, or only the supplied `version_id`.

Content updates require a Relay that supports metadata preconditions. If another
device changes the title or permissions during upload, the save is rejected;
list the Page again before retrying. Older Relays return an unsupported state
for content updates while retaining their existing publish and management paths.
Do not replace a failed `update` with `publish`, which can change access settings.

The tool appears only while the executing CLI Runtime has an
account session. Existing tool permissions still apply; unattended `exec` and
dispatch runs use their configured approval policy.

`PagePublish` and `PageDeploy` remain available for legacy explicit Agent tool
configurations and existing calls, but are no longer included in new defaults.
Legacy Pages exclusions remain effective after upgrading.

The CLI restores its saved account session at startup, including for `exec` and
Shared Runtime hosts. Shared TUI account login remains unsupported: sign in
through an embedded TUI before starting the Shared Runtime. Login changes in a
separate process require restarting the executing Runtime.

Inline files work without a local workspace. Directory uploads read only a
local workspace on the executing host; remote workspace directory uploads are
rejected, so supply inline files instead. Publishing returns production and
preview URLs; private pages still require account access in the browser. The
CLI does not add a Pages management screen or Peer HostInvoke page commands.

### Always-on account device host

After signing in with `/login`, a server can stay reachable by the account's
other devices without an interactive TUI. The daemon joins OpenBitFun Link as
this device and serves it like a desktop host (Peer Device Mode, the phone app,
the browser controller, the fleet and Detached Dispatch); a desktop app on the
same machine serves the device instead while it runs:

```bash
openbitfun daemon install
openbitfun daemon status
```

Run `openbitfun daemon remote-control` to show this device’s setting (default
`on`). Use `openbitfun daemon remote-control off` to appear offline and stop
accepting remote control, or `openbitfun daemon remote-control on` to allow it
again. The setting is shared with Desktop and persists across restarts. An
offline device can still control online devices on the same account.

From a controller, select this device before creating an SSH connection.
The daemon tests and saves the profile, reads the private key and opens the
workspace on this device. For example, `~/.ssh/id_ed25519` refers to the
daemon user's home. Forwarded ports listen on the daemon host. If a running
host reports that `ssh_connect` is unsupported, upgrade and restart the CLI
on that host, then reconnect the controller.

Linux uses a systemd user service and macOS uses a LaunchAgent. Windows does not
currently install an auto-start service; use `openbitfun daemon run` under a
supervisor instead. Run `openbitfun daemon --help` for lifecycle commands and
platform diagnostics.

The CLI and Desktop check the 30-day account device credential on startup and
then every seven days. When fewer than 15 days remain, the host uses its
signed-in OpenBitFun account to request a fresh credential. It retries a
failed check after an hour. If the account service rejects the device
credential or the host has lost its account login, sign in on that host again
(`/login` in the CLI).

Bot chats share their 24-hour delegation with their running remote turns and
renew it on use after 12 hours. A device-list request rejected with HTTP 401
gets one retry with a fresh delegation.

### Bots from Claw

In Claw chat, ask to start a WeChat, Telegram, or Feishu bot, inspect Remote
Connect, or stop a channel. Claw uses `OpenBitFunControl`
(`feature.remote-connect`) on the executing host. Starting a channel launches
the local CLI daemon when needed; closing the chat leaves listeners running.
Use `daemon install` if they should also return after a machine reboot.

When a signed archive update is available, a desktop or web client signed in to
the same account can update an online CLI daemon from the download button next
to its name in the workspaces sidebar. The daemon verifies the archive and
restarts through its installed service or OpenBitFun's background launcher. A
foreground daemon under an external supervisor and a Homebrew installation use
their regular update procedures.

For WeChat, the TUI displays a full black-on-white QR in the tool card, including
when tool details are collapsed. Widen the terminal if the card asks for more
columns; scroll to the latest QR if a login refreshes it. Scan the QR and let Claw finish login polling, then
send the returned six-digit pairing code to the bot. QR login only obtains the
credentials; the separate pairing step authorizes message routing. Telegram
and Feishu accept a private JSON credential file on the executing host, for
example `{"bot_type":"telegram","bot_token":"..."}` or
`{"bot_type":"feishu","app_id":"...","app_secret":"..."}`. On Unix, give it
owner-only permissions (`chmod 600`). Supply the file path to Claw, never the
secret values in the conversation.

The daemon restores paired, enabled channels after restart. Stopping a bot
retains its credentials, selected workspace and session, and keeps it disabled
until explicitly started. One process may listen to each bot channel in a
product home; stop it in Desktop before starting it in the daemon, or vice
versa. A listener reported as running may still be retrying its provider;
check a real inbound message and reply to verify connectivity.

A bot reaches this account's other devices only over OpenBitFun Link, through
the host that runs it; a device that is not on Link (offline, or an OpenBitFun
version older than 2.0) answers `device_not_on_link`. There is no Mobile Web or
LAN relay to start: phones and browsers control this host over Link while
remote control is on (`openbitfun remote-control on|off`). All management
targets the executing host, including Peer and detached jobs; remote workspace
paths cannot be used as local credential-file paths. An older
daemon must be upgraded and restarted before it supports these controls.

## Updates and troubleshooting

```bash
openbitfun update --check
openbitfun update
openbitfun doctor
openbitfun health
```

Official Linux, macOS and Windows archive installations perform a rate-limited
update check before interactive startup. Set `behavior.auto_update = false` in
CLI config or `OPENBITFUN_CLI_DISABLE_AUTO_UPDATE=1` to disable it. Updates
verify the published checksum and archive signature before replacing files.

If Remote Desktop is unavailable after upgrading from an older CLI, run
`openbitfun update --check` followed by `openbitfun update` on the host. When
the installed executable matches the current signed release, the updater can
restore missing or mismatched media files without replacing the executable or
restarting the daemon. If the release has no media manifest, extract the full
matching archive again. A `current` link can select an entire installed version.
Keep `resources`, the media helper and its viewer files inside that installation.
If they are links or junctions, reinstall the full archive in a fresh directory.
For a Homebrew installation, use Homebrew to reinstall.

Use `doctor` for product/runtime assembly diagnostics and `health` for required
capability registration. They do not claim that external Network, Git, or MCP
services are currently reachable.

Account sign-in opens the shared OpenBitFun page, where you can choose GitHub or
an email verification code. Email sign-in creates an independent account without
a password; it does not link to a GitHub account. Use the same method and account
on every device you want to connect. A terminal without a browser can display the
authorization URL for opening on another device.
