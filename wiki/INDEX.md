<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Agent Wiki Index

Target reader: autonomous coding agent.
Read this file first. Follow the routing table to load only needed pages.

## System Snapshot
- **Identity**: Distributed Agent runtime with one shared NSH UI over the OpenBitFun Backend Protocol (OBP).
- **Primary stack**: Rust workspace (62 members, edition 2021) + TypeScript/NSH UI (`src/nsh-ui`) + Bun extension host.
- **Entry points**: `src/apps/desktop-nsh/native/src/runner/main.rs`, `src/apps/cli/src/main.rs`, `src/apps/server/src/main.rs`, `src/apps/relay-server/src/main.rs`.
- **Core invariant**: Dependencies point downward across 6 crate layers; UI reaches backends only through `src/nsh-ui/src/bridge.ts`.

## Core Pages

| Page | Tags | Read When |
|---|---|---|
| [ESSENCE.md](./ESSENCE.md) | `<essence>` | Need big picture, architectural bet, superpowers, anti-goals |
| [SKELETON.md](./SKELETON.md) | `<skeleton>` | Need workspace DAG, crate/module ownership, trait spine, trust zones, SoT map |
| [CORE.md](./CORE.md) | `<core>` | Need core algorithms, data structures, routing, security, invariants |
| [LIFECYCLE.md](./LIFECYCLE.md) | `<lifecycle>` | Need boot, turn loops, state machines, reload, durability, recovery |
| [WORKFLOW-META.md](./WORKFLOW-META.md) | `<workflow>`, `<meta-data>` | Need commands, CI gates, generated pipelines, drift rules, heuristics |
| [DIAMONDS.md](./DIAMONDS.md) | `<diamonds>` | Need non-obvious high-value architecture, algorithm, code, or meta-data gems |

## Satellite Pages

| Page | Scope | Read When |
|---|---|---|
| [subsystems/agent-runtime.md](./subsystems/agent-runtime.md) | Turn loop, compression, stream replay, hooks, session layout | Changing agent execution, context compaction, streaming, hooks, or persistence |
| [subsystems/remote-fleet-obp.md](./subsystems/remote-fleet-obp.md) | OBP wire, `obp-e2e-v1`, Link mesh, `FleetRouter`, Detached Dispatch | Changing remote workspaces, fleet routing, peer hosts, Link, or dispatch jobs |

## Task-to-File Fast Router

| Task | Load First | Load Second | Key Code Anchors |
|---|---|---|---|
| Add desktop backend command | [WORKFLOW-META.md](./WORKFLOW-META.md) | [SKELETON.md](./SKELETON.md) | `src/apps/desktop/src/lib.rs`, `src/crates/contracts/product-domains/src/remote_surface/table.rs` |
| Edit agent turn/round loop | [subsystems/agent-runtime.md](./subsystems/agent-runtime.md) | [CORE.md](./CORE.md) | `src/crates/assembly/core/src/agentic/execution/execution_engine.rs`, `src/crates/execution/agent-runtime/` |
| Edit session persistence | [LIFECYCLE.md](./LIFECYCLE.md) | [subsystems/agent-runtime.md](./subsystems/agent-runtime.md) | `src/crates/assembly/core/src/agentic/persistence/manager.rs`, `src/crates/assembly/core/src/service/session_projection_store.rs` |
| Edit remote/fleet routing | [subsystems/remote-fleet-obp.md](./subsystems/remote-fleet-obp.md) | [SKELETON.md](./SKELETON.md) | `src/crates/contracts/product-domains/src/remote_surface/fleet_routing.rs`, `src/crates/adapters/obp/src/fleet/router.rs` |
| Edit CLI/TUI, daemon, or peer host | [LIFECYCLE.md](./LIFECYCLE.md) | [WORKFLOW-META.md](./WORKFLOW-META.md) | `src/apps/cli/src/main.rs`, `src/apps/cli/src/daemon/runner.rs`, `src/apps/cli/src/peer_host/bootstrap.rs` |
| Edit Detached Dispatch job | [subsystems/remote-fleet-obp.md](./subsystems/remote-fleet-obp.md) | [LIFECYCLE.md](./LIFECYCLE.md) | `src/apps/cli/src/dispatch/worker.rs`, `src/apps/cli/src/dispatch/store.rs` |
| Edit NSH UI or theme/i18n | [WORKFLOW-META.md](./WORKFLOW-META.md) | [SKELETON.md](./SKELETON.md) | `src/nsh-ui/src/bridge.ts`, `src/shared/i18n/contract/locales.json` |
| Debug CI, packaging, or dispatch drift | [WORKFLOW-META.md](./WORKFLOW-META.md) | [DIAMONDS.md](./DIAMONDS.md) | `scripts/check-core-boundaries.mjs`, `scripts/ci/classify-build-impact.mjs` |
| Review security, vault, or SSRF | [CORE.md](./CORE.md) | [SKELETON.md](./SKELETON.md) | `src/crates/services/services-core/src/process_manager.rs`, `src/crates/services/services-core/src/credential_vault.rs` |
