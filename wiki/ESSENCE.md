<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Essence

<essence>
## Core Thesis
OpenBitFun 2.0 is one Rust Agent runtime paired with one shared NSH display-and-control UI.
Every surface—local desktop, CLI/TUI, phone, browser, and IM bot—speaks one OBP contract.
Core logic stays platform-agnostic in Rust; hosts attach thin OS and transport adapters.

## Why This Repo Matters (Superpowers)
- **Single UI across four client classes**: `src/nsh-ui` drives native desktop, mobile, and browser bundles over `src/nsh-ui/src/bridge.ts`.
- **Contract-only native desktop boundary**: `src/apps/desktop-nsh` loads `openbitfun_desktop_lib` via C ABI (`src/apps/desktop/src/backend_protocol/ffi.rs`) without Cargo coupling.
- **Registry-enforced multi-device parity**: `src/crates/contracts/product-domains/src/remote_surface/table.rs` generates deny sets for UI, OBP, and CLI peers.
- **Direct peer mesh with browser E2E**: `src/crates/services/link` embeds EasyTier for virtual TCP; `src/crates/adapters/obp/src/server/e2e.rs` adds X25519 + AES-256-GCM.
- **Disconnect-safe headless dispatch**: `src/apps/cli/src/dispatch/` persists jobs, worktrees, event logs, and permission/question mailboxes on disk.
- **Self-enforcing boundary governance**: `scripts/check-core-boundaries.mjs` blocks layer leaks, hand-written deny tables, and CLI debt growth.

## Non-Negotiable Trade-Offs & Anti-Goals
| Decision | Chosen Path | Rejected Alternative | Reason |
|---|---|---|---|
| Desktop runtime | Native NSH runner + C ABI cdylib | Tauri / WebView host | Lower CPU, GPU, and memory usage; one shared UI |
| UI ownership | Display-only TSX + fine-grained signals | Client-side domain rules | Prevent drift across desktop, mobile, browser, CLI, and bots |
| Core computation | Rust backend crates (`src/crates/*`) | Heavy TypeScript logic | Protect single-threaded NSH JS runtime |
| Remote workspace paths | POSIX path helpers (`tool-contracts`) | Host `std::path` join/split | Prevent Windows/POSIX mismatch across SSH/Docker targets |
| Cross-version compat | Tolerant deserialization + capability flags | Breaking resets or version-equality checks | Keep 2.0 peers and 1.x persisted records working |
| Relay transport | Account directory + Link mesh | Legacy 1.x relay transport | Direct E2E peer connectivity without central payload storage |
| Agent loop recovery | Root-cause tool/context/prompt fixes | Hard-coded repeat-call blocks | Avoid turning the agent loop into a brittle workflow |

## 30-Second Mental Model
```text
Surfaces:  desktop-nsh (C ABI) | mobile-nsh (Link) | browser (obp-e2e-v1) | CLI/TUI | IM bots
                                        |
Contract:            src/nsh-ui/src/bridge.ts  +  OBP JSON-RPC / EventHub
                                        |
Layers:    [1] interfaces / apps -> [2] assembly -> [3] adapters / [4] services -> [5] execution -> [6] contracts
                                        |
Storage:   <product_home_dir>/runtime-events/*.jsonl (in-flight) + SessionStorageLayout (durable) + dispatch store
```

## Canonical Boundaries
- **In scope**: Portable Agent runtime, native desktop/mobile/CLI/server hosts, OBP/Link/fleet mesh, remote workspaces, Detached Dispatch, MiniApp/extension hosts.
- **Out of scope**: Tauri desktop runtime, WebView-hosted desktop UI, 1.x relay interoperability (`remote.openbitfun.com/relay`), legacy Kotlin/HarmonyOS mobile apps.
- **Compatibility floor**: 1.x compatibility covers persisted session records, transcripts, workspaces, connection profiles, and settings only.
</essence>
