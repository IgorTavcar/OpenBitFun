# OpenBitFun Desktop

For development commands, see [AGENTS.md](AGENTS.md) and the repository
[contribution guide](../../../CONTRIBUTING.md).

## Window resizing

The desktop app is a native NSH app: the window, menus, tray and resizing belong
to the native shell (AppKit on macOS, Win32 on Windows, GTK on Linux) and the UI
is laid out natively, with no WebView to resize. The backend runs in the same
process and is reached through the `openbitfun/native` module.

## Workspace file previews

Open a video or audio file in Files to play up to 32 MiB using the viewing device’s codecs. Local and remote workspaces use the same player. On Windows it uses WebView2. Windows N editions may also need the [Media Feature Pack](https://support.microsoft.com/en-us/windows/experience/platform-variants/media-feature-pack-list-for-windows-n-editions).

On Linux, playback uses WebKitGTK and GStreamer. If an H.264 MP4 fails to play on Ubuntu 24.04, install the demuxer, parser and decoder plugins on the machine running the desktop UI, then restart the app.

```sh
sudo apt install gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav
```

If WebKit exits with `bwrap: setting up uid map: Permission denied` on Ubuntu 24.04, AppArmor is blocking its sandbox from starting. The Linux tarball includes an application profile for this case. For a root-owned installation under `/opt/openbitfun`, load the profile and restart OpenBitFun. It applies to this executable path and lets WebKit keep its sandbox enabled. [Ubuntu user namespace restrictions](https://documentation.ubuntu.com/release-notes/24.04/)

```sh
sudo install -m 0644 /opt/openbitfun/openbitfun-nsh.apparmor /etc/apparmor.d/openbitfun-nsh
sudo apparmor_parser -r /etc/apparmor.d/openbitfun-nsh
```

CSV and TSV open in the source editor. Choose **Preview** to read the saved UTF-8 file as a table. ZIP, TAR and TAR.GZ archives open as read-only lists of entry names.

## Hand a conversation to another external agent

Start a workspace chat with **External agents → Claude Code**. When its answer
finishes, click **Claude Code** beside the input and choose **Antigravity CLI**
to review the design. Then choose **Codex** to implement the plan. Each answer
shows who wrote it. The last agent stays selected for follow-ups.

The strip above the input shows the next recipient. Click the turn count to
review the exact text, uncheck individual exchanges, or clear **Select all**.
**Undo switch** keeps your draft. The recipient changes when the host accepts
your message. Each agent keeps its own session and model settings.

By default, the recipient gets up to six recent completed exchanges since it
last answered, limited to 16,000 characters in total. Prior attachments, tool
output and private reasoning are excluded. Slash commands carry no extra
history. Clearing the selection leaves the recipient's own history intact.

The executing host must support handoffs. Wait for running and queued messages
to finish before switching. The same controls work in either split pane.
Native chats, read-only imported history, IM bots and detached jobs do not
offer this switch.

## Model selection and smart routing

**Release availability:** smart mode is not available in this release. The GUI
keeps its entry disabled, and the shared runtime rejects activation, including
from older clients. Saved smart-mode configuration and history are retained;
ordinary conversation execution does not invoke the Router or its summaries.
Configuration files and legacy Router environment variables cannot enable it.
The implementation details below document the retained experimental path.

Smart mode chooses between the primary model and an independently configured
economy model for each main conversation step. Switching smart mode on or off
changes the current conversation or draft, without changing the strategy default
for future conversations. There is no remember-selection or scope control.
Before a conversation or draft exists, the host strategy default owns the
selection. Manual model and pool choices retain their existing session and
future-default saving rules. Primary/economy role bindings remain shared model
configuration.

Subagents keep their independent explicit model or pool selection, agent/default
settings, inheritance and Fork rules. Ordinary fresh subagents retain the fast
model fallback; enabling smart mode does not replace it with the primary or economy
model. Existing subagents retain their own binding when resumed. They do not
participate in Router classification or Router summaries. The legacy
`ai.model_routing.subagent_model` field remains readable for compatibility but
does not control subagent selection, and the GUI exposes no smart-subagent setting.
Choices made in a new conversation draft are applied on its execution host
before the first message is sent.

In **Settings → AI → Models**, add the Router as an API-key model, then open
**Router service** to select it. No tokenizer file or remote tokenization endpoint
is required. OpenBitFun estimates the input locally and uses the service's full
prompt usage to tighten the budget independently for each execution.
The Router must support the classifier protocol
described in [the deployment guide](../../../deploy/model-router/README.md).
Configure the primary and economy models, then save and test the connections
before enabling smart mode in the composer. The dialog shows independent
connection results for the primary model, economy model and Router service;
the Router check also validates the classifier protocol. Saving configuration
alone does not prove connectivity. Router
request failures fall back to the primary model; each response records its
actual model and fallback status. Smart mode automatically maintains Router
context summaries with the economy model before input fills the budget. If the
complete context still fits, pending or failed summaries do not interrupt routing;
otherwise the current round uses the primary model until complete context is available.
When an older conversation first enters smart mode, the execution host reads its
visible persisted turns incrementally and builds a separate Router summary. Each
accepted chunk saves its source cursor, so interrupted preparation resumes rather
than losing the prefix. Preparation can continue between turns; the next routing
boundary adopts the completed history together with new observations. Summary
requests use the economy model's own lowest supported effort, independently of
its chat default, and are bounded by that model's input window.
Billing hints do not establish actual charges.

Older execution hosts without `estimatedTokenBudgetSupported` can continue saving
Router settings when a tokenizer path is already configured; the GUI preserves
that path. Without an existing path, the GUI asks you to upgrade the execution
host and blocks saving those settings. Upgrading only the controller does not
add this capability to the host.

Persisted conversations carry their independent Router summary into the next
smart turn. Recovery validates the visible conversation history; reverting or
forking never imports an abandoned or another conversation's summary. Legacy
checkpoints without history proof or following a manual turn rebuild from the
execution host's visible original turn records instead of the main context
compression summary.

The execution host bounds Router requests per service (two running and up to
32 waiting by default). Root conversation groups take turns receiving capacity,
with FIFO ordering within each group; one group can have at most eight
waiting requests at the default limits. Idle slots can be borrowed. Queue time
counts toward the routing timeout. Cancellation removes the waiter; overload
and timeout retain the primary-model fallback. Optional
background summaries use a separate fair queue, merge pending observations per
conversation, and do not block model selection. These queues serve eligible main
conversations; subagents and model-pool conversations do not enter the Router.
Traces retain root, parent, session, turn and round IDs for isolation.
A route that would discard images readable by the primary model falls back to
primary; retries retain the model chosen for that logical round. Host startup
overrides and persistence details are in the deployment guide linked above.

Peer Device Mode applies configuration on the execution host and requires a host
advertising smart-routing support. SSH/Docker workspaces also use their owning
OpenBitFun runtime's Router configuration, not configuration or local files on the
controller. Mobile and bot model editors explicitly reject changes to smart
sessions; use the GUI to change the strategy. External agents and approved
immutable dispatch jobs retain their existing model bindings.
Local fixture tests do not establish live remote execution or classifier quality.
Before production evaluation, compare fixed-primary and routed main conversations for
completion quality, total latency, model/cache usage and auxiliary request cost.

## Remote Connect

Sign in with the same OpenBitFun account on each device, using the same GitHub
or email-code login method. Official 2.0 services (`https://super.openbitfun.com`)
need no user deployment. While signed in with remote control enabled, Desktop
automatically joins the account's **OpenBitFun Link** device network so other
account devices, the phone app, and browsers signed in at
`https://super.openbitfun.com/` can operate it over OBP.

The 1.x **Same network** mode (the embedded LAN Relay), the standalone OBP LAN
listener, LAN pairing QR codes, and 1.x Relay pairing invitations were retired
in OpenBitFun 2.0. Devices on the same network automatically use a direct LAN
P2P route over OpenBitFun Link without switching modes or starting a local
Relay server; otherwise Link uses hole punching or peer/server relay fallback.
Desktop still keeps a loopback-only OBP listener on `127.0.0.1` for browsers on
the same computer.

Desktop restores the account directory session on restart and uses the shared
[device credential renewal schedule](../cli/README.md#always-on-account-device-host).
Signing out leaves OpenBitFun Link and clears the local device session.

Account sign-in requires the online identity service (`auth.openbitfun.com`);
there is no offline login flow. See the [Relay & connection FAQ](../relay-server/FAQ.md)
for privacy, service availability, and self-hosting requirements.

## Remote desktop

On the computer you want to reach, sign in and turn on **Allow other devices
to control this device** in **Devices**. In OpenBitFun Desktop or the
[phone app](../mobile-nsh/README.md), sign in to the same account, select
that computer and choose **Remote desktop**. The host needs an active
graphical user session. Selecting an SSH workspace does not select a screen.
The browser client cannot open the native Link tunnel.

When both devices support it, the host starts an isolated Glass media
process for this session over OpenBitFun Link. No second login or pairing
code is needed. An interactive connection to an older 2.0 build may still
need the Sunshine and Moonlight-Web components. Keep older configuration
files in place. **View only** and the explicit transfer controls need the
new path. View-only sessions cannot send input, unlock or access data.
On a desktop host the session indicator shows who is connected and which
sessions are view only. End the specific session you want to disconnect.

If macOS or iOS asks for local network access, allow it to reach nearby
devices directly. You can review this choice in **Privacy & Security →
Local Network**. A blocked LAN path may require a relay.

- Use **Quality & display** to select a monitor and set limits. Resolution,
  frame rate and bitrate adjust as the window and network change. The host
  monitor keeps its original mode. HEVC requires compatible hardware and
  playback support. AVC and a JPEG compatibility mode are also available.
  The viewer waits for a correctly sized picture before enabling control.
  Windows can reserve three- and four-finger touch for system gestures.
  Switch to mouse mode if the target app does not receive your touches.
- Use the viewer shortcut menu for key combinations reserved by the local
  system. A lost connection releases held keys and mouse buttons. The viewer
  can adapt letter shortcuts to a different host keyboard layout. Support
  depends on the desktop sharing its layout. If a shortcut is unavailable,
  use **Send shortcut**. For regular typing, choose the input method on the
  remote computer or use clipboard paste.
- With **Sync clipboard** enabled, copy after connecting. The new session
  does not automatically share existing clipboard contents. Desktop clients
  support text, images and files. On a phone you can explicitly send the
  current item with **Send and paste phone clipboard**. Changing focus
  while waiting for confirmation cancels the keystroke. Wait for large
  copies to finish before retrying a paste.
- Under **Transfer files**, choose **Send files** or **Send folder**.
  To bring files back, copy them on the remote desktop, then choose
  **Receive copied files**. Explicit transfers save in Downloads, preserve
  existing names by choosing a new name and package directories as ZIPs.
  Keep the session open until the transfer is confirmed. During a brief
  network outage the viewer retries the current transfer from its last
  acknowledged position. **Cancel** stops the transfer. Closing the session
  ends it, so reconnecting in a new session requires selecting the files again.

### Host permissions and unlock

On the host, open **Devices → Remote desktop access** after enabling remote
control. Choose **Check again** to check screen capture and input permissions.
On macOS, **Request recording** and **Request input** each request one
permission. If macOS has already asked, open **System Settings → Privacy &
Security** and check **Screen & System Audio Recording** and **Accessibility**
for the app or helper named by macOS. Then choose **Check again**. Screen
recording alone lets you use **View desktop only**.

Linux needs `libpipewire-0.3.so.0` even on X11 (Ubuntu 24.04
package `libpipewire-0.3-0t64`). Wayland also needs a screen-sharing
portal and a supported input provider. A local permission dialog may
require someone at the host.

For Linux source builds, install `pkg-config`, `libpipewire-0.3-dev`,
`libclang-dev`, `nasm`, `libgstreamer1.0-dev` and
`libgstreamer-plugins-base1.0-dev`. On Ubuntu 22.04 run
`bash scripts/ci/prepare-remote-desktop-linux.sh` from the repository root.
Apply the printed `export PKG_CONFIG_PATH=…` in the build shell to use the
compatible SPA headers without replacing system libraries.

Automatic unlock is off by default. Enable **Allow unlocking this device**
locally on the host with the current OS account. The encrypted credential
stays there. Turning off unlock removes that credential. If prompted,
update the unlock service on the host and confirm the system authorization.
An incompatible service will not receive a credential.

- Windows unlock is limited to a signed-in local console session. Windows
  validates the password or PIN at unlock time.
- macOS also requires Accessibility permission for `openbitfun-rd-service`.
- Linux requires PAM, systemd-logind and a lock screen that supports
  system unlock for the active local graphical session.

Locking again, switching users or revoking control ends the session and its
clipboard and file access. Reconnect after restoring access. An ordinary
network interruption can reconnect within the same session.

When a Windows or Linux host offers **Lock and disconnect**, finish any
transfers, select the command in the viewer and confirm the computer name.
Only an active control session can request the lock. Close other remote
desktop sessions first. If the host cannot confirm the lock, check its
screen before leaving it unattended. Closing a window or losing the network
does not request a lock. This action is unavailable on macOS hosts.

## Writing a LaTeX paper

Choose **Other agents → Paper Writing** in the session composer and ask the
agent to draft or revise files in your workspace. Open the main `.tex` file
from the file tree or its chat link. The editor shows source on the left and the
typeset PDF on the right. Use **Save & compile** or turn on **Auto compile**
to save and recompile the main source after you pause. A failed build keeps the
last successful preview and shows the compiler log. The source and PDF panes can
be closed independently, restored from the header, and resized by dragging their
divider. Hidden source views retain the document and its undo history.

The source toolbar includes undo/redo, find/replace, a section outline, and
snippets for equations, figures, tables, and references. Command, environment,
and in-document label completions are available in Monaco. Select the main TeX
entry when editing an included chapter, or add a `% !TeX root = ../main.tex`
comment. Compiler diagnostics for the current file link back to their source line.

PDF review supports text highlights, sticky notes, comment threads, freehand ink,
annotation colors, resolution, deletion, and undo/redo. Reviews are automatically
saved beside the source as `<source>.openbitfun-review.json`; include that file
when moving or sharing the project. **Save PDF** writes an editable
`<paper>.annotated.pdf` to the workspace. **Export annotated PDF** saves a copy
on the viewing device. Saved PDFs embed their review state so notes and threads
can be edited again when reopened in OpenBitFun; other PDF applications see
standard PDF annotations. Replacing an existing output checks its current
version and asks before overwriting an externally changed file. If the review
file changes elsewhere while this window has unsaved notes, saving pauses until
you choose **Replace with my notes** or **Load the file's notes**; Undo restores
the notes replaced by loading. Encrypted PDFs can be reviewed, but **Save PDF**
and **Export annotated PDF** are unavailable for them.

Annotations retain PDF page coordinates across compilation. Check their positions
when a revision changes the layout; after recompiling, the preview shows a
reminder until you select **Positions checked**.
LaTeX source remains the place to change manuscript text and figures.

![LaTeX source, PDF preview, and review notes in a sample writing workspace](../../../docs/images/paper-writing-workbench.png)

The image uses a sample paper in an isolated UI fixture.

Install `latexmk` and the selected pdfLaTeX or XeLaTeX engine on the machine that
owns the workspace. For SSH, Docker, and WSL workspaces, compile in that
environment. In Peer Device Mode the selected Desktop host must advertise
LaTeX preview support. Mobile and bot surfaces can continue an existing writing
session and receive PDF files saved to the workspace by the agent.

Preview compilation uses temporary files and accepts PDFs up to 8 MiB.
It disables shell escape and skips `latexmk` configuration scripts.
Enable automatic compilation for projects you trust.

## Global agent instructions

Put personal instructions for local OpenBitFun sessions in
`~/.openbitfun/AGENTS.md` (`%USERPROFILE%\.openbitfun\AGENTS.md` on Windows).
If `OPENBITFUN_HOME` is set, the file is read from that directory instead.
A non-empty file replaces Codex's global instructions, including
`AGENTS.override.md`. If the OpenBitFun file is missing, empty, or whitespace-only,
OpenBitFun keeps loading Codex's global instructions as before. OpenCode,
Claude Code, and project instruction files continue to load independently.

After editing the file, run `/reload instructions` in the session. The next
message rebuilds its instruction context. Remote SSH/Docker workspaces use
their workspace instruction files and do not load the controller's global files.

## Project agent instructions

OpenBitFun selects one instruction family at the workspace root, in this order:

1. AGENTS: the first non-empty file among `AGENTS.override.md` and `AGENTS.md`.
2. Claude: the first non-empty file among `CLAUDE.md` and `.claude/CLAUDE.md`,
   followed by `CLAUDE.local.md` and `.claude/rules/**/*.md`.
3. OpenCode: local instruction files referenced by the project OpenCode configs.

Missing, empty, and whitespace-only files do not block a fallback. Once a
family supplies instructions, lower-priority families are skipped. A Claude
family containing only local notes or path-scoped rules still counts as selected.
Path-scoped rules load only after a matching file is read, and only when the
Claude family is selected. Use `/reload instructions` after changing the files
to rebuild startup context on the next message.

## Conversation whiteboard

In a workspace conversation, open the tools pane from the header and select
**Whiteboard**, or choose **Whiteboard** from the composer's **+** menu. Draw, type or connect shapes while the conversation stays open.
Choose **Sticky note** (or press **N** in the canvas), then double-click it to write.
**Attach selection** and **Attach board** capture a snapshot for the next message.
The main Agent uses the local Excalidraw+ tool conventions. Use
`search_scene_content` to find labels and connectors, `edit_scene_content`
to change them, and `create_mermaid_diagram` or `create_diagram` to draw.
It can also create sticky notes, tables, charts and slide frames, transform
elements, check layout and take PNG screenshots. Tool calls in one turn share
a draft. Choose **Apply to whiteboard** to apply the draft in one undo step.
Desktop renders drafts and screenshots in its built-in WebView, even with the
whiteboard sidebar closed. A standalone headless Agent uses Chromium, Chrome or
Edge on its own host. The attached board stays in the workspace.

| Personal whiteboard action | Agent tools |
| --- | --- |
| Inspect the attached scene or selection | `list_scenes`, `get_scene`, `get_scene_content`, `search_scene_content` |
| Change shapes, labels, connections and stacking order | `edit_scene_content`, `transform_elements` |
| Draw or revise a diagram from stored source | `create_mermaid_diagram`, `create_diagram`, `get_diagram` |
| Add notes, data or an embedded image | `create_sticky_notes`, `create_chart`, `create_table`, `add_image` |
| Inspect placement and render a PNG | `check_scene_layout`, `take_screenshot` |
| Build and maintain slide frames | `create_slide`, `compose_slide`, `compose_slides`, `list_slides`, `update_slide`, `duplicate_slide`, `delete_slide`, `set_slide_animations` |
| Look up drawing conventions | `read_freeform_format`, `read_diagram_format`, `read_presentation_format` |

The local tools follow the [public Excalidraw+ conventions](https://plus.excalidraw.com/docs/mcp/tools).
The scene ID is scoped to the attached conversation. Image imports accept
embedded data URLs. Slide notes and reveal steps are saved as frame metadata.
The layout checker reports text overlaps and text or elements outside their
containers and frames. Tool schemas describe the options available locally.

If a captured object changed, attach a fresh snapshot and ask for a new proposal.
The working scene and its review files live in the workspace under
`.openbitfun/whiteboards/`. Each conversation has its own canvas.
Use **Add to whiteboard** on a Mermaid reply to continue editing its diagram.

## Independent MiniApps

MiniApps use a customizable titlebar in independent windows, with native macOS
traffic lights and the main application's right-hand Windows caption controls.
The return icon brings the app back to OpenBitFun. Inside OpenBitFun, MiniApp actions live on
the main top bar, alongside an icon to open an independent window. System app
installation actions are available from **More app actions**. Customization uses
the Creative mode icon; the default action group has no reload icon.

Each app can customize `chrome.titlebar` in its `meta.json`: title and icon
visibility, alignment, density, app button shape, semantic colors,
and app action buttons. Draft previews include the same titlebar renderer used by
the native shell. The titlebar logo is hidden by default; set `showIcon: true` to
display it. The settings travel with imports, marketplace packages, saved
versions and rollbacks. App actions emit `chrome:action` in the current view;
minimize, maximize, drag, resize, close and return remain host operations.
System button placement and appearance follow the host platform. Legacy
`controlsPosition` values are preserved but do not move system controls. macOS
keeps the main window's toolbar height and native control inset for both densities;
draft previews reserve that space without drawing imitation traffic lights.
Missing configuration uses the default custom titlebar. Existing exported apps
need **Update system app** and a restart to use the new Shell. Older hosts and
Shells remain compatible; custom chrome support is advertised as
`miniapp_custom_chrome_v1` without changing the v1 launch-record format.

Installed MiniApp cards offer **Open in app** and **Open in a window** before
launch, including when an update is available. Running state appears on the
same card. Selecting the current destination focuses it; selecting the other
destination transfers it after confirmation. App details provide **Stop** and
**Add system app** without requiring a launch first. A tab also provides **Open in
a window** and **Add system app**. Every generated icon carries the OpenBitFun
mark in its bottom-right corner. System launchers are placed in the user's
Applications folder on macOS, Start Menu on Windows, and application menu on Linux.
System app names show the app title without internal IDs. Once added, app details
and the tab header offer **Update system app** and **Uninstall system app**.
Updating refreshes older numbered or oversized launchers. Uninstalling removes
only owned system entries, retaining the MiniApp, saved data and running tasks;
it can be added again later. Removing an entry through the OS is also detected
when app details are reopened.

The system launcher can start OpenBitFun in the background. Closing the last tab
or independent window stops that MiniApp's Worker, Agent runs and streams.
During a window/tab transfer, a prepared destination keeps the instance alive;
late close notifications from the source do not stop it. **Stop** ends an instance
even while a presentation is open. A crashed shell is cleaned up after its lease
expires. Refreshing, hiding a window or switching device surfaces is not a close.
An explicit quit of OpenBitFun ends its host runtime. Window/tab switching reopens
the document and retains saved data; save unsaved page state before confirming.
The source closes only after the destination is ready. One installed app is bound
to one workspace per host until its instance is stopped.

Each standalone MiniApp window is opened directly by the native NSH desktop
shell (`src/nsh-ui/src/miniAppWindows.tsx`) over the host shell channel, sharing
the OpenBitFun host's instance registry, storage, worker runtime, and native OS
dialogs without a separate sidecar binary. macOS exports write a lightweight
shell launcher script plus the MiniApp ICNS icon and app identity; Windows and
Linux entries invoke the installed OpenBitFun executable with
`--miniapp-launch <manifest>`. The full Desktop binary is never copied into an
export. Updating an older system app upgrades its launcher and icon while
retaining its launch identity and saved data.

On macOS, Dock icons for exported MiniApp bundles come from each bundle's own
ICNS, using the catalog glyph and fixed brand watermark with a rounded body and
transparent canvas inset. After upgrading an older exported app, choose
**Update system app**, then quit and reopen that MiniApp to load the updated
launcher and icon.

Standalone MiniApp windows are built as part of the standard NSH desktop bundle
(`pnpm run desktop:dev` / `pnpm run desktop:build`) with no separate sidecar
build step.

An independent window displays its own Agent permission requests through the
shared runtime mailbox. Legacy MiniApps that call `agent.cancelStaleRuns` on every
reload must use explicit per-turn cancellation instead in managed instances;
automatic reload cleanup is rejected to preserve running work during transfers.
The independent shell uses the configured light/dark mode at launch; its native
chrome does not yet mirror live theme customizations from the main window.

Independent windows have an app-specific **Hi** chat panel, enabled when the app
claims the composer through `app.chat.claimComposer()`. The app can supply its
title, welcome text and suggestions; messages continue through its existing
`chat:userMessage` handler and Agent session. The panel follows only the app's
bound topic and supports streaming replies, per-turn Stop and approval hints.
Its launcher, floating panel, message typography/bubbles and composer compile
the same style sources used by the main window's Hi and FlowChat. This shares
appearance without adding React or the main window's runtime to the Shell.
Collapsing or releasing chat does not stop accepted work. After a MiniApp closes
or transfers to an independent window, the main window's Hi collapses when only
its pinned control conversation remains (or no tabs remain). Other conversation
tabs keep it expanded; topic switches and reloads do not trigger this cleanup.
Compatible hosts advertise
`miniapp_chat_snapshot_v1` to restore the latest 16 turns plus current execution
after a reload or event gap; older hosts keep live chat and display the history
limitation. Existing system apps need **Update system app** and a restart to
load the new Shell chat assets.

Independent presentation is unavailable for remote workspaces, Peer Device Mode,
mobile/bot control, and detached CLI jobs. These entry points do not silently
launch a local copy. App content control is reserved but not yet advertised.

## OpenCode model services

In **Settings → Models**, add **OpenCode Zen** for free models or pay-as-you-go
access, or **OpenCode Go** with your Go API key. Zen uses the public key when
the API key field is empty; paid models require your own key. Fetch the model
list to select each model's Chat Completions, Responses, or Messages route.

Free-model requests include OpenCode gateway headers and map the session's Bash
and Read tools to the gateway's lowercase names. If the model requests a tool
that the session does not provide, the request ends with an explicit error.
The public free-model route uses matching session headers and excludes the old
request header. For a free model, choose OpenCode Zen and leave the key empty or use the literal `public`.

## Session storage directories

The workspace and session action menus include **Open session storage directory**.
The workspace action opens its managed sessions root; the session action opens
that session's subdirectory. Empty workspaces create the sessions root on demand.
Remote SSH/Docker workspaces open their locally stored session mirror, not the
remote project directory. These actions are unavailable in Peer Device Mode,
browser clients, and for detached sessions owned by another host.

For manual recovery, exit every OpenBitFun instance using the session and back
up its complete directory before editing or moving files. Moving a directory
does not update the workspace bindings in its metadata or saved configuration.

## Computer Use control

Computer Use opens a visible control session. Its status card shows the current
target and mode, with a preview and **Stop control** button. The preview displays
the agent's virtual pointer separately from the captured application pixels.
Stopping from the card, the operating system, or task cancellation revokes the
session; a new explicit start is required. Sharing also ends when the turn ends.

The tool's `start_control` action selects `observe`, `background` (the default),
or `foreground`. Observation cannot send input. Background actions preserve your
foreground application and physical pointer where the application supports
semantic or directed input. A request that needs the desktop keyboard/mouse seat
returns a foreground requirement rather than silently switching control mode.
On macOS, native accessibility actions and an exact-window directed-input route
support background operation without taking over the human foreground window.
The directed route prepares only the target's internal focus, preserving the
requested mouse modifiers. Foreground mode remains separate and can use your
physical pointer and focused keyboard input.

The directed route passed a full five-action Tool/native program on a dedicated
canvas: click, text, menu shortcut, scroll and emoji input, with one final
observation. The observer kept its foreground focus and window order; its input
and the human cursor were untouched. The measured 466 ms includes observation,
not model reasoning. This proves the tested controls, not universal support for
every application.

Claw, Standard, Ultimate and Creative agents can use ComputerUse directly; the
ComputerUse subagent is optional. Known input sequences can use `app_batch` with
one final observation. Every step is checked before the first input, including
image identities, coordinate ranges and grid indices. A partial failure retains completed input receipts so
already submitted text or commands are not replayed. Visual models can target
unlabeled controls and canvases using pixels from the bound window screenshot;
missing accessibility labels do not by themselves prevent visual observation.
The capabilities reported by `control_status` describe available backend routes,
not support for every control or gesture. For a known search field that submits
on Return, combine text with `focus` and a Return key step, then inspect the
results before selecting one. Focus-and-type by itself is already one call;
batching cannot repair an unavailable input route.

ComputerUse also reads and writes plain text on the **runtime host's clipboard**:

```json
{"action":"clipboard_set","text":"Text to copy\nincluding another line"}
{"action":"clipboard_get","max_output_bytes":65536}
```

These actions work on Windows, macOS and Linux without activating an application.
They do not paste or submit text. `clipboard_set` replaces the clipboard; an empty
string clears its text. Unicode and line endings are preserved. Text containing
NUL or exceeding 16 MiB is rejected. `clipboard_get` returns `text`, the original
`byte_length`, and `truncated`; its output limit defaults to 64 KiB and caps at
1 MiB, ending on a UTF-8 boundary. The older `max_bytes` name remains accepted.

Windows uses the built-in Windows PowerShell and Windows Forms clipboard APIs;
macOS uses AppKit through the built-in JavaScript bridge. On Linux, install
`wl-clipboard` for Wayland, or `xclip`/`xsel` for X11, and run OpenBitFun in that
desktop session. Wayland does not silently fall back to an XWayland clipboard.
Helpers have a ten-second deadline. A failed write may already have changed the
clipboard; inspect it before retrying. Image/file clipboard formats are not
exposed by these text actions.

Clipboard access obeys the ComputerUse session and Stop. Window-only sharing
does not grant access to the global clipboard. SSH workspaces and headless hosts
reject these actions; a remote controller uses the executing desktop host's
clipboard, never its own local clipboard as a fallback.

On macOS, persistent ScreenCaptureKit window sharing uses the system's sharing
controls. macOS 12.3 or newer is required for capture; system indicator appearance
depends on the OS version. Hidden or minimized targets must be restored before
observation. On Windows, Windows.Graphics.Capture retains the native capture
border. Background controls use UI Automation and supported window messages;
standard Edit/RichEdit fields preserve unselected text when inserting or
replacing the current selection. A field may be selected by its observed node,
image coordinates, or the bound window’s existing focused native edit control.
Unsupported providers return a capability error. These Windows paths have
cross-compilation coverage; interactive Windows acceptance is still pending. Windows does not
have the macOS Sharing menu.

Windows accessibility requests return after ten seconds if the application's
provider stops responding. Stop remains available and prevents input that has
not yet been submitted. An `INPUT_OUTCOME_UNKNOWN` error means the application
may still complete the input: wait for it to recover, then observe before taking
another action. OpenBitFun does not automatically repeat the click or text. While
that native call is still running, new accessibility requests return
`AX_PROVIDER_BUSY`; a provider that never returns requires the target to recover
or OpenBitFun to restart. A missing preview only means no valid image is available
(including observations requested without images); it does not mean that the
control status is unavailable.

See the [cross-platform control contract](../../../docs/architecture/computer-use-control.md)
for platform limits, lifecycle guarantees, and native verification scenarios.

### Ubuntu

On Ubuntu GNOME, Computer Use uses the system desktop portal for screen sharing
and foreground input. Start a control session, then approve the surface and
input devices in the system dialog on the machine running Desktop. GNOME owns
its sharing indicator and stop control. Stopping sharing revokes further input;
OpenBitFun never falls back from Wayland to X11 input after denial or disconnect.
Foreground portal input controls the desktop seat and can move your real pointer.

Background application operations use AT-SPI semantic actions and EditableText
when the application exposes them. Read the application state first, then use
its node index. Background coordinate clicks, arbitrary key chords, and games
without accessibility support require foreground mode. A portal-selected image
is bound when portal authorization completes and is not automatically assumed
to belong to an AT-SPI application selected by PID. A running session cannot
silently rebind its stream within the same generation.
Applications must expose accessibility information for semantic control.

The native Linux package is a tarball (`OpenBitFun-Desktop-<version>-linux-<arch>.tar.gz`)
that declares no system dependencies. For it, or a directly launched development
binary on Ubuntu, install:

```bash
sudo apt install gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good xdg-desktop-portal xdg-desktop-portal-gnome
```

Source builds additionally need `libgstreamer1.0-dev` and
`libgstreamer-plugins-base1.0-dev`. A running user D-Bus, PipeWire, and a compatible
desktop portal backend are required. Other desktops must install their own
matching portal backend; installing GNOME's backend does not give a headless
server a desktop. Missing plugins or portal capabilities produce explicit errors.

Remote controllers see the execution host's authorization state. System portal
consent may require a person at that host. SSH workspaces and headless CLI jobs
do not acquire a GUI or control the controller's local desktop implicitly.

For focused Linux verification, run
`node scripts/test-linux-computer-use-native.mjs -- --test-threads=1`.
`bash scripts/test-linux-computer-use-atspi.sh` creates its own GTK controls and
checks semantic activation and Unicode selection replacement while preserving
unselected text.
For a headless fixture run, use
`dbus-run-session -- xvfb-run -a bash -lc 'export NO_AT_BRIDGE=0; bash scripts/test-linux-computer-use-atspi.sh'`. `bash scripts/test-linux-computer-use-portal.sh` requires a
real desktop and asks you to select its dedicated fixture window in the system
picker. These fixtures require Node.js 22/24, Rust, `python3-gi` and GTK 3; the
portal fixture also needs the runtime packages listed above.

## Desktop packages

`pnpm run desktop:build` writes the package for the current operating system to
`target/desktop-nsh/`. Local and GitHub downloads use the same names.

| System | Package |
| --- | --- |
| Windows | `OpenBitFun-Desktop-<version>-windows-x64.exe` |
| macOS | `OpenBitFun-Desktop-<version>-macos-<arch>.dmg` |
| Linux | `OpenBitFun-Desktop-<version>-linux-<arch>.tar.gz` |

Use `arm64` for Apple silicon and ARM64 Linux, or `x64` for Intel Macs and
x86-64 Linux. To repackage existing release binaries, run
`pnpm run desktop:build -- --skip-build`. After a successful build, the
packager moves files with the old names for the same product, version and
target into a `previous-packages-<id>/` subdirectory, including old Windows
desktop ZIPs. Windows builds require Inno Setup 6 to create the installer.

### macOS packaging

Open the DMG and drag `OpenBitFun.app` onto Applications to install.
Pass `--updater-archive` to also create
`OpenBitFun-Desktop-<version>-macos-<arch>.app.tar.gz` for the updater.
DMG creation needs Python 3.11 or newer with pip. Packaging searches `python3`,
versioned interpreters, Homebrew, python.org, pyenv, and uv; set
`OPENBITFUN_DMG_PYTHON` only to force a specific executable.

## macOS application icon builds

Development uses the committed macOS ICNS fallback and does not require Icon
Composer. Packaged macOS 26/27 builds also include the native Icon Composer
catalog; earlier macOS releases use the static fallback. Building a distributable
macOS bundle requires full Xcode 26 or newer selected through `DEVELOPER_DIR` or
`xcode-select`. The packaging command rejects a missing catalog instead of
silently shipping only the legacy icon. See the
[brand resource guide](../../../assets/brand/README.md#macos-icons) for regeneration
and focused validation commands.

## macOS menu bar

The menu bar uses the solid ring brand mark as a transparent template logo that follows the system's light
and dark appearance. The number beside it counts sessions with unread completed,
failed, or interrupted results in the current device's loaded session list.
Transient and internal subagent sessions are excluded. Viewing the result in a
focused conversation acknowledges it; the number disappears when none remain.
Clicking the menu bar icon always shows and focuses the main window, including
when it is already visible; repeated clicks never hide it. Opening the main
window alone does not mark other conversations as read.

When viewing a peer device or SSH workspace, the count follows the displayed
sessions and updates the controller Mac's menu bar. It does not change the
remote host's tray or execution state.

## Application updates

New versions appear in a fixed 368 × 224 px bottom-left card that stays until an explicit
action. Only narrow viewports constrain its width; content and update status do not
resize the card. Clicking outside does not dismiss it. The card shows up to three lines
from the first paragraph of the release notes, omitting Markdown formatting and
decorative content. Releases without a summary use a quiet brand imprint and fine
rules in the reserved body area, without placeholder copy. The actions remain at
the bottom, and long error messages use a two-line preview with the full text on hover.
Errors reduce the introduction to one line to keep feedback and retry controls visible.
Select the version title to open the full release notes in a 600 × 480 px details
dialog, constrained by the viewport. Both cards share a frosted surface with an even,
softly blurred blue and cyan tint at low intensity. Semantic color and blur
tokens keep this material consistent across themes. Dark mode gently lifts the base,
adds a broad soft reflection and a thin inner highlight, and retains a muted cyan
companion to the icy blue tint. High-contrast and
reduced-transparency modes use a solid surface. The dialog header shows the product and release version
once. Release notes are always expanded, with a clear introduction, compact
section headings, and evenly spaced list entries. Typography uses semantic
dialog-title, body-md, section-heading, and supporting-text roles; introduction
and details share the same standard body size. A space-8 gap separates the title
from the reading area. The header, reading column, and footer share one inset.
The body scrolls while
the standard dialog footer keeps update actions and download progress visible.
The footer uses the primary action for download or install and a neutral action
for skip or restore; downloading shows only a progress bar. No-summary releases
center a larger official brand mark on the same frosted surface, filling the
reserved body without placeholder copy or a repeated version number.
Closing the card or reading the notes keeps a blue dot on the bottom-left
settings gear and **Check for updates** in its More menu. Hover to see the
available version, or select the menu item to reopen the download/skip card.
**Skip this version** suppresses reminders for that version only. An explicit
manual check can revisit a skipped release without restoring automatic reminders.

Choose **More → Check for updates** for a manual check. The single menu row shows
only the action and its temporary checking state. Up-to-date, already-downloaded,
and failure results use the notification system; an available release reuses the
download/skip card. Results still arrive if the menu closes during the check,
and reopening the menu does not replay them. Checking never opens About or starts a download.
The menu item is always present in desktop builds, including development.
Manual checks use the configured update feed. Development builds skip automatic
checks and do not restore discovery from previous runs; starting the app or opening
More cannot create a new-version reminder without a manual check in that run.
Packaged builds restore only valid discovery for the installed host version.
Available releases must have a higher semantic version: an equal version, an older
release, or build metadata alone never creates a reminder. The displayed `-dev`
suffix is a UI label and does not participate in update comparisons.
Browser-only surfaces omit desktop update actions.
About only contains
product identity and build information.

Choose **Download update** to download and verify an update while continuing to
use OpenBitFun. Downloading does not install or restart the application.
When the navigation footer is visible, a dot travels from the download button to
the circle beside **More**. Only after it arrives does the navigation circle appear and the
card close. The circle fills from bottom to top using downloaded bytes, with a
gently flowing wave along the rising surface.
Hover for the percentage, or select it to reopen the progress card.
Hover subtly enlarges and brightens the circle itself, and pressing gently
compresses it. The surrounding hit area stays transparent, while keyboard focus
retains the design-system focus ring.
The progress card retains the version and introduction, with only a progress
bar along the bottom and no status sentence or percentage text.
Until the total size is known, a shallow wave flows continuously along the bottom
of the same circle, with a steady fill level and a tooltip showing the downloading
status. As soon as the total arrives, the same wave continues flowing while its
level follows real byte progress. No dot-grid spinner or fabricated percentage
is shown.
Keyboard activation uses an immediate handoff; hidden
navigation keeps progress in the card.

When the download finishes, the navigation circle changes to a solid success
color with no border and a contrasting checkmark. No completion card or dialog
opens automatically. Select the checkmark to open the installation confirmation
directly. More no longer shows a reminder for the downloaded version.
Failed downloads return to the reminder in More; an older downloaded package
keeps its own installation checkmark if a newer download fails.
Installation restarts OpenBitFun on this device and interrupts its active sessions.
Choosing **Later**, or closing the confirmation, keeps the downloaded update.
The checkmark remains available whenever you are ready.

Downloaded updates remain available after closing and reopening OpenBitFun; the
signed package is verified again before installation and is not downloaded again.
If installation fails, the pending update remains available to retry. Use
**Download again** in the error dialog if the cached package is damaged.

On macOS the update replaces the application bundle in place (asking for an
administrator password when the bundle's folder is not writable) and restarts.
On Windows, install the EXE once to switch from an older portable ZIP to the
installer update path. On Linux, download the tarball and extract the full
package into a user-writable directory.

Installed builds of the earlier Tauri-based desktop update into the native app on
macOS through their usual update flow: the release lists the native package under
the key those builds read, the bundle keeps their executable name as a link to the
native runner, and settings, workspaces, sessions and accounts are read from the
same data directories. On Windows and Linux those builds report that no update
package exists for their platform; install the native package manually. Window
size and position, UI-only preferences kept in the old WebView storage, the
desktop pet window and desktop cards do not carry over.

Application updates always belong to the local desktop, including while viewing
a peer device or a remote workspace. They do not install software on the peer or
cancel independently running detached jobs on another host. Connections through
the restarting desktop are interrupted.

## Windows WSL workspaces

Choose **Work location → This computer**, then **Work environment → WSL**.
Select an installed Linux distribution, optionally enter a Linux user under **Advanced settings**, then
connect and choose a folder inside that distribution. **Refresh distributions**
reloads the list after you install another distribution. No SSH server or SSH
credentials are needed. WSL must already be installed and the distribution must
have completed its first-run setup on the Windows host.

Files, search, Git, Agent commands, and terminal sessions use the selected Linux
filesystem and processes. Paths use POSIX separators. Saved connections retain
the distribution and optional user for reconnect; omitting the user uses the
distribution's configured default user.

In Peer Device Mode, the selected Windows Desktop host owns WSL discovery and
execution. Older peers and CLI peers explicitly refuse native WSL setup;
non-Windows hosts show an unsupported state. Existing mobile and bot session
controls can continue driving a host session, but do not expose WSL connection
setup. Detached Dispatch does not provision WSL connections. SSH port forwarding
is unavailable for native WSL targets; use Windows WSL networking to reach a
Linux service.

## Remote SSH file handle errors

If writing files and browsing directories both start failing with
`Limit exceeded: handle limit reached`, update OpenBitFun to a build containing
the SFTP handle-lifecycle fix. Earlier builds can exhaust a client-side counter
even when the server has already closed the files. Save ongoing work before
manually disconnecting and reconnecting the remote workspace as a temporary
recovery; reconnecting can interrupt its terminals and commands.

This message alone does not establish a server configuration problem. Raising
server limits only delays a leaked-counter failure. Running `ulimit` in a new
SSH shell does not change the limits of the already-running SFTP subsystem.
OpenBitFun does not modify the remote user's shell startup files, SSH daemon
configuration, or OS limits automatically. If the problem persists after the
fix, capture the OpenBitFun version and logs plus the server's SFTP implementation
and advertised limits so genuine concurrent-handle or server resource exhaustion
can be distinguished from a client lifecycle problem.

## Development startup

Run `pnpm run desktop:dev` from the repository root. It builds the UI bundle
(`nsh build src/apps/desktop-nsh`), the backend library
(`cargo build -p openbitfun-desktop --lib --profile desktop-dev`) and the runner
(`src/apps/desktop-nsh/native`, `--features runner`), then starts
`target/desktop-dev/openbitfun-nsh` with `NSH_APP_DIR=target/desktop-nsh/nsh`. The NSH
crates require Rust 1.97 or newer.

Development shares the installed app's existing settings, workspaces and sessions
by default:

```sh
pnpm run desktop:dev
pnpm run desktop:preview:debug   # run the last build without rebuilding
```

Use `--isolated-data` for separate development data under the current checkout's
`.openbitfun/desktop-dev/{user,home}` directories. Existing isolated data stays in
place and remains accessible with this flag; switching modes does not move or
delete sessions. Explicit storage environment overrides remain authoritative,
and `--shared-data` is still accepted as an explicit alias for the default.

## Windows release signing (maintainers)

`Desktop Package` uses Certum SimplySign on the hosted Windows runner. Configure
these repository Actions secrets before publishing a release:

| Secret | Value |
| --- | --- |
| `CERTUM_USERNAME` | SimplySign login account |
| `CERTUM_OTP_URI` | Full `otpauth://totp/...` provisioning URI, including its original algorithm, digits and period |
| `CERTUM_KEY_ID` | SHA-1 fingerprint of the activated Code Signing certificate |

The OTP URI is provisioning data from the activation QR code, not a current
mobile token, an email activation code or the certificate PIN. Do not paste it
into an issue, PR, log or online QR decoder. Certum's
[activation instructions](https://support.certum.eu/en/how-to-activate-access-to-simply-sign-application/)
describe the activation-link email and separate activation-code email used to
show the QR code. If the original provisioning data is unavailable, contact
Certum/the reseller about regaining access; do not assume the Desktop login can
export it. Replacing the provisioning seed also requires updating the CI secret
and potentially reactivating the mobile app.

The workflow packages the native app, opens the SimplySign session and signs
the runner executable and backend DLL. Inno Setup builds the EXE from these
files. The workflow signs and tests the installer and adds its detached
signature for publication.

Verification requires Windows Authenticode trust, the configured signer and a
timestamp. Any failure blocks artifact upload. A publication run requires all
three secrets; an artifact-only run with none configured explicitly builds
unsigned packages. Partial configuration always fails. No PFX/private-key export
is required, and the existing updater signing key remains unchanged.

Login uses a pinned community action, not an official Certum CI API. Its GUI
login compatibility and any additional certificate PIN prompt must be validated
with the actual account before the first signed release. Diagnostic screenshots
are disabled. A timed-out signing step must be investigated rather than bypassed.
Only trusted release code should receive the secrets. Code signing identifies
the publisher; it does not guarantee that SmartScreen reputation warnings vanish.

Focused checks:

```sh
pnpm run check:github-config
node --test scripts/ci/native-release-tooling.test.mjs
pwsh -NoProfile -File scripts/ci/sign-windows.test.ps1
```

The PowerShell test uses mocked signing results; a Windows build with the real
certificate is still required to prove cloud signing and timestamp/trust validation.

## Marketplace sources

Open the **Skills** scene, choose **Skill Marketplace**, then **Marketplace sources**.
The default source is the enabled official `https://skills.sh` marketplace. You can
edit, disable or remove it, add sources, and save an empty list to stop searching.
Each source has its own name, API format (**skills.sh** or **SkillHub**), deployment
root URL, optional Bearer API token and enabled state. Include any deployment
subpath, but do not append `/api/search` or `/api/v1` to the root URL.

All enabled sources are searched concurrently. Results are interleaved, labelled
with their market name, and retain their installation identity. Errors from one
source are shown without hiding successful sources. The original `SKILLS_API_URL`
environment override applies to the default official skills.sh URL; an explicitly
configured custom URL takes precedence. Disabling or deleting the official source
also disables its environment override.

SkillHub uses its ClawHub-compatible search API and native ZIP download API, and
installs supporting files into OpenBitFun's user or project Skills directory. An
existing destination is preserved and reported as a conflict. skills.sh-compatible
sources use the existing repository-based `npx skills` installer: a custom search
API does not supply a custom ZIP download protocol.

Tokens are stored in the serving host's application configuration; browser login
sessions are not shared with OpenBitFun. The market is currently available in the
local Desktop scene. Peer mode and older hosts show unsupported states. SSH/Docker
project installation remains unsupported; choose user scope to install on the
serving host. Mobile/bot controls, CLI peers and Detached Dispatch do not gain a
marketplace configuration or installation entry point.

## Files sent through WeChat

Send an ordinary file or a native video in the paired WeChat chat to make it available to the
selected Agent session. OpenBitFun downloads and decrypts the file, saves it in
a unique `.openbitfun-inbound-<id>` directory inside that session's workspace,
and supplies its path to the Agent. Existing files are not overwritten. File
contents stay out of the message text; the Agent can read the saved file using
its tools. Files remain available for later turns and can be removed manually
when no longer needed. On POSIX filesystems, directories use `0700` and files
use `0600` permissions.

A message accepts up to five files totaling 30 MiB. Missing download information,
failed downloads, and unavailable workspaces produce an explicit error instead
of submitting an empty message. Complete pending menu selections or approvals
before sending a file.

SSH workspaces use the session's remote filesystem and never fall back to the
host's local filesystem. Cross-device bot sessions negotiate `session_attachments_v1`,
transfer the bytes through encrypted device RPC, and use the path returned by the
execution host. Upgrade an older target host when prompted; file input is never
silently omitted. Accepted writes finish on the target even if the controller
disconnects. Retries with the same attachment identity reuse identical saved bytes
and reject changed or incomplete content. This input path does not submit
attachments to Detached Dispatch jobs.

Messages from one WeChat peer finish attachment preparation and turn admission in
receive order. Model replies run independently, so approvals and follow-up input
remain available. Failed image downloads also reject the message with a visible
error instead of silently submitting empty or partial media input. Native videos
are delivered as unchanged `.mp4` files through the same local/remote path;
video analysis depends on the Agent's available tools. Voice messages without
transcripts currently return an unsupported notice.

## WeChat session result notifications

While the WeChat bot is running, completed turns in its currently selected local
session can send their text to WeChat without a new incoming message. This includes
scheduled jobs and turns started in the desktop window. Turns started by that same
WeChat bot retain their normal reply path and are not pushed a second time. Failed
turns and empty output are not pushed. Use a dedicated session if desktop activity
should not appear in WeChat.

Delivery still needs a valid WeChat reply context and available channel quota;
this feature does not bypass either restriction or impose an additional daily
three-message limit. Several queued results are combined into one reply of at most
4,000 UTF-8 bytes, favoring the newest results. Longer output is truncated; the full
answer remains in the session. These pushes share the channel quota with normal
replies, including any split replies.

Unavailable reply context and send failures keep output in a bounded, in-memory
queue for retry. Sending another WeChat message refreshes the reply context and
wakes the sender. The queue holds at most 20 results per recipient for 24 hours;
older entries are discarded. Restarting or replacing the bot clears pending output.
This is best-effort notification, not a durable message inbox. Switching sessions
or devices discards output from the previous selection before sending.

Proactive notifications currently require the session runtime and WeChat bot to
run on the same OpenBitFun host. A session on that host may use an SSH workspace;
this does not make it an account-device session. When switching the bot to another
account device, the existing reply includes an explicit notice that proactive
scheduled-job and desktop-result notifications are unavailable there. Ordinary
WeChat-initiated requests keep their existing cross-device reply path. This feature
does not add cross-host Peer Device or Detached Dispatch result delivery.

## Pruning session context

In the session composer, `/prune` can recover a long conversation even when its
model cannot summarize it. It keeps the latest three dialog turns, replaces
images with text, and keeps earlier user prompts within the compaction budget.
Use `/prune N` to choose the number of recent turns, or `/prune 0` to keep
only budgeted user prompts. The original transcript and attachments remain available.

## Image input limits

For a vision model that accepts only a limited number of images, set **Images
per request** in its model settings (for example, `3`). Leave it empty to
keep the existing image-history behavior. The saved model field is
`max_images_per_request`; it limits input images, including user attachments,
retained history, and tool results, rather than generated images.

User submissions above the configured limit are rejected before entering the
conversation. Pools and channel routes use the smallest configured limit among
their enabled vision models when admitting new attachments, so fallback models
can accept the same batch. Each model request keeps the newest image-bearing
messages within that limit and includes an omission notice for pixels left out. The Agent can
read omitted files again in smaller batches; the original conversation is retained.
After the model answers, later requests keep the tool results and available
image paths so the Agent can reopen a screenshot when needed. Earlier user
uploads can also become references when the context fills up, even with
automatic compression off. These changes leave saved attachments intact.
Each selected model or fallback channel uses its own limit at the executing host;
older hosts must be upgraded to enforce this optional setting.

## Classifier Router services

On a development build with Smart mode enabled, a classifier service can use
the existing OpenAI Chat Completions configuration. Add its API service and
model in Settings > Models, then select it in the Smart mode configuration.
For the local classifier service, use:

| Setting | Value |
|---|---|
| Request format | OpenAI Chat Completions |
| Base URL | `http://127.0.0.1:8767/v1` |
| Model | `router-qwen35-0.8b` |
| API key | `local-router` placeholder when the model editor requires a value |
| Context window | `32768` |
| Router compatibility | Classifier Router |
| Request timeout | Start with the service's documented allowance, such as 120 seconds for cold or long inputs |

Use **Save and check connections** in the Smart mode configuration. Once the
model is selected as the Router service, its model-card and editor checks also
use the same classifier protocol with the configuration being tested. An
unselected ordinary model still receives chat/tool checks. The existing primary and
economy models remain independently configured. Router classification and
automatic history preparation do not change subagent model selection.

The Classifier Router profile sends exactly two full system/user messages,
uses `router.probabilities.simple_type` for the existing economy threshold,
and consumes complete `usage.prompt_tokens` for input-budget calibration.
It serializes classifier calls across sessions within one execution host and
connects directly to loopback endpoints. Other processes using the same
single-concurrency service can still receive a busy response. Every request
keeps the full prepared input; prefix caching stays on the service.

The default compatibility profile preserves the existing token-logprob Router
wire format. An older execution host that does not advertise Classifier Router
support cannot configure this profile through the GUI. Unsupported future
profiles remain readable and fail explicitly rather than using another protocol.
Loopback addresses refer to the machine running the Agent, including a Peer
host; an SSH workspace alone does not move the Router off the execution host.

## Model pools

In **Settings → AI models → Model pools**, create named pools from existing model
configurations. Add/remove members, move them up/down, and choose **Ordered** or
**Balanced**. In a native chat's model menu, switch to **Battery mode** and
choose a pool. Its summary shows the pool name, the last accepted concrete member
and the routing strategy. Click the pool name to choose another pool; manual mode
continues to list only individual models. Pool requests use
each member's configured defaults; session reasoning overrides are hidden while
a pool is selected. A successful explicit model or pool choice is remembered for
new native chats. Existing chats keep their selection; automatic pool failover
does not change the preference. Subagent defaults, built-in overrides and fork
defaults accept a model, a pool, or parent inheritance; a child owns its binding.

Ordered uses the first eligible member when establishing or replacing a binding.
Balanced rotates new assignments across eligible members. Both preserve a healthy
chat binding, even when a higher-priority member recovers or the pool is reordered.
This balances assignments within one Runtime, not tokens, cost, or work across
independent hosts. Native child agents that inherit the parent choice inherit the
pool and receive their own assignment; externally approved fixed bindings stay fixed.

Health comes from actual requests, without background quota or balance queries.
Network failures, throttling, quota exhaustion and unavailable providers cool down;
authentication, billing and permission failures require attention. After cooldown,
one live request probes the member. The **Retry** action permits another attempt
after repairing configuration. Disabled, deleted and incompatible members are
skipped. Health is shared when multiple pools refer to the same model configuration.

Image requests are checked before submission and again when selecting a member.
A text-only member remains eligible when it can call `view_image`, the Agent
allows that tool, and a separate enabled image-capable model is available (either
the image-understanding slot or a multimodal primary/fast default).
Otherwise the pool skips it and selects a compatible multimodal member. Images
in inherited context and later user steering follow the same rule; tool-result
pixels require native image support. Request incompatibility does not mark a
member unhealthy or change the pool's shared context budget.

Each member retains ordinary response recovery, up to ten attempts including the
initial request, with the existing early-stop rules. Before effective output,
network failures, timeouts, throttling and unavailable providers switch promptly
when another eligible member is ready. Without an alternative, the same member
retains ordinary retries. Authentication, permission, billing and quota failures
can also switch members; invalid requests, content-policy rejections and
cancellation cannot. Empty or malformed responses and unclassified provider
failures use member-local recovery first, then may switch without marking that
member globally unhealthy.

Pool traversal has no shared ten-attempt cap: each failed member is excluded for
the current recovery traversal, so an eleventh member remains reachable. Retry
backoff and cooldown use the current member's attempt count. Failover is forbidden
once any attempt in the logical round has produced effective output, even if a
later attempt fails before output. Existing same-model stream recovery remains
available; cross-member recovery never replays output or completed tools.
Switching updates model-specific prompt/tool configuration and provider replay
projection. If no compatible member is available, the request
fails with member states and the earliest known retry time; it never silently
uses the primary model or another pool. Deleting a pool preserves chat references
and any default pointer so users can explicitly select a replacement. Pool edits
run under the main configuration write lock; concurrent edits to the same pool
use the last saved value without stale-draft conflict detection.

Pool chats and subagents use the smallest resolved context window among valid,
enabled text members. The compression trigger is the smallest member input budget
(its context window minus its output allowance and safety reserve), which can
come from a different member. Offline and cooling-down members still contribute;
request-specific tool/image filtering does not expand the common budget. Member
configuration and output limits remain unchanged. Automatic and manual compression
share this budget, and each model round refreshes it after configuration edits.
The selector tooltip shows the pool window and compression trigger above the
current member's details. Limits come from the execution host, including Peer
Device Mode; the controller never substitutes its own model configuration.

Pool definitions are stored in the main configuration at `ai.model_pools`.
New pools receive an ID such as `model-pool-a7k2m9`: six random lowercase letters
or digits after the prefix. The execution host checks for collisions while saving;
renaming or editing a pool preserves its ID and chat references.
Typed defaults live in `ai.agent_model_selections` (`mode`, plus
`subagents.default`, `subagents.builtin` and `subagents.fork`). An absent selections
section is converted from `ai.agent_model_defaults` during configuration loading
and persisted atomically. Migration only adds the new field to the existing file;
startup recovery does not rewrite unrelated source records. Once present, the
whole typed section is authoritative, including empty builtin overrides. Invalid
or null selections are retained and fail visibly instead of falling back.
Imports, whole-config/AI replacements and installer-config repairs perform the
same migration at their ingestion boundary. Fresh configs and resets initialize
typed defaults directly. Runtime reads require the new section; ordinary field
updates and saves do not perform legacy migration.
Legacy defaults remain readable by older versions but are no longer updated.
Legacy client write requests are translated into typed updates on the new host.
Old versions may discard new fields when rewriting the main config; preserving
new settings across downgrade/write/upgrade is not guaranteed. The unreleased standalone pool file is no longer read.

Runtime health, cursors and bindings remain in `model-pool-runtime.v1.json`;
session metadata retains selection intent and the last accepted binding. Runtime
state and pool records do not contain copied API credentials. Pool definitions
and their containing section have no edit revision fields. Typed operations require the execution
host's advertised `model_pool_selection_v1` capability.

Desktop supports local and SSH/Docker workspace sessions through the shared Runtime.
BTW side questions inherit the parent's pool and current binding under both
routing strategies, preserving cache reuse while that member remains usable.
The BTW selector can explicitly choose another pool or a fixed model, including
before the first selected-text question. Peer hosts must advertise
`btw_model_pool_selection_v1` for these typed initial choices; older hosts retain
the inherited path without silently replacing a pool with its current member.

Settings → AI → Session & Memory → Side questions controls the default for new `/btw`
sessions (`ai.btw.model_selection`). The default is `{ "kind": "inherit" }`, which
retains the parent's model, reasoning and pool binding. A fixed model uses
`{ "kind": "model", "model_ref": "<configured model id>" }`; a pool uses
`{ "kind": "pool", "pool_id": "<pool id>" }`. An explicit choice inside a side
question takes precedence and affects only that conversation. Changing the global
BTW default does not change existing conversations. A different model starts with
its own default reasoning, while inherited sessions retain the parent's reasoning.
Unavailable saved choices remain stored and block new side questions until an
explicit choice repairs or overrides them. Peers expose this setting only when the
execution host advertises `btw_model_defaults_v1`; settings and model IDs belong to
that host. SSH/Docker workspace side questions keep their parent's execution root.
The host returns the committed model target with admission so the selector shows
the actual choice without depending on a second request.

Peer Device Mode routes pool operations to capable Desktop/CLI hosts. Standalone
browser clients, detached dispatch, and ACP/external-agent model selection
do not expose pool selection in this version. Mobile/IM clients can continue a
host-owned pool chat, but their legacy model-change operation explicitly refuses
to replace a pool; use a capable desktop controller to change that selection.
Defaults are snapshotted when native sessions are created; unrelated auxiliary
model slots and externally approved immutable model bindings keep their rules.

Validation uses local unit tests, mock HTTP streams, transport capability tests,
and host compilation. These do not establish live SSH/Docker, relay/mobile/IM,
Peer Device or detached-dispatch behavior. No interactive UI validation was run.

### Workspace icons

Open **Project resources** and click the large project icon in the header to edit it.
Choose a built-in Lucide icon for code, learning, design, documents, research, websites,
mobile apps, games, data, business or tools. The **Life & hobbies** group includes travel, food,
fitness, music, reading, home, finance, photography, pets, nature, shopping and movies.
Apply a preset or custom HEX color to any built-in icon.
The default shape remains a folder for local projects and a server for remote projects.
Alternatively, upload a PNG/JPEG/WebP (up to 5 MB and
20 megapixels). The square editor centers light/dark previews below a fixed mode switch. Click
either preview to open the built-in icon picker; choosing a glyph closes the picker. Custom colors
also open separately, keeping the editor size stable. Image mode supports centered square
cropping and zoom independently for each theme. Click the light or dark preview to upload
its image; the emphasized **Choose image** button always sets the default image, preserving
any separately selected dark variant. An existing single
image works in both themes until a separate dark image is set. Uploading a dark image first
also supplies the light/legacy fallback, which can then be replaced independently.
To return to the original icon, select **Built-in icons**, choose the
**Default** glyph and color swatch, and save. Closing the editor cancels its draft.

Icons belong to the workspace catalog on the selected OpenBitFun host. Desktop and CLI
Peer Hosts support reading/editing them; mobile Remote Control displays them read-only.
Older peers and the retired standalone Web Server explicitly do not offer editing. SSH/Docker
projects store this presentation metadata on their catalog host, so an offline execution
filesystem does not need to be opened. Worktrees inherit their main project's icon. Separate
hosts opening the same Git repository do not automatically synchronize their catalogs.

Glyph choices are advertised by `supportedGlyphs` in the icon snapshot. Hosts without
that offer retain color/image editing; glyph writes re-check the offer before submitting.
Legacy color-only edits preserve the stored glyph. Unknown future glyphs retain their
saved identity and display the default artwork with an availability hint. Separate theme
uploads similarly require the `supportsThemedImages` snapshot capability. Older controllers
keep working with the base image, and their image edits preserve the stored dark variant.
When one image asset is unavailable, current controllers use the available variant with
a load warning and keep both saved references intact.

Uploaded images are normalized and stored under the host's user data `workspace-icons/`
directory; moving/deleting the source image does not change the saved icon. Include that
directory together with `workspace_data.json` in a full backup. A workspace metadata-only
export does not embed image bytes; missing assets display the default icon with a load warning
and preserve the saved reference. Unreferenced assets are retained; resetting an icon does
not delete another record's shared image. Unknown icon versions remain intact.

## Control Desktop from a local application

In **Settings → Device → Browser and desktop control → Local HTTP task control**, enable local HTTP access. Choose a listening port (default 38371), name the integration, select its local project workspaces and create a token. Copy the token while it is displayed. Enter a browser origin only for a web page connecting directly. For a task board with its own backend, keep the token in that backend. Each integration can access only the sessions it creates. Revoke its token in the same settings section.

Send requests to the API address shown in Settings with an `Authorization: Bearer <token>` header. The listener binds to IPv4 loopback. The workspace ID comes from the catalog on this desktop. The following example uses a token supplied through the environment.

```sh
base=http://127.0.0.1:38371/v1
curl -sS -H "Authorization: Bearer $OBF_TOKEN" "$base/workspaces"

curl -sS -H "Authorization: Bearer $OBF_TOKEN" -H 'Content-Type: application/json' \
  -d '{"workspaceId":"WORKSPACE_ID","title":"Review issue 17","prompt":"Summarize the affected code","idempotencyKey":"issue-17-attempt-1"}' \
  "$base/turns"
```

| Request | Behavior |
| --- | --- |
| `GET /v1/capabilities` | Read the API version, execution host and supported operations. |
| `GET /v1/workspaces` | List eligible local projects granted to this token. |
| `POST /v1/turns` | Create a regular desktop session and start its first turn. Returns HTTP 202 with `sessionId`, `turnId`, `workspaceId` and admission state. To continue a session, send its `sessionId` and a fresh idempotency key, omitting the title. |
| `GET /v1/turns/{turnId}` | Read current status, waiting reason through `awaiting_approval` or `awaiting_input`, and the terminal reply or error when available. |
| `GET /v1/turns/{turnId}/events` | Subscribe to SSE `snapshot` events with the same bearer header. Use streaming fetch in a browser. Reconnect to receive the current snapshot. |
| `POST /v1/turns/{turnId}/cancel` | Request cancellation of this turn. Read status to observe settlement. |
| `POST /v1/turns/{turnId}/open` | Bring the desktop window forward and request navigation to the owning session. |

Repeat a submission with the same key and payload after a lost response. Reusing the key for different content returns HTTP 409. A busy session also returns 409. A browser disconnect leaves an accepted turn running in Desktop. If Desktop exits during handoff, `outcome_unknown` preserves the original IDs for inspection. Desktop does not replay the prompt automatically. Busy work retains Desktop's normal tool and question handling. Remote workspaces, peer hosts and detached workers are outside this listener's execution scope.
