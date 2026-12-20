<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# OpenBitFun — Component & Process Lifecycles

<lifecycle>
## Lifecycle Index
| Lifecycle | Trigger | Owner | Durable? | Anchor |
|---|---|---|---|---|
| Desktop boot & shutdown | Runner launch / `on_app_quit` | `src/apps/desktop/src/backend_protocol/ffi.rs` | Partial | `src/apps/desktop/src/lib.rs` |
| CLI/TUI & Daemon | `openbitfun` binary start | `src/apps/cli/src/main.rs` | Partial | `src/apps/cli/src/daemon/runner.rs` |
| Agent turn execution | `DialogScheduler` submit | `src/crates/assembly/core/src/agentic/coordination/coordinator.rs` | Yes | `src/crates/assembly/core/src/agentic/execution/execution_engine.rs` |
| `host://shell-request` | Backend needs OS chrome | `src/apps/desktop/src/host/shell.rs` | No | `src/nsh-ui/src/nshShellRequests.ts` |
| Link / Fleet mesh | Account sign-in | `src/apps/desktop/src/mesh/mod.rs` | Partial | `src/apps/desktop/src/mesh/peer_link.rs` |
| Detached Dispatch job | `dispatch submit` verb | `src/apps/cli/src/dispatch/worker.rs` | Yes | `src/apps/cli/src/dispatch/store.rs` |
| Auto-updater | Startup + 6h poll | `src/apps/desktop/src/backend_protocol/native_commands/update.rs` | Yes | `src/apps/desktop/src/backend_protocol/native_commands/update.rs` |
| Config reload & sync | Disk change / CRDT sync | `src/crates/assembly/core/src/service/config/service.rs` | Yes | `src/apps/desktop/src/api/account_settings_sync_api.rs` |

## Desktop Boot & Shutdown
- **Trigger**: Native runner launches `main()`.
- **Flow**: `RunnerInit -> BackendLibrary::load -> obf_backend_start -> bootstrap_backend_core -> start_native_backend -> Ready`.
- **Runtime**: 4-worker Tokio runtime (`openbitfun-backend`, 8 MiB stack). Readiness transitions `Starting -> Ready | Failed` via `watch`.
- **Startup order**:
  1. Init early logging, `DeliveryProfile::Desktop`, config, and plugin host.
  2. Init i18n, log level, and AI client concurrently via `tokio::join!`.
  3. Init `init_agentic_system`, `AppState::new_async`, `init_cron_service`, and `SessionEventJournal`.
  4. Start WS OBP, Link mesh, settings sync, and updater.
- **Shutdown**: `on_app_quit` calls `obf_backend_shutdown(10_000)`. Stops previews, remote desktop, terminal (3s), SSH (3s), mesh, WS, processes, then closes `EventHub`.
- **Unix safety**: Registers `atexit` calling `shutdown(0)` (non-blocking). Skipped on Windows.

## `host://shell-request` Chrome RPC
- **Trigger**: Backend needs window, tray, clipboard, dialog, or updater action.
- **Flow**: `host_shell_attach(ops) -> publish("host://shell-request") -> oneshot wait -> host_shell_respond`.
- **Timeouts**: `SHELL_REQUEST_TIMEOUT = 15s`; `SHELL_INTERACTIVE_TIMEOUT = 30m`.
- **Failure**: Unattached shell or missing op fails fast with `unsupported_in_native_host`.

## CLI / TUI, Peer Host & Daemon
- **Profiles**: `BootstrapProfile::{Interactive, Execution, Management, Detached}` gate MCP, scheduler, plugin host, and peer host.
- **Peer Host**: `ensure_peer_host_ready()` (`src/apps/cli/src/peer_host/bootstrap.rs`) shares `<product_home_dir>/runtime-events/` with Desktop.
- **Daemon**: Reserves control socket -> restores account login -> activates Link + optional loopback WS (`OPENBITFUN_OBP_LISTENER=off|0`) -> loops on signals.
- **Token expiry**: Daemon exits `0` on rejected token so `Restart=on-failure` does not loop.
- **Headless exec**: `src/apps/cli/src/modes/exec/lifecycle.rs` outputs `Text | Json | StreamJson`; `TURN_SETTLEMENT_TIMEOUT = 5s`.

## Agent Session / Turn Execution
- **Trigger**: Caller submits turn to `DialogScheduler` -> `DialogSubmitOutcome::{Started, Queued}`.
- **Flow**: `Schedule -> Coordinate -> LoadSession -> CompressContext -> ModelRound -> ToolExec -> PermissionWait -> Persist -> Terminal`.
- **Ephemeral state**: `HostQueueState`, `session_executions`, `turn_settlements`, `generation_messages`, `EventHub` ring, pending desktop permission channels.
- **Durable in-flight log**: `FileSessionProjectionStore` writes JSONL under `<product_home_dir>/runtime-events/` without per-token `fsync`. Tolerates torn final line.
- **Durable completed record**: `SessionStorageLayout` saves `metadata.json`, `state.json`, `turn-catalog.json`, `turns/turn-XXXX.json`, `snapshots/`, `artifacts/transcript.txt`.
- **Recovery rule**: Running turns are sanitized to idle when persisting `state.json`. Restart never revives active turns.

## Detached Dispatch Job
- **Trigger**: `dispatch submit` writes job files; worker spawns via `run_dispatch_verb()`.
- **Flow**: `Acquire(.worker.lock) -> Write(job.pid) -> Clear(preparing) -> WorkspaceLock -> BootstrapProfile::Detached -> Execute -> Cleanup`.
- **No replay**: If `state.turn_id.is_some()`, worker refuses to replay and preserves the target session.
- **Retention**: Terminal jobs and shared bare clones GC daily after 30 days.
- **Missing job marker**: Wire error includes `[dispatch_job_not_found]`.

## Updater Lifecycle
- **Poll schedule**: 5s initial delay; 6h after success, 60s when disabled, 30m after error.
- **Verification**: Minisign-signed `latest-v1.json` (`<os>-<arch>-nsh` keys). Stages downloads without auto-installing.
- **Commit rule**: Writes `pending.json` last. Preserves unreadable records instead of deleting them.

## Config Reload, Sync & Upgrade Tolerance
- **Disk reload**: `ConfigService::reload_if_changed_on_disk()` checks `disk_fingerprint()`. Missing files stay missing; invalid edits keep previous in-memory config.
- **Account sync**: Local CRDT `AccountReplica` exchanges `SETTINGS_COLLECTION` over Link (zero server storage). Applies updates via `set_config_from_gui`.
- **Cross-version tolerance**: `DispatchJobRecord::submitter` and `ProvisionedWorktreeRecord` fields default safely. Legacy session JSON filenames stay readable.
- **Scheduled jobs**: Desktop upgrades pre-ID cron targets after `WorkspaceService` registers. CLI preserves unreadable jobs with a warning.
</lifecycle>
