<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Diamonds (High-Value Gems)

<diamonds>
High-signal, non-obvious assets extracted from code, algorithms, architecture, and meta-data.
Every entry meets the diamond bar: grounded path, non-obvious mechanism, high agent impact.

## [ARCH] Architecture Diamonds
- **D-ARCH-01 — Single Registry Drives Three Peer Deny-Sets**
  - **Anchor**: `scripts/core-boundaries/peer-command-policy.mjs`, `src/crates/contracts/product-domains/src/remote_surface/table.rs`
  - **Mechanism**: One Rust registry generates `src/nsh-ui/src/generated/peerSurface.ts`, OBP server `scope.rs`, and CLI `deny.rs`. The boundary checker regex-bans any hand-written `LOCAL_ONLY_COMMANDS` table.
  - **Impact**: Prevents silent controller/peer permission drift across desktop, mobile, browser, and CLI.

- **D-ARCH-02 — Isolated Native Runner Workspace**
  - **Anchor**: `src/apps/desktop-nsh/native/Cargo.toml`, `.github/workflows/ci.yml`
  - **Mechanism**: The native desktop runner lives outside the root Cargo workspace and builds into `target/desktop-nsh-runner`. NSH requires a newer `rustc` and incompatible `unicode-width` versus ratatui.
  - **Impact**: `cargo check --workspace` never compiles the desktop runner; run its manifest check explicitly.

- **D-ARCH-03 — C ABI Boundary Without Cargo Coupling**
  - **Anchor**: `src/apps/desktop-nsh/native/src/runner/backend_library.rs`, `src/apps/desktop/src/backend_protocol/ffi.rs`
  - **Mechanism**: `desktop-nsh` dynamically loads `openbitfun_desktop_lib` via `libloading` and verifies `obf_backend_abi_version() == 1`. `FfiBackend` isolates its own 4-worker Tokio runtime and single-fire callback guards.
  - **Impact**: Keeps UI compilation decoupled from the Rust backend and guarantees crash-safe FFI callback settlement.

- **D-ARCH-04 — Shared In-Flight Event Log Across Desktop & CLI**
  - **Anchor**: `src/crates/assembly/core/src/service/session_projection_store.rs`, `src/apps/cli/src/peer_host/bootstrap.rs`
  - **Mechanism**: Both Desktop and CLI peer hosts append active-turn JSONL records to `<product_home_dir>/runtime-events/` without per-token `fsync`. Logs tolerate torn final lines and drop once `SessionStorageLayout` persists the completed turn.
  - **Impact**: Enables crash recovery and cross-surface observation with zero per-token disk flush stalls.

## [ALGO] Algorithm Diamonds
- **D-ALGO-01 — Collateral-Safe Changed-File Rust Formatter**
  - **Anchor**: `scripts/format-changed-rust.mjs`
  - **Mechanism**: Stable `rustfmt` recursively reformats child modules when given an entry file. This script snapshots and restores untouched `.rs` files immediately after formatting.
  - **Impact**: Running `pnpm run fmt:rs` keeps diffs strictly scoped to edited files.

- **D-ALGO-02 — Transitive Local-Import CI Impact Classifier**
  - **Anchor**: `scripts/ci/classify-build-impact.mjs`
  - **Mechanism**: Traces transitive local JS module imports from packaging entry scripts. Splits `ALL_PACKAGE_INPUTS` from `DESKTOP_PACKAGE_INPUTS` to compute the minimal CI job matrix.
  - **Impact**: Desktop-only script changes skip Linux CLI and relay image builds automatically.

- **D-ALGO-03 — Make-Before-Break Peer Link Upgrades**
  - **Anchor**: `src/crates/adapters/obp/src/client/links.rs`
  - **Mechanism**: `PeerLinks` maintains bounded event rings (`4096` events / `16 MiB`), `4 MiB` credit windows, and make-before-break `LinkInterest::{Index, Full}` upgrades.
  - **Impact**: Keeps fleet views responsive while avoiding dropped events or duplicate peer connections.

- **D-ALGO-04 — Effective-Output Gate for Model Failover**
  - **Anchor**: `third_party/agent-sdk/src/crates/runtime/src/engine/model_round.rs`
  - **Mechanism**: `ModelRoundLifecycle` tracks `observed_effective_output` before permitting `can_switch_model`. `run_round_tools` publishes assistant tool calls prior to side effects and rechecks cancellation.
  - **Impact**: Prevents mid-stream model splicing and unrecorded tool execution on cancel.

## [CODE] Code & Systems Diamonds
- **D-CODE-01 — Boxed Future Dispatch Against Stack Overflow**
  - **Anchor**: `scripts/generate-desktop-native-dispatch.mjs`, `src/apps/desktop/src/backend_protocol/dispatch_generated.rs`
  - **Mechanism**: Emits one boxed future per backend command instead of one giant async `match` state machine. Preserves legacy `camelCase` wire naming with opt-in `snake_case`.
  - **Impact**: Eliminates stack-frame blowups when dispatching hundreds of backend commands.

- **D-CODE-02 — Streaming CI Stack-Overflow Diagnostic Wrapper**
  - **Anchor**: `scripts/ci/rust-stack-diagnostics.mjs`
  - **Mechanism**: Streams `cargo test` output without full in-memory buffering, detects stack-overflow signatures, and reruns with platform loader env and process-tree cleanup (`taskkill /T /F` on Windows).
  - **Impact**: Diagnoses CI stack overflows reliably across Linux, macOS, and Windows without OOM.

- **D-CODE-03 — Dual-Key Browser E2E Over Gateway**
  - **Anchor**: `src/crates/adapters/obp/src/server/e2e.rs`
  - **Mechanism**: `obp-e2e-v1` derives separate c2s/s2c AES-256-GCM keys via ephemeral X25519 + HKDF-SHA256 bound to client/server proofs, with 64-bit BE counter nonces.
  - **Impact**: Protects browser remote-control sessions against gateway inspection and replay.

- **D-CODE-04 — Asymmetric Vendor Asset Mirroring**
  - **Anchor**: `scripts/sync-nsh-vendor-assets.mjs`
  - **Mechanism**: Compiles PDF/figure renderers once with license banners. Desktop mirrors compact artwork only (loading JS/CSS on demand); mobile copies full real files because `nsh` resolves symlinks before checking.
  - **Impact**: Cuts desktop installer bloat while keeping mobile bundles self-contained.

## [META] Meta-Data & Process Diamonds
- **D-META-01 — pnpm `postinstall` & Excalidraw Cache Pin**
  - **Anchor**: `pnpm-workspace.yaml`
  - **Mechanism**: Sets `optimisticRepeatInstall: false` so `pnpm install` always reruns `postinstall` for NSH CLI and vendor sync. Excludes `@excalidraw/excalidraw@0.18.1` from `sideEffectsCache` to prevent duplicate appended locale exports in pnpm 12.26.0.
  - **Impact**: Prevents subtle stale-CLI installs and broken Excalidraw builds.

- **D-META-02 — Zero-Growth CLI Boundary Ratchet**
  - **Anchor**: `scripts/core-boundaries/tui-boundary-ratchet.mjs`
  - **Mechanism**: Counts literal occurrences of legacy direct backend markers in `src/apps/cli/src/ui` and `modes/chat` against per-file budgets. Counts may only decrease.
  - **Impact**: Stops architectural regressions while allowing incremental migration.

- **D-META-03 — History-Wide 5 MiB Blob Gate**
  - **Anchor**: `.github/workflows/repository-size.yml`, `scripts/git-object-size-policy.json`
  - **Mechanism**: Scans every Git blob introduced across PR commits, rejecting blobs > 5 MiB even if deleted in a later commit. Only exact-OID font exceptions pass.
  - **Impact**: Prevents permanent repository bloat from accidental temporary binary commits.

- **D-META-04 — Self-Testing Boundary Checker**
  - **Anchor**: `scripts/check-core-boundaries.mjs`, `scripts/core-boundaries/checker.mjs`
  - **Mechanism**: Runs `self-test.mjs` on its own parser rules during every invocation before validating layer, feature, and test-topology invariants.
  - **Impact**: Prevents silent false-negatives when evolving repository governance rules.
</diamonds>
