For numeric context composition, category provenance, latest-request report projection,
and attempt-ledger persistence, use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib -- context_composition account_attempt_ledger_keeps_failed_usage_actual_accounts_and_idempotent_events
```

These fixtures exercise typed runtime sources, persisted attempts, and simulated
SSH report selection; they do not establish live remote transport behavior.

For `stream_processor.rs` changes, run the portable stream suite and the Core
compatibility tests, plus the relevant round-executor tests below:

```bash
cargo test --locked -p openbitfun-agent-stream
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib agentic::execution::stream_processor::tests
```

Provider parsing changes also require the adapter's focused stream tests.


For GenUI candidate requirement review and tool-client ownership:

    cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,tools-miniapp,git --lib -- generative_ui tool_task_context_materialization_preserves_runtime_fields

Harmony coverage review consumes only the originating user request and the
candidate HTML/UI source plus JavaScript, with CSS omitted and source capped at
14,000 characters. It asks for a simple JSON list of clearly missing requested
parts; it does not review screenshots, owner state, host evidence, visual style,
or inferred requirements. Preserve the producing model client in internal tool
context, including account and reasoning policy; never resolve a fresh primary
model for review. The client is not a serialized DTO or model tool input. A
clear omission asks the generator to repair the candidate. Timeout, provider
failure, or unreadable output is recorded as `skipped` and does not block host
acceptance checks. Local tests prove request shaping and parsing, not live model
quality or remote end-to-end delivery.

For next-input suggestions (turn reasoning settings, one identical retry,
plain-text output, unchanged message prefix, and silent failure), use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib agentic::execution::prompt_suggestion::tests
```

Suggestion generation uses the completed turn's client, including its reasoning
settings. Providers render reasoning and thinking settings into the cached
prompt prefix (DeepSeek at token 0; Anthropic invalidates the message cache when
thinking changes), so a cheaper reasoning override turns the turn's prefix into
a full cache miss. If the model call fails, retry it once unchanged. Both
attempts share one 80-second deadline and session cancellation. Clear the
turn's output schema, retain the request prefix and cache routing, and request
plain text on both attempts. Empty output, the literal `null`, tool calls, and
content filters do not trigger the retry. Trim surrounding whitespace before
publishing a candidate; preserve its internal whitespace and content verbatim.
Do not add JSON parsing, format negotiation, correction retries, or
text reconstruction.

The prepended deferred tool listing renders the session's skill/agent listing
baseline, not the current catalog; deferred tool changes (MCP connects,
description edits) arrive as listing-diff reminders so the request head stays
cache-stable. Snapshots without `deferred_tools` (legacy) keep rendering the
current catalog. For these paths, use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib -- deferred_tool listing_baseline untracked_previous unchanged_tracked prepended_deferred
```

For per-round Router input preparation, isolation from main context compression,
background summaries, and routing protocol behavior, use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib round_model_routing
```

Smart mode is currently closed by the feature owner's fixed release policy in
`round_model_routing::configuration`. Public status reports unavailable, explicit
activation is rejected, and neither saved settings nor legacy environment values
enable Router or auxiliary-summary execution. Existing records remain readable.
For release-gate, old-record, manual-selection and no-provider-IO checks, run:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib smart_release_gate
```

For routed execution models, prepared account/channel identity, and overflow re-entry:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib smart_slot
```

These loopback fixtures verify actual provider requests and slot-owned account,
channel, replay and retry state. They do not establish live OAuth, SSH, Peer or
detached-dispatch behavior.

Router protocol profiles are explicit host-owned configuration. Old records use
`openai_logprobs`; `openai_router_extension` consumes direct classifier facts in
the AI adapter and uses a single inference slot per service within the host.
Status advertises supported profiles for older-client/host negotiation. Do not
infer a profile from the hostname or model name, or use a classifier as a primary
or economy execution model. For profile/probe/threshold and cache-transition checks:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib classifier_extension
```

Model-card and model-editor checks for the selected Router use that host's
Router protocol with the supplied draft model, not its saved endpoint. Other
models retain the ordinary chat/image checks. For draft isolation, release gates,
timeout handling and invalid classifier responses, run:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib router_model_probe
```

These loopback fixtures do not establish live Peer, relay, SSH, detached-dispatch,
or cross-process admission behavior. The ordinary routing checks above also cover
usage calibration, immutable execution slots and auxiliary history lifecycle.

Router context state/budgets live in `openbitfun-agent-runtime::router_context`;
Core only observes messages, invokes the configured auxiliary model and stores its
separate sidecar. Portable summary admission lives in
`openbitfun-agent-runtime::router_summary_queue`; Core supplies snapshots and
provider futures. Session continuity must validate the complete visible turn
lineage and fence recovered execution generations before writing. Legacy per-turn
sidecars without lineage proof are retained but cannot establish continuity. Never feed Router summaries back into the main transcript or
use the main compactor's summary/model/config as Router state.

Router summary text is admitted against a conservative token estimate separately
from the provider's combined reasoning/output limit. Live updates and history
bootstrap share one bounded generation path: an oversized complete response gets
one tighter rewrite from the same full source under the original deadline and
queue permit. If it still exceeds the budget or fails, retain the previous
summary and all pending observations. Never clip a candidate or advance coverage
for a rejected response. Older oversized sidecars remain readable until a valid
rewrite replaces them. Attempt traces retain known usage even if a rewrite times
out; estimated text counts are not provider billing tokens.

Router HTTP transport and classifier wire parsing live in
`openbitfun-ai-adapters::round_router`. Keep the existing Core router facade and
error categories; thresholds, execution-model slots, traces and fallback stay
owned here. Core Agent Runtime must not enable a direct Reqwest dependency.

For model retry admission and recovery, use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib agentic::execution::round_executor::tests
```

For pool context budgets, host-resolved member limits, and member failover, use:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib model_pool
```

The pool window and input limit are independent minima across valid, enabled
text members. Resolve limits with the AI client configuration conversion. Health,
request-specific image/tool filtering, and attempted-member exclusions never
increase the common budget. Refresh it for each model round; invalidate speculative
compression when it changes. Manual compaction uses the same pool budget.

For cross-provider channels, run the real factory/round mock and replay-binding
checks with the same minimal features:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib -- multi_channel_pool manual_model_switch_
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib infrastructure::ai::channel_client_source::tests
```

The host injects one frozen channel source into main and finalize rounds. Channel attempts share one budget. A manual member never spills to another channel. Revalidate all
approved model bindings, preserve signed/opaque history and its channel identity,
and record the actual channel in the same attempt ledger. Tests use synthetic
credentials and loopback OpenAI, Anthropic and Gemini streams, not live providers
or a full product window.

The factory carries the initially prepared API-key client into the first round.
Revalidate its approved binding before sending.

In routed rounds (a channel route or an ordered pool) signed/opaque reasoning is
a cache preference, not a binding. Keep only the most recent producer's state,
send it to that producer when available, and otherwise rewrite the request copy
to portable history (`ChannelClientSource::portable_history`: no signature,
signed reasoning text or opaque replay; text, tool calls and results stay).
Every account or channel switch other than same-account authentication recovery
uses portable history. Session records keep the originals. Anthropic requests
whose last assistant tool turn lacks a signed thinking block run without
thinking (adapter-owned). Fixed accounts and unrouted models select the configured
destination without pinning it to historical account provenance. Before every
send, project incompatible or unproven signed/opaque state per message against
the actual channel fingerprint and account, then validate remaining replay state.
Compatible state and durable history remain intact; legacy account-only provenance
can still replay to its proven seat. Configuration/storage errors remain strict.


Native rounds and manual compaction resolve the approved model binding on the executing host. Keep cancellation at preparation and transport boundaries. Preserve signed replay only when its original producer can be proven. API-key connections never look up a subscription identity.

Routing-state waits are cancellable. Unreadable affinity/cooldown preferences
preserve the file and allow selection/probing from the declared policy; required
replay identity and credential validation remain mandatory.
Drain the source's deduplicated, nonfatal preference-read warning codes into the
next real attempt's existing usage context before sending. Preparation warnings
must survive until that attempt; no attempt means no fabricated ledger record.
Keep raw storage errors and paths out of the codes. They describe degraded
preferences, not a superseded attempt, auth failure, or quota rejection. Completed tool history is
forwarded intact; opaque reasoning reaches only its originating account and is
degraded on a switch. Fixtures must cover both cases. Local fixtures do not prove provider or remote behavior.

Native model attempts record frozen account/model/policy/attempt identity through
the existing token usage service, including failures and cancellation without
reported counts. Known usage is emitted once per attempt, before retry/tool
settlement; the token subscriber's repeated delivery deduplicates on attempt ID.
Unknown usage must not emit a fabricated zero context-usage event.
The request model stays immutable. Only the typed, provider-reported
`response_model` from the current stream result/error fills the existing
optional ledger field, including failed or cancelled attempts. Metadata does not
satisfy effective-output or usage checks and cannot carry across attempts. Provider usage
captured before a stream error remains attached to the portable error and Core
wrapper. The portable stream fixtures run with
`cargo test -p openbitfun-agent-stream`.

For complete shell constraint checks, use:

```bash
cargo test -p openbitfun-core --no-default-features --features agent-runtime,git --lib complete_shell
cargo test -p openbitfun-core --no-default-features --features agent-runtime,git --lib edit_constraint_guard
cargo test -p openbitfun-core --no-default-features --features agent-runtime,git --lib exec_command::
cargo test -p openbitfun-core --no-default-features --features agent-runtime,git --lib hook_rewrite
```

The ignored `complete_shell_archive_replay` and `complete_shell_normal_sample_replay`
tests take absolute JSONL input/report paths in `OPENBITFUN_SHELL_REPLAY_INPUT` /
`OPENBITFUN_SHELL_REPLAY_OUTPUT` and `OPENBITFUN_SHELL_NORMAL_INPUT` /
`OPENBITFUN_SHELL_NORMAL_OUTPUT`. They only analyze strings; never execute archived
commands. The ignored Bash append integration test requires `OPENBITFUN_SHELL_TEST_BASH`
to name a trusted Bash 4+ executable and uses only isolated synthetic commands.

For automatic/manual context compaction cancellation, preparation, and commit races, use:

Each fixed summary plan has ten total model attempts, shared across transport,
stream aggregation, empty summaries, and tool-call responses. Context overflow
immediately starts a smaller plan with a fresh budget (at most four plans).
Both summary and ordinary model requests use the provider-neutral policy in
`openbitfun-agent-stream::retry` and single-attempt adapter entry points.
Failed compression terminates the turn without replacing context; there is no
locally reconstructed summary fallback. Historical compression payloads remain
readable.

Automatic compression can opt into `ai.enable_context_compression_prefetch`
(default true, omitted from persisted config when true; no frontend setting). The lead is 10,000 tokens. Speculation
starts with a zero-token tail; blocking preparation starts at 10,000 tokens.
`compression_job.rs` owns side-effect-free candidate preparation and request
identity; `compression_lifecycle.rs` owns formal hooks/events and context commit.
Portable publication/claim/cancellation semantics live in
`openbitfun-agent-runtime::compression_prefetch`. Keep a failed speculative slot
until the formal threshold: an already published failure starts fresh blocking
work, but a failure after claiming running work ends the turn. Invalid candidates
are discarded. Never emit speculative product events or install a snapshot tail.
Rebase the candidate against the latest canonical suffix under the context entry
lock, and hold the session mutation permit through formal state side effects,
releasing it before event delivery and post hooks. Do not put provider IO under
either lock. The task is execution-local and cancels on scope exit.

Stable context messages are immutable by ID: changing their content or
compression-relevant semantics requires a new message ID. Token bookkeeping
and timestamps may change without replacing identity. Prefetch admission, final
plan rebasing and canonical snapshot validation compare the entire ordered ID
prefix, not serialized message content, a content hash, or only the last ID.
Keep model/scaffold/tool request identity and atomic tool-boundary checks
independent. New history-editing paths must preserve this identity contract.

```bash
cargo test --locked -p openbitfun-agent-runtime --no-default-features --features agent-runtime --lib compression_prefetch
```

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib compression
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib compaction
```

Edit constraint enforcement is opt-in through `ai.enable_edit_constraint_guard`
(default false, omitted when false). This advanced evaluation setting has no UI
switch. Disabled runtimes skip extraction, model calls, enforcement, provenance
updates and guard telemetry even when old session constraints exist. Persisted
state remains readable and is retained for re-enablement and rollback. Enabling
this setting retains the existing POSIX-only complete shell analysis limitations;
it does not add Windows/PowerShell support. The setting belongs to the host running
the Agent (including peer and detached hosts), not a remote controller. Older hosts
without this setting retain their old behavior; changing a controller setting is
not evidence that an older target disabled enforcement.

For image observation delivery, exercise real pixel bytes, screenshot identity,
and coordinate metadata through the provider wire converters:

```bash
cargo test -p openbitfun-core --no-default-features --features agent-runtime,git,tools-computer-use --lib computer_use_pixels_and_geometry_reach_real_provider_wire
```

For configured limits across replayed tool observations, follow-up requests,
and user attachment admission:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib -- configured_image_limit input_image_count
```

These fixtures use an isolated loopback model and temporary session state. They
do not exercise live providers, SSH, relay, peer, or detached dispatch transports.

## Background result delivery

Portable decisions are owned by `openbitfun-agent-runtime::scheduler::result_delivery`;
this module owns the configured-provider compatibility request and durable
finalization. It never reruns a task. The generic contract and remote limits are
documented in `docs/features/background-result-delivery.md`.

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git,remote-connect --lib background_delivery
```

This filter covers semantic-response validation, legacy job-policy round trips,
run identity, disk completion/checkpoint/recovery, and Weixin result consumption.
The `git` feature supports the existing Core unit-test fixtures. It does not
prove a live model or remote-host execution.

For request TTFT versus effective-output streaming duration:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib model_round_timing_separates_request_ttft_from_output_stream
```

This delayed loopback HTTP fixture separates response headers, metadata and model
output. It does not exercise a real provider or remote host.

For on-demand context composition, compression/fork recovery without display
snapshots, and request-ledger independence:

```bash
cargo test --locked -p openbitfun-core --no-default-features --features agent-runtime,git --lib -- current_context_estimate context_composition account_attempt_ledger_keeps_failed_usage_actual_accounts_and_idempotent_events
```

These local fixtures cover read-only persistence and typed estimates, not live
remote workspace, Peer, relay, or detached transports.
