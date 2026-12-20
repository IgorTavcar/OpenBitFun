<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Workflows, Meta-Data & Heuristics

<workflow>
## Verified Command Matrix
| Scope | Command | Purpose |
|---|---|---|
| Preflight | `pnpm run check:build-prereqs` | Verify `node_modules`, extension-host dist, pinned NSH CLI (`-- --fix`) |
| Primary dev | `pnpm run desktop:dev` | Build and run native NSH desktop app |
| Format Rust | `pnpm run fmt:rs` | Format changed/staged `.rs` files only; restore collateral `rustfmt` edits |
| Lint Rust | `pnpm run lint:rs` | `cargo clippy --workspace --exclude openbitfun-desktop --all-targets` |
| Lint Desktop | `pnpm run lint:rs:desktop` | `cargo clippy -p openbitfun-desktop --all-targets` |
| Boundaries | `pnpm run check:core-boundaries` | Layer, feature, peer deny-table, test topology, and CLI ratchet checks |
| Repo hygiene | `pnpm run check:repo-hygiene` | Secrets, lockfiles, identity, version sync, models snapshot checks |
| GitHub config | `pnpm run check:github-config` | Enforce Node 24-compatible GitHub Action majors |
| Dispatch check | `pnpm run desktop-nsh:check-dispatch` | Verify `dispatch_generated.rs` and fleet routing signatures |
| Capabilities | `pnpm run capabilities:check` | Verify Product Operation Registry and generated outputs |
| i18n audit | `pnpm run i18n:audit` | Key/placeholder parity and zero-growth string baselines |
| Theme audit | `pnpm run theme:color-audit:all` | Token baselines, unresolved CSS vars, and near-pair checks |
| NSH UI tests | `pnpm run e2e:ui` | Run `nsh test .` inside `src/nsh-ui` |
| Runner check | `cargo check --locked --manifest-path src/apps/desktop-nsh/native/Cargo.toml --features runner --target-dir target/desktop-nsh-runner` | Check separate native desktop runner workspace |

## Change-Type Proof Boundaries
Verify at the owner package. Avoid `product-full`, `all-features`, or workspace-wide suites locally.

| Changed Surface | Minimum Credible Proof | Anchor |
|---|---|---|
| Desktop backend command | `pnpm run desktop-nsh:generate-dispatch` + `pnpm run capabilities:generate` + `desktop-nsh:check-dispatch` | `src/apps/desktop/src/lib.rs` |
| Cargo.toml / layer deps | `pnpm run check:core-boundaries` | `scripts/check-core-boundaries.mjs` |
| Remote / peer / fleet route | `cargo test -p openbitfun-product-domains remote_surface` + `desktop-nsh:check-dispatch` | `src/crates/contracts/product-domains/src/remote_surface/` |
| Locale JSON / UI copy | `pnpm run i18n:generate` (if contract edited) + `pnpm run i18n:audit` | `src/shared/i18n/contract/locales.json` |
| Theme / color tokens | `pnpm run theme:color-audit:all` | `scripts/audit-frontend-colors.mjs` |
| `src/nsh-ui` | `pnpm run e2e:ui` | `src/nsh-ui/` |
| Build/packaging scripts | Check `.github/workflows/ci.yml` impact classifier inputs | `scripts/ci/classify-build-impact.mjs` |

## Contribution & Release Rules
- Target PRs to `main` (`CONTRIBUTING.md`). Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`).
- Keep `AGENTS.md` and `AGENTS-CN.md` synchronized in the same change.
- Never add files under `docs/superpowers/**` (`check:repo-hygiene` rejects them).
- Never commit Git blobs over 5 MiB even temporarily (`.github/workflows/repository-size.yml`).
- Keep changes narrow. Leave full platform matrices and packaging to CI.
</workflow>

<meta-data>
## Architecture Decisions & Foundations
| ID / Doc | Rule / Decision | Enforcement / Impact | Anchor |
|---|---|---|---|
| 6-layer DAG | Dependencies point strictly downward | Checked by `check:core-boundaries` | `docs/architecture/product-architecture.md` |
| Dep boundaries | Disable unused defaults; forbid `tokio/full` | Checked by `cargo-dependency-boundaries.mjs` | `docs/architecture/rust-build-dependency-boundaries.md` |
| Unified client | Display-only NSH UI; backend owns state/rules | `bridge.ts` is the sole backend boundary | `docs/architecture/unified-client-architecture.md` |
| Remote surface | Every command has one registry row; no new `Unaudited` | Removed commands keep `retired(...)` | `docs/architecture/remote-surface-contract.md` |
| Peer mode | Derive deny sets from `ControllerLocal`; no hand tables | `peer-command-policy.mjs` regex-bans tables | `docs/architecture/peer-device-mode.md` |
| Detached dispatch | Headless durable jobs with capability negotiation | Survives submitter disconnect | `docs/architecture/detached-task-dispatch.md` |
| Theme ratchet | Baselines only decrease; never raise to pass CI | `scripts/theme-color-governance-baseline.*.json` | `docs/architecture/theme-token-optimization.md` |
| i18n formatting | Use shared i18n helpers, not direct `Intl.*` | Enforced by `i18n:audit` baselines | `docs/architecture/i18n.md` |
| Process spawn | Use `process_manager::create_*command` | Prevents Windows console flashes | `src/crates/services/services-core/src/process_manager.rs` |
| Runtime topology | Do not key runtimes/plugin hosts per session or client | Size by ownership and security boundary | `docs/architecture/agent-runtime-deployment-design.md` |

## Generated Pipelines & Drift Gates
| Canonical Source | Generator | Output | Drift Check |
|---|---|---|---|
| `src/apps/desktop/src/lib.rs` (`backend_commands!`) | `scripts/generate-desktop-native-dispatch.mjs` | `src/apps/desktop/src/backend_protocol/dispatch_generated.rs` | `pnpm run desktop-nsh:check-dispatch` |
| `src/shared/interactive-capabilities/catalog.json` | `scripts/generate-interactive-capabilities.mjs` | `src/nsh-ui/src/generated/peerSurface.ts`, `interactiveCapabilities.json` | `pnpm run capabilities:check` |
| `src/shared/agent-harness/contract.json` | `scripts/generate-agent-harness.mjs` | `src/shared/agent-harness/contract.generated.ts`, `third_party/agent-sdk/src/crates/core/src/types/agent_identity.rs` | `pnpm run agent-harness:check` |
| `src/shared/i18n/contract/locales.json` | `scripts/generate-i18n-contract.mjs` | `src/crates/assembly/core/src/service/i18n/generated_locale_contract.rs` | `pnpm run i18n:contract:test` |
| `src/shared/miniapp-appearance/contract.json` | `scripts/generate-miniapp-appearance-contract.mjs` | `src/crates/contracts/product-domains/src/miniapp/generated/default_appearance_style.html` | `pnpm run miniapp:appearance:check` |
| `design-system/packages/` tokens | `scripts/generate-nsh-design-tokens.mjs` | `src/nsh-ui/src/generated/designTokens.ts` | `pnpm run theme:color-audit:all` |
| `src/shared/generative-ui/library.json` | `scripts/generate-genui-contract.mjs` | `src/shared/generative-ui/catalog.json`, `src/nsh-ui/src/genui/genuiSignatures.ts` | `node scripts/generate-genui-contract.mjs --check` |
| `src/nsh-ui/genui-kit/kit.tsx` | `scripts/generate-genui-kit.mjs` | `src/apps/desktop-nsh/native/src/genui_kit.generated.js` | `node scripts/generate-genui-kit.mjs --check` |
| `src/nsh-ui/assets/vendor` + `pdfjs-dist` | `scripts/sync-nsh-vendor-assets.mjs` | `src/apps/desktop-nsh/assets/vendor` (generated), `src/apps/mobile-nsh/assets/vendor` | `node scripts/sync-nsh-vendor-assets.mjs --check` |

## Agent Heuristics & Coupling Traps
- **H-01**: Never use `cargo fmt` for targeted edits; use `pnpm run fmt:rs` so collateral modules revert cleanly (`scripts/format-changed-rust.mjs`).
- **H-02**: `cargo check --workspace` skips `src/apps/desktop-nsh/native` and `src/apps/mobile-nsh/native`; check them separately (`Cargo.toml`).
- **H-03**: Do not cache `optimisticRepeatInstall: true` in `pnpm-workspace.yaml`; `postinstall` must rerun to sync pinned NSH CLI and vendor assets.
- **H-04**: Do not add direct backend markers in `src/apps/cli/src/ui` or `modes/chat`; `tui-boundary-ratchet.mjs` rejects debt growth.
- **H-05**: Desktop NSH loads vendor JS/CSS on demand from bundle resources; mobile requires full copied vendor trees (no symlinks).
- **H-06**: Always verify CLI peer commands have both a handler and `cli_peer: HANDLED` (`src/apps/cli/src/peer_host/commands/mod.rs`).

## Known Code-vs-Doc Drift
- **Legacy Tauri naming persists** despite removal of the Tauri desktop runtime:
  - `src/apps/desktop/.tauri/openbitfun-updater.key.pub` still exists on disk.
  - Updater scripts keep Tauri names: `scripts/collect-tauri-updater-assets.mjs`, `scripts/generate-tauri-latest-json.mjs`, `scripts/verify-tauri-latest-json.mjs`.
  - `scripts/core-boundaries/peer-command-policy.mjs` checks `operation.surface === 'tauri_command'`.
  - `docs/architecture/platform-portability-design.md` still links to Tauri v2 docs.
- **Direct `tokio::process::Command` in hook engine**: `third_party/agent-sdk/src/crates/runtime/src/engine/native_hooks/engine.rs` imports `tokio::process::Command` for default local hook spawning instead of `services-core::process_manager`.
</meta-data>
