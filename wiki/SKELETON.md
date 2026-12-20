<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Skeleton Architecture

<skeleton>
## Workspace & Module Topology
Root `Cargo.toml` (`resolver = "2"`, version `2.0.0`, edition `2021`) declares 62 members across 6 layers and 9 apps.
Five paths stay excluded: `third_party/agent-sdk`, `third_party/glass`, `third_party/easytier`, `src/apps/desktop-nsh/native`, `src/apps/mobile-nsh/native`.

| Layer | Directory / Unit | Crates / Role | Guide |
|---|---|---|---|
| 1. Interfaces | `src/crates/interfaces/` | `acp`, `app-server-protocol`, `app-server-client`, `app-server`, `sdk-host` | `src/crates/interfaces/AGENTS.md` |
| 1. Apps & UI | `src/apps/`, `src/nsh-ui/` | 9 Rust/TS hosts plus one shared NSH UI | `src/nsh-ui/AGENTS.md` |
| 2. Assembly | `src/crates/assembly/` | `agent-content`, `agent`, `core` (`openbitfun-core`), `external-sources`, `product-capabilities` | `src/crates/assembly/AGENTS.md` |
| 3. Adapters | `src/crates/adapters/` | `obp`, `transport`, `ai-adapters`, `agent-runtime-ipc`, `miniapp-ipc`, `webdriver`, `static-hook-support`, external adapters (`opencode-*`, `dsh`, `pi`, `claude-code`, `codex`, `cursor`, `zcode`) | `src/crates/adapters/AGENTS.md` |
| 4. Services | `src/crates/services/` | `services-core`, `services-integrations`, `link`, `relay-service`, `remote-desktop`, `remote-desktop-stream`, `computer-use`, `terminal`, `page-function-runtime`, `miniapp-market-service`, `legacy-migration`, `legacy-migration-adapters` | `src/crates/services/AGENTS.md` |
| 5. Execution | `src/crates/execution/` | `agent-runtime`, `agent-stream`, `agent-workflows`, `tool-contracts`, `tool-execution`, `tool-provider-groups`, `plugin-runtime-client`, `runtime-services`, `office-documents`, `native-ui` | `src/crates/execution/AGENTS.md` |
| 6. Contracts | `src/crates/contracts/` | `core-types`, `config-contracts`, `events`, `permission-contracts`, `product-domains`, `runtime-ports` | `src/crates/contracts/AGENTS.md` |

## Dependency DAG
```text
[1] src/apps/* + src/nsh-ui + src/crates/interfaces
        |
[2] src/crates/assembly (core, agent, agent-content, external-sources, product-capabilities)
        |
[3] src/crates/adapters (obp, transport, ai-adapters, external adapters, webdriver, IPC)
[4] src/crates/services (services-core, services-integrations, link, relay-service, terminal, ...)
        |
[5] src/crates/execution (agent-runtime, agent-stream, tool-contracts, tool-execution, ...)
        |
[6] src/crates/contracts (core-types, config-contracts, events, permission-contracts, product-domains, runtime-ports)
        |
External SDK (path): third_party/agent-sdk, third_party/glass, third_party/easytier
```
Note: `tokio/full` is forbidden in `Cargo.toml` and members. `services-core` owns the process-wide `ring` TLS provider.

## Trait / Interface Spine
| Trait / Interface | Source | Purpose | Implementations / Notes |
|---|---|---|---|
| `BackendBridge` | `src/apps/desktop-nsh/native/src/lib.rs` | Runner-to-UI native bridge (`invoke`, `events_after`, `log`) | Attached dynamically via `libloading` |
| `ObpBackend` | `src/crates/adapters/obp/src/server/mod.rs` | Backend dispatch seam for OBP WS/Link server | Desktop native host, CLI peer host |
| `MeshAuthority` / `MeshIo` | `src/crates/adapters/obp/src/authority.rs` | Device identity, `pair_key`, virtual stream IO | `AccountMeshAuthority`, `LocalOnlyAuthority` |
| `FleetBackend` | `src/crates/adapters/obp/src/fleet/router.rs` | Local vs remote target dispatch for `FleetRouter` | Desktop `fleet_api`, CLI `fleet_host` |
| `AccountDeviceMeshRoute` | `src/crates/services/services-integrations/src/remote_connect/mesh_route.rs` | Global mesh call and online device lookup | Installed by Link host; no relay fallback |
| `EventEmitter` | `src/crates/contracts/events/src/lib.rs` | Host-agnostic event emission contract | Re-exports `obf_agent_core::events::emitter::EventEmitter` |
| `StreamEventSink` | `third_party/agent-sdk/src/crates/runtime/src/stream/mod.rs` | Stream chunk/tool-argument sink | Snapshot vs delta delivery |
| `ToolRegistry` / `StaticToolProvider` | `src/crates/execution/tool-contracts/src/lib.rs` | Tool discovery and execution contracts | Re-exports `obf_agent_runtime::host::tools::*` |
| `PermissionDecisionPort` | `src/crates/contracts/runtime-ports/src/lib.rs` | Permission policy/audit/grant/reply ports | Plus 20+ Agent API ports |
| `SessionRecords` | `src/crates/assembly/core/src/agentic/persistence/session_records.rs` | Durable session and turn IO contract | `PersistenceManager` |

## Entry Points & Runtime Surfaces
| Surface | Entry Point | Notes |
|---|---|---|
| Desktop runner | `src/apps/desktop-nsh/native/src/runner/main.rs` | Separate Rust workspace; loads `openbitfun_desktop_lib` |
| Desktop backend | `src/apps/desktop/src/lib.rs` | C ABI cdylib (`backend_commands!` + `backend_protocol/ffi.rs`) |
| Mobile runner | `src/apps/mobile-nsh/App.tsx` | Native iOS/Android NSH host; separate `native/Cargo.toml` |
| Shared UI | `src/nsh-ui/src/bridge.ts` | Single door for `App.tsx` and `WebApp.tsx` |
| CLI / TUI / Daemon | `src/apps/cli/src/main.rs` | Profiles: `Interactive`, `Execution`, `Management`, `Detached` |
| Standalone server | `src/apps/server/src/main.rs` | HTTP/RPC server host |
| Relay & Link nodes | `src/apps/relay-server/src/main.rs` | Sub-crates: `link-node`, `link-gateway`, `superagent` |
| Extension host | `src/apps/extension-host/src/main.ts` | Bun/TS out-of-process OpenCode plugin host |
| SDK host | `src/apps/sdk-host/src/main.rs` | Local Agent SDK stdio host |
| MiniApp market | `src/apps/miniapp-market-server/src/main.rs` | Standalone MiniApp market HTTP server |

## Trust Boundaries
| Boundary | Untrusted Input | Gatekeeper | Enforcement Path |
|---|---|---|---|
| Remote workspace | Client paths, SSH/Docker commands | `RemoteWorkspaceStance` + POSIX helpers | `src/crates/contracts/product-domains/src/remote_surface/table.rs` |
| Peer / fleet routing | `fleet_call { target, command, args }` | `FleetRoute` (`ByOwner` / `ControllerLocal`) | `src/crates/contracts/product-domains/src/remote_surface/fleet_routing.rs` |
| Native shell chrome | Window, tray, clipboard, updater ops | `host://shell-request` capability list | `src/apps/desktop/src/host/shell.rs` |
| Tool execution | Model tool args & shell commands | `validate_tool_execution_admission` | `src/crates/execution/tool-contracts/src/lib.rs` |
| MiniApp / Script / Card | Third-party JS / TSX code | V8 worker / Node VM / `rquickjs` / NativeUI | `src/crates/services/services-integrations/src/miniapp/host_dispatch.rs` |
| Browser gateway | Remote WebSocket traffic | `obp-e2e-v1` (X25519 + AES-256-GCM) | `src/crates/adapters/obp/src/server/e2e.rs` |

## Single Source of Truth (SoT) Map
| Fact / Policy | Canonical Owner | Consumers / Outputs | Forbidden Duplication |
|---|---|---|---|
| Desktop commands | `src/apps/desktop/src/lib.rs` (`backend_commands!`) | `src/apps/desktop/src/backend_protocol/dispatch_generated.rs` | Manual dispatch match arms |
| Remote & peer stances | `src/crates/contracts/product-domains/src/remote_surface/table.rs` | `src/nsh-ui/src/generated/peerSurface.ts`, OBP `scope.rs`, CLI `deny.rs` | Hand-written `LOCAL_ONLY_COMMANDS` |
| Fleet routing | `src/crates/contracts/product-domains/src/remote_surface/fleet_routing.rs` | `scripts/generate-desktop-native-dispatch.mjs` check | Ad-hoc owner lookup |
| Locales & defaults | `src/shared/i18n/contract/locales.json` | Rust & homepage generated locale files | Cross-surface catalog imports |
| Design tokens | `design-system` | `src/nsh-ui/src/generated/designTokens.ts` | Raising baseline ratchet files |
| Workspace version | `Cargo.toml` (`2.0.0`) | 7 manifests + `.release-please-manifest.json` | Unsynced version bumps |
| Built-in prompts | `src/crates/assembly/agent-content/` | Agent runtime & legacy prompt keys | Duplicated prompt literals |
</skeleton>
