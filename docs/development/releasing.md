# Release Channels

OpenBitFun packages use an immutable build-time release channel. End users do not
switch channels at runtime.

## Stable

Stable releases are triggered explicitly rather than automatically on `push` to
`main`. Merging a version bump or a feature branch into `main` never creates a
tag or publishes a release on its own.

To cut a release, dispatch the `Trigger Release` workflow
(`.github/workflows/release-please.yml`) manually with:

- `version`: exact bare version without a leading `v` (for example `2.0.1` for
  `stable`, or `2.0.1-beta.1` for `beta`);
- `release_channel`: `beta` (default) or `stable`;
- `checkout_ref`: optional commit SHA, branch, or tag on protected `main`
  history (defaults to the dispatched commit `HEAD`);
- `publish`: `false` (default) runs preflight checks and dispatches
  `Desktop Package` with `upload_to_release=false` for an artifact-only dry run
  without creating any tag; set `publish=true` only when ready to push the
  immutable tag `v<version>` and publish the GitHub Release.

Before creating a tag or dispatching `Desktop Package`, `Trigger Release`
enforces channel/version matching (`scripts/release-channel.mjs`), protected
`main` ancestry on the canonical repository, absence of an existing `v<version>`
tag, and—for `stable`—full version synchronization
(`scripts/verify-release-version-sync.mjs`) plus non-empty release notes at
`scripts/release-notes/<version>.md`. `Desktop Package` also re-checks non-empty
stable release notes in its `prepare` job so direct manual stable dispatches
fail fast before compiling.

The first final 1.x release is **`1.0.0`**, tag **`v1.0.0`**. It uses
`release_channel=stable`, `upload_to_release=true`,
`prerelease=false`, and explicit `make_latest=true`. The version spelling and
GitHub release status are separate contracts.

Before a direct manual `Desktop Package` publishing run, push the immutable
version tag to the repository being built. Artifact-only builds may omit it.
`Desktop Package` rejects missing or mismatched publishing tags before
compiling. `Trigger Release` creates the tag automatically only when explicitly
dispatched with `publish=true`. Release creation and editing use GitHub CLI
without `--target`: sending `target_commitish` for workflow-changing commits can
require `workflows:write`, even for an existing tag. Asset upload precedes
publication.

## GitHub downloads

Local packaging and stable, beta and nightly releases use
`OpenBitFun-<Desktop|CLI>-<version>-<os>-<arch>` with the extensions below.
The release version omits the leading `v` and any build metadata.
`scripts/release-assets.mjs` maps the build target to a filename before
packaging. Signing, notarization, upload and download links keep that name.
Recovery also accepts artifacts produced under the older names.

| Platform | Desktop app | CLI | Desktop update |
|---|---|---|---|
| `macos-arm64` (Apple silicon), `macos-x64` (Intel) | `.dmg` | `.tar.gz` | `.app.tar.gz` |
| `windows-x64` | `.exe` | `.zip` | Same installer |
| `linux-x64`, `linux-arm64` | `.tar.gz` | `.tar.gz` | Manual download |

`Desktop Package` calls both `linux-binaries.yml` and `cli-package.yml` for the
same commit and version. Publication waits for all five desktop and five CLI
packages. Linux CLI updaters read `linux-binaries-v1.json`. macOS and Windows
read `cli-binaries-v1.json`. Each CLI archive has a signed `.sha256` file and
its own signature. `SHA256SUMS` covers all five CLI archives. A manual
`CLI Package` upload replaces all five CLI packages on an existing release
and refreshes its table without changing the release channel.

`scripts/generate-release-downloads.mjs` puts a table above the changelog.
It checks the uploaded filenames before publishing a draft. A retry replaces
the section between `openbitfun-downloads:start` and `openbitfun-downloads:end`.
Keep hand-written notes outside those markers. Partial publication shows only
available files. Nightly checks the staged downloads before replacing the
previous nightly release.

## Native desktop packages and the upgrade from Tauri

The desktop ships only as the native NSH app (`src/apps/desktop-nsh`, backend
library `libopenbitfun_desktop_lib`). `Desktop Package` builds each platform with
`pnpm run desktop:package:{mac,windows,linux}` (the `desktop-nsh:package:*`
scripts) after installing the pinned NSH CLI (`scripts/ci/install-nsh.mjs`). The
release channel endpoints and the minisign release key are compiled into the
backend (`scripts/ci/desktop-release-env.mjs`).

`scripts/ci/package-native-macos-release.sh` signs the app with Developer ID
(hardened runtime, timestamp), notarizes and staples it, builds the DMG and the
updater archive, and signs the archive with the release key; Apple verification
then notarizes and staples the DMG. Windows signs `openbitfun-desktop.exe` (the
NSH runner, named like the Tauri executable it replaces), the backend DLL and
the MiniApp shell with Authenticode before building the Inno Setup Installer.
The release job adds the detached Minisign signature to the Installer. Users of
an existing Windows ZIP build must install the Installer once to receive
subsequent updates in the app.

The macOS DMG builds its Retina background with Swift and writes the Finder
layout using pinned Python tooling, without opening Finder on the runner.
Local packaging requires Python 3.11 or newer with pip. The packager searches
`python3`, versioned interpreters such as `python3.12`, Homebrew, python.org,
pyenv, and uv, so an older `python3` on PATH does not block a compatible
install. Set `OPENBITFUN_DMG_PYTHON` to force a specific executable.

Every package carries what the backend resolves next to its executable
(`Contents/Resources` on macOS). The package includes the DeepSeek Harness
profile (`resources/dsh-profile`), the extension Host, the worker host, and the
web/mobile UI bundles. Set `OPENBITFUN_SKIP_DSH_PROFILE=1` to skip compiling the
profile with `scripts/prepare-dsh-profile.mjs`.
The backend links the Flashgrep crate for workspace search. When Desktop opens
a workspace with accelerated search enabled, it rebuilds any older index
format in the background.
`--product-config <product.jsonc>` packages a branded product definition: name,
bundle identifier / NSH app id (`nsh/app.json`), legacy executable name, icons and
the backend's compile-time data namespace come from the definition
(`docs/architecture/product-customization-blueprint.md`). Release CI packages the
default product only.

`latest-v1.json` keys:

- `platforms["darwin-<arch>-nsh"]`: the native archive and signature, read by the
  native app's updater.
- `platforms["darwin-<arch>"]`: the same archive and signature. Installed Tauri
  builds read this key; their macOS installer accepts a gzip tar with one `.app`
  holding `Contents/MacOS/openbitfun-desktop` and `Contents/Info.plist`. The
  native bundle carries `openbitfun-desktop` as a link to its runner, so the old
  installer replaces the Tauri app with the native app and restarts into it (an
  old launch-at-login entry also starts it). Same bundle identifier
  (`com.openbitfun.desktop`), same data directories, same minisign key. Release
  collection rejects an archive without that link or the native UI bundle.
- `platforms["windows-x86_64-nsh"]`: the signed Windows Installer. Its nested
  `setup` field carries the same URL and signature for installed NSH clients.
  The older Windows Tauri key is omitted from this feed.
- Linux tarballs on this feed are available through the manual download.
- `manual_installers` lists the DMGs, the Windows Installer and both Linux tarballs;
  the mirror and the website `downloads.json` offer them. Each `downloads.json`
  entry also carries `fileName`, `format` (`dmg`, `zip`, `tar.gz`, ...) and `kind`:
  `installer`, or `archive` for the Linux tarballs, which are extracted and
  started in place from `entry` (`OpenBitFun/openbitfun-nsh`).
- Release notes come from `scripts/release-notes/<version>.md`; upgrade notes
  (behavior changes users must act on) go first.

`verify-tauri-latest-json.mjs --bridge-platforms ... --forbidden-platform-prefixes
linux-` enforces this layout before and after publication.

## Release infrastructure after the repository transfer

The official repository is `openBitFun/OpenBitFun` (GitHub repository ID
`1147866277`). Official Actions use the repository ID for release-only settings
such as the protected `main` history check and download mirror webhook.
Use the mirror script from this checkout so it recognizes the Linux archive
entry point under the current and historical filenames.

Relay remains a separate service in `src/apps/relay-server`. Product releases
no longer distribute Relay binaries, push container images or publish an
image descriptor. CI can still validate the runtime image without pushing it.
Existing images and release assets remain available to older installations.

For the optional Homebrew notification after stable publication, set
`HOMEBREW_TAP_REPOSITORY` to the tap's `owner/repository` and configure
`HOMEBREW_TAP_DISPATCH_TOKEN`. Existing token-only configurations still target
`GCWing/homebrew-tap`.

## Recovering one Desktop package

For an existing immutable tag, dispatch `Desktop Package` from the current
`main` workflow with `target_platform=macos-arm64`, `macos-x64`, or `windows-x64`. Keep
`release_channel` equal to the original build and enable `upload_to_release`
to require release signing and produce updater signatures. This target option
uploads Actions artifacts for the selected platform; it never publishes a
GitHub Release, rebuilds standalone CLI binaries, or changes an
update feed. `all`, the default, retains the complete release gate.

Recovery runs have a separate concurrency group per target, so they can
finish alongside an existing full matrix without cancelling it. Build source
still resolves to the original tag SHA. macOS signature verification uses the
pinned workflow revision, allowing verification fixes to apply without moving
that tag.

To add a Windows installer to an already public release, use `target_platform=windows-x64`
with `upload_to_release=true`. After the installer passes Authenticode verification
and the install-and-launch test, download the `openbitfun-<tag>-windows-x64-installer`
artifact and attach its `.exe` and `.sig` to that release. The installer recovery
artifact contains only those two files.

To finalize a complete release after recovery, dispatch the same workflow with `target_platform=all`, the
original tag/channel, `upload_to_release=true`, and `artifact_run_ids` containing
the original and recovery run IDs separated by commas. This skips all builders
and runs the normal full release publisher. It requires exactly one artifact
for each of the five Desktop and five CLI targets. Every source must be a
protected-main Desktop Package run with a successful Prepare job and successful
artifact producer. Missing, duplicate, expired, or unverified producers stop
finalization before publication. Use `artifact_run_ids` with `target_platform=all`.

macOS verification uploads a DMG once, records its submission ID and SHA256 in
`<dmg>.notary-submission.json`, then waits for that submission. A transient
`NSURLErrorDomain` connection loss (`-1005`) or offline response (`-1009`)
retries the wait, without uploading the DMG again. Apple must explicitly return
`Accepted`; invalid results, other errors, and changed DMG bytes remain failures.
Stapling updates the receipt's hash to the exact stapled DMG bytes.

If Apple verification fails, the workflow retains a seven-day
`*-verification-recovery` artifact containing a tar archive of the bundles and
receipt. The archive preserves executable modes and symlinks for re-verification.
It is unverified recovery input, never a release installer: it does not match
the normal `*-bundle` publication pattern or satisfy the complete producer gate.

To resume that checkpoint without compiling again, dispatch `Desktop Package`
with `verification_recovery_run_id`, the original tag/channel, one Mac
`target_platform`, and `upload_to_release=true`. Do not combine it with
`artifact_run_ids`. Recovery accepts only a trusted tag
producer with successful build, failed Apple verification, and a successfully
retained, unexpired recovery archive. A recovery that fails Apple verification
again can be resumed from its own checkpoint, retaining a matching DMG receipt.

When notarization reports Accepted but leaves the application without a stapled
ticket, recovery explicitly staples and validates it, then rebuilds both the
DMG and updater around that app. It verifies the original updater signature and
Developer ID before repair, signs the replacement DMG and updater, and runs the
unchanged complete Apple verification. Other ticket failures are not repaired;
an existing DMG submission is never silently invalidated by repackaging.
Recovery and normal verification share the same bounded CloudKit connection-loss
retry, including validation of the app copied into the mounted installer.
Only a successful verification produces the normal `*-bundle` artifact accepted
by full release finalization. No Rust or frontend compilation runs in recovery.

To add a verified Mac package to an already public partial stable release,
dispatch `Publish Ready Desktop Assets` with `tag_name`, `macos_run_id`, and
`macos_platform`; leave `source_run_id` empty. The selected producer must have
successful Prepare and Package jobs on protected-main history, plus an unexpired
normal bundle artifact. The publisher verifies the existing release public key,
signs the DMG, verifies both installer and updater signatures, and reads uploaded
files back. This path adds the four Mac assets and refreshes the download
table. It leaves GitHub Latest and update pointers unchanged. Use the full
finalization above once every platform is ready.

## Mobile releases

The GitHub download table links to
[OpenBitFun-Mobile releases](https://github.com/openBitFun/OpenBitFun-Mobile/releases).
Desktop releases carry the desktop and CLI packages listed above.

## Legacy update isolation

Desktop 1.x reads `latest-v1.json`; CLI 1.x reads `linux-binaries-v1.json`,
from GitHub Latest or `/release/` on the mirror. Every stable release also carries
the pinned legacy feeds `latest.json` and `linux-binaries.json` from
`scripts/fixtures/legacy-update-feeds/`. The desktop feed carries version 0.2.20
with a release note that points 0.2.x users to the manual 1.x download and the
Data Migrator; its `platforms` block still resolves to the final 0.2.19
artifacts, so the notice never installs 1.x into a 0.2.x client. The CLI feed
stays byte-for-byte on 0.2.19 because the legacy CLI manifest has no note field.
Preservation validates the copied manifests with an inline Node check (the
desktop feed must be version 0.2.20 with non-empty notes; the CLI feed must be
0.2.19) and the publication step byte-compares the uploaded feeds against the
pinned fixtures, so a drifting fixture or a stale upload fails the run. Do not
rename the 1.x manifests back to the legacy
filenames, and keep the pinned fixtures' `platforms` signatures unchanged.

The mirror writes only the versioned 1.x feeds and keeps the two newest
version directories. It does not retain 0.2.x artifact trees; 0.2.x clients
keep reading the unchanged `latest.json` / `linux-binaries.json` assets on
GitHub Latest. Deploy the updated mirror script before the release and verify
the new feed versions afterwards.
The old `channel-beta/latest.json` pointer is not modified; new prerelease builds
use `channel-v1-beta/latest-v1.json`. The final `1.0.0` version sorts above
both `1.0.0-beta` and numbered `1.0.0-beta.N` versions. Stable publication
promotes the beta pointer only if it would not downgrade a newer beta; verify
that pointer after publication. The historical `1.0.0-beta` launch sorted below
numbered betas and required manual installation for those users.

This isolation controls in-app update checks, not GitHub's own notifications
for users who subscribe to repository releases.

## Beta

Run `Desktop Package` manually with:

- `tag_name`: the immutable release tag, for example `v1.0.1-beta.1`;
- `checkout_ref`: the commit or branch to build; publication requires the tag
  to exist and resolve to this exact commit;
- `release_channel`: `beta`;
- `upload_to_release`: disabled for internal Actions artifacts, enabled for a
  public GitHub pre-release.

Beta versions target the next stable version. If stable is `1.0.0`, the first
candidate is `1.0.1-beta.1`, not `1.0.0-beta.1`. Do not use SemVer build
metadata in a published package version; the release already records the Git
commit separately.

Public beta assets are stored on the immutable version tag. After every asset
and signature is verified, the workflow updates only the `latest-v1.json` asset on
the `channel-v1-beta` pre-release. Beta Desktop builds read that pointer and fall
back to `https://openbitfun.com/release/beta/latest-v1.json`.

Beta CLI archives for Linux, macOS and Windows are available from the
versioned release. Install them manually. Prerelease CLI builds skip stable
automatic updates, and the beta channel pointer remains desktop-only.
With `upload_to_release` disabled, the workflow keeps all desktop and CLI
packages in Actions artifacts.

The selected ref must resolve to a commit in the protected `main` history. The
workflow pins that SHA before dispatching platform jobs and rejects an existing
release tag if it points somewhere else. Configure the signing secrets and the
public beta approval policy so untrusted pull-request code cannot access them.
This protected-history requirement applies to the canonical `openBitFun/OpenBitFun`
repository; forks may run packaging from their own test branches. A fork beta
uses that fork's `channel-v1-beta` release as both updater origins, so it cannot
silently consume or mutate the canonical beta channel.

A stable release promotes the beta pointer only when its version is not older
than the current beta. This lets beta users move from `1.0.1-beta.N` to
`1.0.1` without allowing a late workflow to roll the channel backward.

Beta and stable currently share the same bundle identity and data directories.
Installing beta replaces stable; side-by-side installation is not supported.

## Mirror

The mirror script defaults to stable. Run a separate beta sync with:

```bash
OPENBITFUN_RELEASE_CHANNEL=beta scripts/openbitfun-release-sync.sh
```

The beta invocation writes below `/release/beta` and intentionally skips the
stable-only CLI manifests.

Production cron must run this in-repo script from the OpenBitFun checkout. Do not
create a detached copy. Host-specific Nginx and restore paths belong to your own
deployment and are not published here.
The sync resolves the exact release directory from the updater manifest once;
Linux metadata uses that same directory to avoid mixed-version reads when
GitHub's latest-release pointer changes. The publisher checks both CLI
manifests and their referenced downloads before updating the beta pointer.

## Focused packaging checks

Before merging the version bump to `main`:

- Run `pnpm run release:version:check`, `pnpm run test:release-packaging`,
  `pnpm run check:github-config`, and the focused packaging checks below.
- Review the release commit, `scripts/release-notes/<version>.md`, and CI
  results; confirm the target tag is not already assigned to another commit.
  Merging the bump does not start publication automatically—dispatch
  `Trigger Release` with `publish=false` for a dry run first, then with
  `publish=true` to tag and publish.
- Verify the publishing repository has the updater signing key, Windows
  Authenticode credentials and Apple signing/notarization credentials.
- Run the native smoke test (`pnpm run e2e:smoke:packaged` after
  `pnpm run desktop:package:mac`) and the headless UI suite (`pnpm run e2e:ui`).
- Exercise an upgrade from `1.0.0-beta` with existing settings and sessions,
  and from a numbered beta through the beta feed. Exercise remote workspace,
  remote control, Peer Device Mode, and Detached Dispatch with supported older
  peers. Record actual results separately; packaging fixtures do not establish
  runtime compatibility.

Delivery is complete only after the workflow and published assets are verified:

- Stable releases become GitHub Latest. Beta releases stay prereleases.
- Native desktop packages exist for Windows x64, macOS arm64/x64, and Linux
  arm64/x64; the DMGs, the macOS updater archives, and every signature are present.
- The download table has ten working links. Both CLI manifests, checksums
  and signatures are downloadable from the same release.
- `latest-v1.json` reports the version, carries identical `darwin-<arch>` and
  `darwin-<arch>-nsh` entries and a `windows-x86_64-nsh` Installer entry, and references
  downloadable signed artifacts.
  Stable releases keep the pinned `latest.json` and `linux-binaries.json` feeds.
- Verify the mirror and eligible beta pointer after synchronization, then
  smoke-test installation and update using the published downloads.

For release workflow and channel-isolation changes, run
`pnpm run check:github-config` and
`node --test scripts/cli/package-contract.test.mjs scripts/relay/package-contract.test.mjs scripts/tauri-release-manifest.test.mjs scripts/ci/native-release-tooling.test.mjs`.
These checks exercise release conditions, filename mapping, manifest generation
and download links with local fixtures.

The inaugural public `1.0.0-beta` release supports marketplace packages declaring
minimum OpenBitFun `1.0.0`. This is an explicit product compatibility exception;
numbered beta and RC builds retain their normal SemVer ordering, and updater
version comparisons are unchanged. Requirements above `1.0.0` still reject this
release. The shared policy lives in `product-domains::product_release`.
