<!-- wiki-meta: repo=OpenBitFun | commit=bfa5133aa | built=2026-12-20 | dialect=ASD-STE100-condensed -->
# Subsystem — Agent Runtime & Persistence

<core>
## Module Split (Facade vs Engine)
- `src/crates/execution/agent-runtime/` is a thin product facade over `obf_agent_runtime` (`third_party/agent-sdk/src/crates/runtime/`).
- `src/crates/execution/agent-stream/src/lib.rs` re-exports `obf_agent_runtime::host::stream::*`.
- Product execution wiring lives in `src/crates/assembly/core/src/agentic/`:
  - `coordination/scheduler.rs` (`DialogScheduler`)
  - `coordination/coordinator.rs` (`ConversationCoordinator`)
  - `execution/execution_engine.rs` (`ExecutionEngine`, `execute_dialog_turn`, `cancel_dialog_turn`)
  - `execution/round_executor.rs` (`RoundExecutor`)
  - `session/compression/compressor.rs` (`ContextCompressor`)

## Turn & Round Mechanics
- **Macro**: `drive_turn_rounds!` (`third_party/agent-sdk/src/crates/runtime/src/engine/turn_execution.rs`).
- **Boundaries**: `TurnBoundary::{OutputCorrection, Continue, Finish, Interrupted, StopHook, ThinkingOnly}`.
- **Failure recovery**: `DEFAULT_FAILURE_THRESHOLD = 3`; `ToolFailureRecovery::{None, Repeated, Periodic, Exhausted}`.
- **Cancellation**: `DialogTurnCancellationTokenStore` (`Arc<DashMap<String, CancellationToken>>`) checked via `tokio::select!` during `run_model_attempt` and before tool side effects.
- **Model failover**: `ModelRoundLifecycle::can_switch_model` allows switching only before effective output is observed (`model_round.rs`).
- **Replay normalization**: `normalize_deferred_tool_calls_for_replay` in `round_executor.rs`.

## Context Compression
- **Owner**: `src/crates/assembly/core/src/agentic/session/compression/compressor.rs`.
- **Constants**: `DEFAULT_RECENT_CONTEXT_TOKENS = 10_000`, `RECENT_CONTEXT_RETRY_STEP_TOKENS = 10_000`, `MAX_RETAINED_USER_TOKENS = 20_000`.
- **Overflow caps**: `MAX_COMPRESSION_OVERFLOW_ATTEMPTS = 4`, `MAX_MAIN_CONTEXT_OVERFLOW_RECOVERIES = 2` (`execution_engine.rs`).
- **Plan types**: `CompressionPlan`, `CompressionResult`, `AtomicMessageUnit`.

## Stream Processing
- **Owner**: `third_party/agent-sdk/src/crates/runtime/src/stream/mod.rs`.
- **Sink contract**: `StreamEventSink::{enqueue, enqueue_tool_arguments}` supports snapshot and delta updates.
- **Truncation detection**: `is_token_limit_finish_reason` matches `length`, `max_tokens`, `max_output_tokens`, `incomplete:max_tokens`, `incomplete:max_output_tokens`.
- **Diagnostics**: `SseLogCollector` retains max 256 entries / 1 MiB.

## Native Agent Hooks
- **Owner**: `third_party/agent-sdk/src/crates/runtime/src/engine/native_hooks/engine.rs` (wrapped in `src/crates/execution/agent-runtime/src/native_hooks/mod.rs`).
- **Protocol**: Codex-compatible stdin JSON; exit `0` returns decision/context, exit `2` blocks with stderr.
- **Limits**: `MAX_HOOK_MODEL_OUTPUT_BYTES = 10_000`, `MAX_CAPTURED_OUTPUT_BYTES = 1 MiB`.
- **Remote workspaces**: Inject `HookProcessProvider`; default local spawner uses `tokio::process::Command`.
</core>

<lifecycle>
## Session & Turn Storage Layout
- **In-flight event log**: `FileSessionProjectionStore` (`src/crates/assembly/core/src/service/session_projection_store.rs`).
  - Path: `<product_home_dir>/runtime-events/` (shared by Desktop and CLI peer host).
  - Format: append-only JSONL, no per-token `fsync`, tolerates torn final line.
  - Cleanup: dropped once the turn finishes and session persistence owns the record.
- **Completed session layout** (`SessionStorageLayout`, `src/crates/assembly/core/src/agentic/persistence/manager.rs`):
  - `<project_sessions_dir>/index.json`
  - `<session_id>/metadata.json`
  - `<session_id>/state.json` (running turns sanitized to idle on persist)
  - `<session_id>/prompt_cache.json`
  - `<session_id>/turn-catalog.json`
  - `<session_id>/turns/turn-XXXX.json`
  - `<session_id>/request-traces/request-XXXXXX.json`
  - `<session_id>/snapshots/context-XXXX.json`
  - `<session_id>/snapshots/skill-agent-XXXX.json`
  - `<session_id>/snapshots/skill-agent-baseline-override.json`
  - `<session_id>/artifacts/transcript.txt` and `transcript.meta.json`
- **Permission & question wait**:
  - Desktop/remote queries `get_session_interaction_mailbox` (`src/apps/desktop/src/api/agentic_api.rs`), `list_pending_permission_requests`, `respond_permission`.
  - User questions wait in `UserInputManager` (`src/crates/assembly/core/src/agentic/tools/user_input_manager.rs`).
</lifecycle>
