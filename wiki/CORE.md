<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Core Algorithms & Mechanics

<core>
## Command Dispatch (C ABI & Boxed Futures)
- **Anchor**: `src/apps/desktop/src/lib.rs` (`backend_commands!`), `src/apps/desktop/src/backend_protocol/ffi.rs`
- **Inputs / Outputs**: `{ command, request }` -> `Result<Value, String>` (JSON-RPC via `obf_backend_invoke_rpc`).
- **Mechanics**:
  1. `BackendLibrary::load()` loads `openbitfun_desktop_lib` via `libloading` and checks `obf_backend_abi_version() == 1`.
  2. `scripts/generate-desktop-native-dispatch.mjs` scans `backend_commands!` and `// @backend-command` handlers.
  3. Generator emits one boxed future per command into `src/apps/desktop/src/backend_protocol/dispatch_generated.rs`.
  4. `obf_backend_invoke_rpc` routes `fleet_call` through `openbitfun_obp::server::dispatch_rpc`; other commands use `service.dispatch_owned`.
- **Invariants**:
  - **INV-01**: Boxed futures prevent giant async state-machine stack frames across hundreds of commands.
  - **INV-02**: `ResultCallbackGuard` and `EventsCallbackGuard` guarantee FFI callbacks fire exactly once on drop or panic.

## Agent Turn Loop & Stream Processing
Deep dive: [subsystems/agent-runtime.md](./subsystems/agent-runtime.md).
- **Anchor**: `third_party/agent-sdk/src/crates/runtime/src/engine/turn_execution.rs` (`drive_turn_rounds!`), `src/crates/assembly/core/src/agentic/execution/execution_engine.rs`
- **Mechanics**:
  1. `TurnExecution` drives rounds with `DEFAULT_FAILURE_THRESHOLD = 3` and explicit `TurnBoundary` states.
  2. `ModelRoundLifecycle` tracks `observed_effective_output` to decide when model failover is safe (`can_switch_model`).
  3. `run_round_tools` publishes assistant tool calls before running side effects and rechecks `CancellationToken`.
  4. `ContextCompressor` compacts context using `DEFAULT_RECENT_CONTEXT_TOKENS = 10_000` and `MAX_RETAINED_USER_TOKENS = 20_000`.
- **Invariants**:
  - **INV-03**: Never switch models after effective output is emitted (`ModelRoundLifecycle::can_switch_model`).
  - **INV-04**: `SseLogCollector` caps retained stream diagnostics at 256 entries / 1 MiB.

## OBP Protocol, EventHub & Fleet Routing
Deep dive: [subsystems/remote-fleet-obp.md](./subsystems/remote-fleet-obp.md).
- **Anchor**: `src/crates/adapters/obp/src/events.rs`, `src/crates/adapters/obp/src/fleet/router.rs`, `src/crates/adapters/obp/src/client/links.rs`
- **Mechanics**:
  1. OBP v1 runs JSON-RPC 2.0 over WebSocket or virtual Link TCP (`OBP_MAX_MESSAGE_BYTES = 32 MiB`).
  2. `EventHub` buffers events in a bounded replay ring (`2_000` events / `16 MiB`); drops emit `backend://events-dropped`.
  3. `PeerLinks` pools one connection per peer (`RING_EVENTS = 4096`, `LINK_CREDIT_BYTES = 4 MiB`, `IDLE_CLOSE = 5m`).
  4. `FleetRouter` routes `fleet_call` by `FleetRoute::{ByOwner, ByTarget, EntryLocal}`; owner mismatch returns `fleet_owner_mismatch`.
- **Limits**: `MAX_EVENT_PREFIXES = 32`, `DEFAULT_EVENT_BATCH_MAX_BYTES = 256 KiB`, `BACKOFF_FIRST = 300ms`, `BACKOFF_MAX = 10s`.

## DeepResearch Citation Renumbering
- **Anchor**: `src/crates/execution/agent-workflows/src/deep_research.rs::renumber_research_report`
- **Inputs / Outputs**: `(report, registry_content)` -> `ResearchCitationRenumberOutput` (`report`, `display_map`, `stats`).
- **Mechanics**: Uses `pulldown_cmark` AST walking to renumber citations while preserving code blocks, links, and raw HTML. Pure policy, zero IO.

## Security Primitives
| Primitive | Threat | Mechanism | Anchor |
|---|---|---|---|
| Permission policy | Unauthorized tool side effect | `PermissionEffect::{Allow, Ask, Deny}` (`most_restrictive`); last-match-wins ruleset | `src/crates/contracts/permission-contracts/src/lib.rs` |
| Process spawn | Console flash / orphan child trees | `create_command` / `create_tokio_command`, `CREATE_NO_WINDOW`, `win32job::Job` kill-on-close | `src/crates/services/services-core/src/process_manager.rs` |
| Credential vault | Plaintext secrets on disk | AES-256-GCM (`VAULT_VERSION = 1`), separate `0600` key and vault files with locks | `src/crates/services/services-core/src/credential_vault.rs` |
| SSRF guard | MiniApp reaching private hosts | Blocks RFC1918, loopback, link-local, `100.64.0.0/10`, `fc00::/7`, IPv4-mapped private | `src/crates/services/services-integrations/src/miniapp/host_dispatch.rs` |
| Link handshake | Spoofed peer / replay attack | `ObpMesh` HMAC-SHA256 bound to TLS cert fingerprint; `MAX_CLOCK_SKEW_MS = 120_000` | `src/crates/services/link/src/handshake.rs` |
| Browser E2E | Gateway eavesdropping | Ephemeral X25519 + HKDF-SHA256 -> dual AES-256-GCM keys, 64-bit counter nonces | `src/crates/adapters/obp/src/server/e2e.rs` |
| Shell classifier | Risky shell commands | Approval classifier only — explicitly **not** an OS sandbox | `src/crates/execution/tool-execution/src/shell_analysis/mod.rs` |

## Key Data Structures & Schemas
| Type / Schema | Purpose | Durability | Anchor |
|---|---|---|---|
| `SessionStorageLayout` | Version 2 session record layout (`turn-catalog`, `turns/turn-XXXX.json`) | Disk (JSON) | `third_party/agent-sdk/src/crates/runtime/src/local/session/types.rs` |
| `WorkspaceIdentity` | Workspace type, status, primary assistant key, worktree info | Disk (JSON) | `src/crates/services/services-core/src/workspace_records.rs` |
| `AgenticEventPriority` | Event priority (`Critical=0`, `High=1`, `Normal=2`, `Low=3`) | Wire / Memory | `third_party/agent-sdk/src/crates/core/src/events/agentic.rs` |
| `RemoteSurfaceRow` | Per-command stance (`RemoteWorkspaceStance`, `PeerStance`) | Compile-time table | `src/crates/contracts/product-domains/src/remote_surface/table.rs` |
| `PeerHostCapability` | Capability enum negotiated in OBP `hello` | Wire (JSON) | `src/crates/contracts/product-domains/src/remote_surface/capabilities.rs` |
| `DispatchJobRecord` | Headless job request, `intent_sha256`, optional `submitter` | Disk (`job.json`) | `src/apps/cli/src/dispatch/store.rs` |
</core>
