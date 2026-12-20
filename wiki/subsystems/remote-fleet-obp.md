<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# Subsystem — OBP, Link Mesh, Fleet & Detached Dispatch

<core>
## OBP Protocol (v1)
- **Owner**: `src/crates/adapters/obp/src/server/protocol.rs`, `src/crates/adapters/obp/src/lib.rs`.
- **Transport**: JSON-RPC 2.0 over WebSocket or Link virtual TCP (`OBP_MAX_MESSAGE_BYTES = 32 MiB`).
- **Methods**: `hello` (`protocol`, `client?`, `lastSeq?`, `instanceId?`, `ack?`, `creditBytes?`, `events`, `fleet`), `call` (`command`, `args`), `ack` (`seq`).
- **Capabilities**: `obp_v1`, `resume`, `credit_ack`, `coalesce_text`, plus `openbitfun_link::MESH_CAPABILITY`.
- **Errors**: `-32000` (`COMMAND_FAILED`), `-32002` (`HELLO_REQUIRED`), `-32003` (`FORBIDDEN`), `-32005` (`PROTOCOL_MISMATCH`).
- **Event replay**: `EventHub` buffers `2_000` events / `16 MiB`; batch max `256 KiB`; drops emit `backend://events-dropped`.

## Browser E2E (`obp-e2e-v1`)
- **Owner**: `src/crates/adapters/obp/src/server/e2e.rs`.
- **Framing**: Magic `OBPE2E1\n`, version `1`, `HELLO_MAX = 4 KiB`, `RECORD_MAX = 34 MiB`, `TAG_LEN = 16`.
- **Crypto**: Ephemeral X25519 + HKDF-SHA256 -> dual AES-256-GCM keys (`c2s`, `s2c`), 64-bit BE counter nonces.
- **Record types**: `TEXT=1`, `BINARY=2`, `PING=3`, `PONG=4`, `CLOSE=5`.

## Link Mesh & `mesh_route`
- **Link crate**: `src/crates/services/link/` embeds `third_party/easytier` (no TUN, no sidecar).
- **Handshake**: `src/crates/services/link/src/handshake.rs` (`ObpMesh` HMAC-SHA256 bound to TLS cert fingerprint; `MAX_CLOCK_SKEW_MS = 120_000`).
- **Mesh route**: `src/crates/services/services-integrations/src/remote_connect/mesh_route.rs` (`AccountDeviceMeshRoute`).
- **Capabilities**: `dispatch_target_v1`, `remote_command_v1`, `obp_remote_command`.
- **No relay fallback**: Offline targets fail loudly with `device_not_on_link`.

## Remote Surface Registry & Fleet Routing
- **Registry**: `src/crates/contracts/product-domains/src/remote_surface/table.rs` (`REMOTE_SURFACE_SCHEMA_VERSION = 1`).
  - `RemoteWorkspaceStance`: `Routed`, `Unsupported`, `LocalOnly`, `Agnostic`, `Unaudited` (frozen backlog).
  - `PeerStance`: `Proxied`, `ControllerLocal`, `OperatorOnly`, `HostControlPlane`, `FleetEntry`.
- **Routing**: `src/crates/contracts/product-domains/src/remote_surface/fleet_routing.rs`.
  - `FleetEntity::{Session, Workspace, Terminal}`; `FleetRoute::{ByOwner { entity, path }, ByTarget { reason }, EntryLocal}`.
  - Matches camelCase/snake_case alias owner IDs; mismatch returns `fleet_owner_mismatch`.
- **Router**: `src/crates/adapters/obp/src/fleet/router.rs` (`FleetRouter`, `fleet_call`, `fleet_digest`, `fleet_navigator`, `fleet_prompts`).
- **Peer pool**: `src/crates/adapters/obp/src/client/links.rs` (`PeerLinks`, `RING_EVENTS = 4096`, `LINK_CREDIT_BYTES = 4 MiB`, `IDLE_CLOSE = 5m`, `BACKOFF_FIRST = 300ms`, `BACKOFF_MAX = 10s`).
</core>

<lifecycle>
## Detached Dispatch Store & Mailboxes
- **Owner**: `src/apps/cli/src/dispatch/store.rs`, `src/apps/cli/src/dispatch/worker.rs`.
- **Control verbs** (`src/apps/cli/src/dispatch/mod.rs`): `probe`, `submit`, `continue`, `query`, `status`, `cancel`, `list`, `answer`, `append`, `workspace-provision*`, `workspace-bundle-*`, `workspace-sync*`, `workspace-publish`, `peer-import-commit`, `pending-questions`, `pending-prompts`.
- **Job files**: `job.json`, `state`, `events.ndjson` (max `64 MiB`, event max `96 KiB`), `events.meta.json`, `job.pid`, `preparing`, `.spawn.lock`, `.worker.lock`.
- **Disk mailboxes**:
  - Permissions: `permissions/pending`, `permissions/answers`, `permissions/resolved` (max 64 pending / `64 KiB`).
  - Questions (`user_question_mailbox_v1`): `questions/pending`, `questions/answers`, `questions/resolved`.
  - Steering appends: `messages/pending`, `messages/consumed`.
  - Follow-up turns: `turns/pending`, `turns/consumed`.
- **Worktree cache**: Shared bare clones in `repos/`, per-job checkouts in `worktrees/`. Daily GC after 30 days.
- **Policy** (`src/apps/cli/src/dispatch/permissions.rs`): `DispatchApprovalPolicy::{Auto, RejectAndReport, Remote}`.
  - `PERMISSION_REPLIES_AVAILABLE_CONTEXT_KEY` is true only for `Remote`.
  - `USER_INPUT_AVAILABLE_CONTEXT_KEY` requires explicit `userQuestions: true`.
- **No replay invariant**: Worker refuses duplicate execution if `state.turn_id.is_some()` and preserves the target session.
</lifecycle>
