# OpenBitFun phone app (NSH)

The OpenBitFun app for iOS, Android and HarmonyOS: the same NSH UI as the desktop
(`src/nsh-ui`, responsive compact layout), used as a **controller** of the
account's devices. The phone has no backend of its own and never serves OBP;
the user signs in with GitHub or an email verification code, sees the account's
devices, taps one and drives it with the full UI.

The legacy Kotlin app and the legacy HarmonyOS app stay in
[OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile) (relay
pairing, older hosts).

## Layout

| Path | What |
|---|---|
| `nsh.json` | App id `com.openbitfun.mobile`, version, icon, capabilities, the native crate and the pinned HarmonyOS platform module |
| `App.tsx` | Installs the native controller port, then mounts `src/nsh-ui/App.tsx` |
| `src/nativeController.ts` | `ControllerPort` (`src/nsh-ui/src/controller/controllerPort.ts`) over the native module |
| `native/` | `openbitfun/mobile` (crate `openbitfun-mobile-native`, its own Cargo workspace like `desktop-nsh/native`) |

The native module is a transport and identity adapter, not a product backend:

- `account.rs`: the account APIs every OpenBitFun device uses. Sign-in is a
  device transaction with the identity service. GitHub opens the authorization URL
  from `/auth/desktop/start` in the system browser. Email uses the ticket from
  `/auth/desktop/start?methods=all` with `/auth/email/send` and `/auth/email/verify`.
  For either method, `/auth/desktop/poll` hands
  this phone its token pair (`/auth/refresh` keeps it fresh). The phone
  registers its X25519 public key with the account directory
  (`https://super.openbitfun.com/directory/api/auth/login`, kind `mobile`) and reads the other devices' names
  and keys there. The directory is never a transport.
- `keystore.rs`: the device key, the token pair and the directory token as one
  record. iOS: Keychain, `AfterFirstUnlockThisDeviceOnly`; the iOS simulator
  (an ad hoc signed app gets no keychain group, `errSecMissingEntitlement`) and
  desktop development hosts (macOS/Linux/Windows) keep a 0600 file in the app
  data directory without prompting the OS login keychain.
- `keystore_android.rs`: on Android the record is sealed with an AES-256-GCM
  key in the Android Keystore (`controller/identity.sealed`, 0600). NSH does
  not hand native modules the app's JVM, so the module takes it from
  `JNI_GetCreatedJavaVMs` (`libnativehelper.so`, an NDK public library from
  Android 12) and uses the framework classes (`KeyStore`, `KeyGenerator`,
  `Cipher`). A plaintext record of an older build is sealed on first read and
  removed. Android 8 to 11 (no public `libnativehelper`) and a Keystore that
  refuses to seal keep the owner-only private file (`network().keyStore` is
  `private_file` then, `android_keystore` otherwise). A record the Keystore
  cannot open (restored onto another phone, Keystore reset) is kept and
  treated as signed out until the next sign-in replaces it.
- `device.rs`: the phone's name in the account's device lists (the
  directory's device name and Link's `display_name`, which desktops show
  under "Signed in now"): Android `Build.MANUFACTURER` + `Build.MODEL`
  (`Google Pixel 9`), the iOS simulator's device name, else the iOS hardware
  model (`iPhone (iPhone17,1)`).
- `logging.rs`: NSH owns the `log` facade (Android: logcat tag `nsh`, info and
  up, installed in `JNI_OnLoad`; iOS: the unified log, warnings and errors in
  release builds), so `android_logger`/`oslog` could not be installed; the
  module's and Link's `log` lines go there. A `tracing` subscriber takes
  EasyTier's lines: logcat tag `OpenBitFun` on Android, the host's logger
  elsewhere. Filter `warn` (EasyTier's event bus and route sync `error`),
  OpenBitFun crates `info`; `OPENBITFUN_MOBILE_LOG` or, on Android,
  `adb shell setprop debug.openbitfun.log <directives>` changes it
  (`easytier_core=info`; a bare level such as `debug` replaces the default).
  Fields named like secrets (token, secret, password, credential, key,
  authorization) are written `<redacted>`; panics are logged before the
  previous hook runs. `adb logcat -s nsh OpenBitFun` shows both.
- `controller.rs`: OpenBitFun Link (`openbitfun-link`) joined with
  `NodeRole::Controller` (no OBP listener, no inbound streams, forwards no
  other device's data; desktops list it as a controller, never as an
  unreachable device), the device list (directory rows joined with the Link
  route: `direct_lan`, `direct_ipv4`, `direct_ipv6`, `relayed_peer` with the
  relaying device's name, `relayed_server`), and device connections that redial
  and resume the event stream after a drop. At startup, `openingDevices`
  returns the device list and the entry ranking from one Link snapshot.
  If the route or OBP listener is still unreachable on the first fleet
  connection, the phone repeats just the read-only lookup once after 300 ms,
  with a one-second timeout. Older modules keep the separate list and ranking
  calls.
- `tcp_tunnel.rs` connects the phone's loopback WebView to the selected
  desktop over OpenBitFun Link. An interactive session can also bind a
  file transfer to the same device and session. `desktop_picker.rs` accepts
  an app-owned copy from the iOS or Android system file picker.
- `obp.rs`: OBP to a device over a Link stream, the client side of the account
  mesh handshake (`backend_protocol/ws/mesh_client.rs` in the desktop is the
  reference): TLS to the device's self-signed certificate, `Authorization:
  ObpMesh <proof>` bound to the certificate fingerprint and the pair key, the
  device's proof checked in the `101`, then `hello`/`call`/`ack`/events with
  credit backpressure. The `account-device` scope applies: registry `Proxied`
  commands only; owner-only events are withheld.

A device connection is the same JSON wire as the desktop's in-process backend
(`jsonWireConnection.ts`, kind `mesh`), so the UI runs unchanged.

Port errors are `<code>: <sentence>` with the `ControllerErrorCode` codes; the
UI maps codes to copy. Device commands keep the device backend's own errors.

## Remote desktop on a phone

Open a connected computer's device menu and choose **Remote desktop**.
On devices with Glass support the picture appears after the first frame
decodes. **Quality & display** lets you choose a monitor, resolution,
frame rate and bitrate. **Fit window** follows the viewer size as you
rotate the phone. **Controls & shortcuts** shows the current connection
route and whether you can control the computer or only view it.

In **Controls & shortcuts**, choose a touch mode.

- **Tap & drag** sends a click where you tap. Drag with one finger or hold
  still for a right click. Use two fingers to scroll, pinch to zoom and
  drag with two fingers to pan the zoomed desktop.
- **Trackpad** moves a local pointer. Tap to click, tap with two fingers
  for a right click, or hold **L** with one thumb while moving the other
  to drag. Swipe the middle button to scroll or tap it for a middle click.
  The picture pans to keep the pointer clear of the keyboard and mouse
  buttons. Choose **Reset zoom** to return to the full desktop.
- **Windows multi-touch** passes up to ten contacts to a supported Windows
  host. Use this for Windows touch gestures. Switch back to **Tap & drag**
  to zoom or pan the viewer itself. If Windows stops accepting touch,
  the phone switches back to **Tap & drag** and shows a message.
- Tap **⌨** below the stream to open the system keyboard. On Android the
  button sits on the right to leave room for the system clipboard preview.
  In direct touch with no space below the picture, use the toolbar. If only
  the extra keys appear, tap **⌨** on that row for the system keyboard.
  Swipe the row or tap **›** to reach the Windows, navigation and function
  keys. Tap **↤** at the end to return to the first keys. Active modifiers
  stay visible as you scroll. Tap a highlighted modifier again to release
  it. Closing the row releases all keys and discards unfinished input
  method composition. Select a candidate before closing to send it.
- Use **Send shortcut** for combinations the phone reserves. The copy and
  paste buttons follow the host's shortcuts.

Choose **View desktop only** in the device menu to watch without first
requesting control. If the remote computer denies keyboard or mouse access,
choose **View only** on the error screen. Older computers that cannot enforce
view-only access require an update.

**View only** in **Controls & shortcuts** reconnects without keyboard, mouse,
unlock, clipboard sync or file transfer. The toolbar shows **View only**. You can still toggle the
performance overlay and reconnect from **Controls & shortcuts**.
To allow automatic unlocking on supported computers, enable
**Allow unlocking this device** in the computer's settings. Locking the
computer again ends the session, including clipboard and file access.
Reconnect in control mode to request a new authorized unlock.

If **Lock and disconnect** appears, finish pending transfers and confirm
the remote computer's name before locking it. Close any other sessions
on that computer first. If the lock cannot be confirmed, check the host.
An ordinary disconnect leaves lock behavior to the computer.

### Clipboard and files

Turn on **Sync clipboard** for text and supported images. Allow clipboard
access when prompted. The phone keeps its first readable item private when
you connect or grant access. To paste that item, choose **Controls &
shortcuts** → **Send and paste phone clipboard**. Later copies sync
automatically. Paste waits for the computer to confirm the update. Changing
focus during that wait cancels the pending paste. If a photo exceeds the
clipboard limit, send it as a file instead.

File actions appear in **Controls & shortcuts** when both ends support
transfers and the session allows control.

- To send a file or photo, choose **Send files…** or **Send photo…** and
  select one item. A completed upload appears in the computer's Downloads.
- To receive files, copy them in the computer's file manager, then select
  **Receive copied files** on the phone. Folders and multiple files arrive
  as a ZIP archive. Choose where to save or share the result in the system
  share sheet. On iOS, choose **Save to Files** and a destination, then
  tap **Save**. Keep the same remote session open while choosing a file.
  If you switch devices or sessions, select the file again.
- Use the progress strip to pause, resume or cancel an active transfer.
  The size limit depends on the devices and picker. Follow the message in
  the app if a selection is too large.

## Build and run

NSH requires Rust 1.97 or newer. Add the targets to the toolchain you use to build the app.

```bash
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
rustup target add aarch64-linux-android armv7-linux-androideabi
rustup target add aarch64-unknown-linux-ohos
pnpm run mobile-nsh:check                 # TS (with the shared UI) and the native crate
pnpm run mobile-nsh:test                  # native unit tests (handshake, sign-in parsing, device rows, keystore)
pnpm run mobile-nsh:package:ios-sim -- --run
pnpm run mobile-nsh:package:ios -- --sign "Apple Distribution: ..." --profile App.mobileprovision
pnpm run mobile-nsh:package:android       # needs the Android SDK (platform 35), the NDK and a JDK
pnpm run mobile-nsh:package:android -- --abi arm64-v8a -o /tmp/apk   # one ABI, another output directory
pnpm run mobile-nsh:package:harmonyos     # needs DevEco Studio, its signing config, the OHOS NDK and a JDK
```

Output goes to `target/mobile-nsh/<target>/` (or `-o <dir>`). Android needs
`ANDROID_HOME` (with `platforms/android-35`), `ANDROID_NDK_HOME` (r27c is
known to work) and `JAVA_HOME`; the APK holds arm64-v8a and armeabi-v7a
unless `--abi` says otherwise. For development, run `node scripts/nsh-motion-runtime.mjs run
src/apps/mobile-nsh/App.tsx --target ios` (or `--target android`).

For Android releases, use `pnpm run mobile-nsh:package:android`. The Android
WebView reaches Remote Desktop through the controller's local Link tunnel.
The package script attaches `android/res/xml/openbitfun_loopback.xml` before
NSH signs the APK or App Bundle. It permits HTTP and WebSocket connections
to `127.0.0.1` only. The temporary build directory links to the installed
SDK and is removed after packaging. NSH's development host already allows
loopback. A direct `nsh package` with NSH 0.10.1 skips this step and can
produce `ERR_CLEARTEXT_NOT_PERMITTED` on the first frame.

Standard Cargo builds keep the caller's `CARGO_TARGET_DIR`. With the
`huacnlee/cargo` fork that ignores this variable, the Android package
command also omits it for NSH so both tools find the same native library.

The app icon goes through `actool`, which needs a simulator runtime that
matches the Xcode SDK (`xcodebuild -downloadPlatform iOS`); with an older
runtime only, packaging stops at the asset catalog.

On Android, where an app gets no environment, `adb shell setprop
debug.openbitfun.mesh_disable_p2p 1` turns P2P off (relay only, like
`OPENBITFUN_MESH_DISABLE_P2P=1`) from the next start.

### HarmonyOS

HarmonyOS packaging uses the community
[`nsh-platform-harmonyos`](https://github.com/huacnlee/nsh-platform-harmonyos) module,
pinned in `nsh.json` and `nsh.lock` to the NSH 0.9 update from
[adapter PR #79](https://github.com/huacnlee/nsh-platform-harmonyos/pull/79). Install the Rust target
and DevEco Studio's command-line tools before building:

```sh
rustup target add aarch64-unknown-linux-ohos
export DEVECO_STUDIO_HOME=/Applications/DevEco-Studio.app
export DEVECO_SDK_HOME="$DEVECO_STUDIO_HOME/Contents/sdk"
export JAVA_HOME="$DEVECO_STUDIO_HOME/Contents/jbr/Contents/Home"
export PATH="$DEVECO_STUDIO_HOME/Contents/tools/hvigor/bin:$DEVECO_STUDIO_HOME/Contents/tools/ohpm/bin:$DEVECO_SDK_HOME/default/openharmony/toolchains:$PATH"
pnpm run mobile-nsh:package:harmonyos -- --no-hap
```

The first command writes a DevEco Stage-model project under the selected output
directory. Open that project in DevEco Studio once and configure a debug signing
profile for the bundle id. Then build the signed HAP with:

```sh
pnpm run mobile-nsh:package:harmonyos
```

The default output is `target/mobile-nsh/harmonyos/`; pass `-o <dir>` to keep
generated projects outside the checkout. A connected phone is installed and
launched with the HarmonyOS `hdc` tools after the HAP is signed.

The target is a HarmonyOS phone controller, not a local OpenBitFun runtime. The
same email sign-in, Link controller and OBP device connection flow is used as on
the Android and iOS builds.

Development hosts may point elsewhere with `OPENBITFUN_ACCOUNT_API_URL`,
`OPENBITFUN_DIRECTORY_URL` and `OPENBITFUN_MESH_API_URL` (simulator:
`SIMCTL_CHILD_<name>`); `OPENBITFUN_MESH=off` turns Link off.

## Live check

`native/src/controller.rs` has an ignored test, `live_controller`, that runs
the whole controller against production as the phone does (sign-in with a
scratch mailbox, Link as a controller node, device list, OBP to a scratch
desktop, session list, a message): see its doc comment. Never run it with the
owner's account.

## Remote scenarios and compatibility

- Remote control is what this app is. Blocking prompts (permissions,
  questions) reach it through the device backend's mailbox, as on any client.
- A device on a build without Link is listed with `update_required`; one that
  is offline with `offline`. Nothing falls back to the legacy relay transport.
- The keystore record carries `version` and tolerates unknown fields; an
  unreadable record is kept untouched until the next sign-in replaces it.

## Not done yet

- Real devices: iOS device signing (Keychain path) and Android devices
  (Keystore on hardware, TEE/StrongBox) are not verified here; the emulator
  (API 36) and the iOS 18.3 simulator are.
- Android 8 to 11 keep the private file: reaching the JVM there needs NSH to
  hand native modules its `JavaVM` (it holds one from `JNI_OnLoad`, crate
  private), or a Java-side hook in the APK.
- The plaintext-to-sealed migration is covered by code review only: the debug
  APK is not debuggable, so an older record cannot be planted on the
  emulator.
- `mesh_client.rs` (desktop) and `obp.rs` (here) are two copies of the OBP
  mesh client; moving it into a shared services crate is the follow-up.
