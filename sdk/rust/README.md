# OpenBitFun in-process Rust SDK

Add `obf-agent-runtime` to build an agent with a built-in model, register tools, approve calls, and reopen local sessions. Applications import the SDK as `obf_agent_runtime`.

```toml
[dependencies]
obf-agent-runtime = "0.1"
```

For an application that supplies its own model, use the following dependency instead. Implement `ModelProvider` and call `AgentBuilder::from_provider(model)`. Tool execution, approvals, typed output and local recovery work in both configurations.

```toml
[dependencies]
obf-agent-runtime = { version = "0.1", default-features = false }
```

## Embedded source in the product checkout

Cargo resolves all three SDK crates from `third_party/agent-sdk/src/crates/`. The upstream Git commit is recorded in `third_party/agent-sdk/SDK_REVISION`. Product commit `19b998f67` imports the source baseline. The nested workspace contains the three library crates and their tests. The product SDK Host stays in `src/apps/sdk-host`.

During the observation period, change shared runtime, provider or contract behavior in the embedded source. Keep product-specific behavior in the product crates. In particular, the compatibility modules in `execution/agent-runtime` and `services/services-core` preserve feature combinations used by discovery, migrations and local utilities. The settings-only native hook and skill parsing paths are also worth reviewing for changes when evaluating a registry cutover.

From the product checkout, inspect the commits that touched shared source and the cumulative patch separately.

```sh
git log --oneline 19b998f67..HEAD -- third_party/agent-sdk
git diff 19b998f67..HEAD -- third_party/agent-sdk
pnpm run check:core-boundaries
cargo test --locked --manifest-path third_party/agent-sdk/Cargo.toml --workspace --all-features
```

For changes to the product adapters, use `git log 19b998f67..HEAD -- src/crates/execution/agent-runtime src/crates/execution/tool-contracts src/crates/contracts/runtime-ports src/crates/services/services-core`. Exclude the initial integration commit from the change count. Review later adapter commits alongside the shared-source changes after one to two weeks. A registry cutover also needs a published interface for the SDK leaf modules compiled by file path in lightweight product builds. Verify those consumers and the Host compatibility checks below against the candidate release.

## Crate and feature boundaries

| Consumer | Entry point | What it provides |
| --- | --- | --- |
| Embedded application | `obf_agent_runtime::{Agent, AgentBuilder, Session, Tool}` | The default `providers` feature enables `Agent::open` and `AgentBuilder::new` with an `AIConfig`. |
| Model implementation | `obf_agent_core::{ModelProvider, ModelStream, Message, ToolDefinition}` | Provider-neutral types shared by the runtime and transports. The runtime also re-exports them for application code (`Message` as `ModelMessage`). |
| Built-in model client | `obf_agent_providers::AIClient` | HTTP and WebSocket transports, request conversion and streamed responses. |
| Custom runtime host | `obf_agent_runtime::host::AgentRuntimeBuilder` | Preview API for host-supplied submission, service and event ports. The [runnable host](../../third_party/agent-sdk/src/crates/runtime/examples/sdk_minimal.rs) uses the published interface. |

The SDK owns turn sequencing, tool admission and local session recovery. Hosts supply their own tool catalogs, platform integrations, hooks and routing policy. The lower-level modules under `host` expose the preview contracts for these integrations. The product workspace member `openbitfun-sdk-host-app` adapts the Rust API to the TypeScript wire protocol.

For older source dependencies, replace the `openbitfun-agent` package name with `obf-agent-runtime`. The `in-process` feature remains an alias for built-in providers. Host imports previously under `openbitfun_agent_runtime::sdk` now use `obf_agent_runtime::host`.

### Turn control and structured results

Use `session.start_turn(prompt, token).await` for an interactive turn. The
returned `TurnHandle` has its session and turn IDs before the first event is
consumed. Turns on the same session execute serially. A handle can refer to
a turn still waiting for admission. Cancelling it there can return
`TurnOutcome::Cancelled` before a turn record is created.

```rust
use obf_agent_runtime::TurnEvent;

let mut turn = session.start_turn(prompt, cancel).await;
while let Some(event) = turn.next_event().await {
    match event {
        TurnEvent::TextDelta { text, .. } => ui.append_answer(&text),
        TurnEvent::ThinkingDelta { kind, text, .. } => ui.append_thinking(kind, &text),
        TurnEvent::PermissionRequested(_) | TurnEvent::Lagged { .. } => {
            // Buffered notifications may refer to requests already answered.
            for request in turn.pending_permissions().await {
                let decision = ui.ask(&request).await?;
                turn.reply(&request.request_id, decision).await?;
            }
        }
        _ => {}
    }
}
let result = turn.wait().await;
```

The event stream orders model output, tool activity and permission decisions
within this execution. Thinking deltas and end markers retain the provider's
optional reasoning kind (summary, reasoning, or unspecified). Model events
carry their round and attempt. Tool argument chunks are display data: append
deltas and replace the buffer on `is_snapshot`. Use the registered permission
request to review the actual validated invocation.

`ToolStarted` follows the durable dispatch marker. Application callbacks can
call `ToolContext::report_progress(message)`. `ToolFinished` reports completion,
failure, rejection, cancellation, a skipped call, an unknown outcome, or a previously recorded
result. Recovery uses `session.start_tool_recovery(turn_id, token).await` with
the original turn ID and a fresh event stream. Reusing a recorded result emits
no new start. Verify an unknown external effect before reconciling it.

A bounded receiver reports missed events with `Lagged`. After refreshing
pending approvals, buffered request notifications may already be stale. If an
application also runs an Agent-wide handler, only the first valid reply wins.
The stream drains and closes on worker exit. `wait()` yields the authoritative
turn result even if the caller missed events. Directly waiting on a turn that
may need permission requires a separate approval handler.

`cancel()` requests cancellation. Dropping the handle or its pending `wait()`
does the same. The worker retains the session writer while cleaning up and
checkpointing. For callers that only need the result, `run`, `run_turn`, and
`recover_tool_turn` use the same worker without allocating an event receiver.

### Request a typed final answer

Choose the output type for each turn. Derive `schemars::JsonSchema` and
`serde::Deserialize` on the result type and its nested types.

```rust
#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct ReviewReport {
    summary: String,
    findings: Vec<String>,
}

let result = session.run_typed::<ReviewReport>("Summarize your review", cancel).await;
if let TurnOutcome::Completed(report) = result.outcome {
    println!("{} ({} findings)", report.summary, report.findings.len());
}
```

Use `start_typed_turn::<ReviewReport>(prompt, cancel)` to stream text, reasoning,
tool and approval events while the turn runs. Answer pending approvals as for
`start_turn`. Its `TurnHandle<ReviewReport>::wait()` yields the authoritative
result even if the receiver lags. Each model round receives the output schema. Ordinary rounds retain their available tools. Validation uses the final answer from a complete round.
The next ordinary turn requests plain text.

Before admission the SDK compiles the schema with external retrieval disabled.
Local definitions and references are supported. Custom model transports opt in
by returning a `StructuredOutputProvider` from
`ModelProvider::structured_output_with_tools()`. Built-in transports that carry
schemas forward them through the request context. The upstream model must
accept the schema together with tools. For example, strict endpoints may
require closed objects and required properties. The SDK propagates endpoint
errors.

The SDK checks JSON syntax, JSON Schema constraints, and Serde decoding before
persisting a successful turn. By default an invalid answer settles as a failed turn and retains reported usage. Match `error.downcast_ref::<StructuredOutputError>()`
inside `TurnOutcome::Failed(error)` for schema compilation, unsupported
transport, recovery mismatch, interrupted stream, JSON, schema validation or
deserialization errors. A failed persistence operation can still yield
`OutcomeUnknown`. To allow correction, pass `TypedTurnOptions { max_output_retries: 1 }` as the
third argument to `run_typed_with_options::<T>` or
`start_typed_turn_with_options::<T>`. The default is zero. Each correction
receives the preceding answer, validation error, and existing history in the
same turn. It advertises zero tools and rejects unsolicited calls before
dispatch. Reported usage accumulates across attempts. An interrupted stream,
cancellation or storage error ends the turn. Typed tool recovery restores the
original budget from the batch journal (older journals default to zero).

## Build the independent consumer

From the product checkout, run the following with Rust/Cargo, Node.js and Python 3.11+ (or Python 3.9+ with `tomli`). The temporary volume must record file access times so that the smoke test can distinguish a real read from a denied read.

```sh
work=$(mktemp -d)
python3 sdk/rust/verify.py "$work/rehearsal" --registry
```

The registry rehearsal packages the exported dependency closure with Cargo, stages the archives in a private local registry, then installs `obf-agent-runtime` by exact version with default features into a new application. It checks the resolved source of every SDK dependency. Third-party dependencies use the configured Cargo registry. Omit `--registry` to exercise the path-dependency installation.

The rehearsal creates an exported workspace and two independent consumer projects, `consumer/` and `custom-consumer/`, and builds them in a new `target/`. The second consumer turns off default features, checks its resolved dependencies, runs tools and restores sessions with an injected model, and runs the native Host example. Each workspace has its own manifest and lockfile. Use `--offline` when the Cargo registry cache contains the locked dependencies for all target platforms. The rehearsal keeps these workspaces for inspection. The model fixture uses a local HTTP SSE endpoint and needs no API key.

On macOS the consumer build and smoke run under a sandbox that denies access to the original checkout. The smoke process has an empty executable search path and can reach only loopback addresses under that sandbox. On other systems the script checks the Cargo graph and builds in a clean target directory. To verify physical isolation there, copy the exported workspace and consumer projects to a machine or container with the checkout unmounted, then build and run the consumer there.

The fixture checks the tool call ID and random file contents in the second model request. It reopens the session in a fresh process and checks that the model receives the saved result without reading the file again. Separate processes test rejection and cancellation before approval. The approved read serves as a positive control for the filesystem access-time checks. A second fixture registers a ticket tool, inspects its approval arguments, and counts writes to a local log. It verifies one write on approval, zero on invalid input, rejection or cancellation, and zero additional writes when a fresh process resumes the saved session. An injected model also exercises the text shortcut, model failure, and a failed session checkpoint.

## Use the crate in another project

From the product checkout, `python3 sdk/rust/export.py /path/to/new/OpenBitFun-SDK` exports the SDK alone. A sibling Rust project can depend on that workspace directly.

```toml
[dependencies]
obf-agent-runtime = { path = "../OpenBitFun-SDK/src/crates/runtime" }
```

1. Call `Agent::open(workspace, data_root, model)` and `create_session(name)`. Persist the returned session ID.
2. Subscribe to `agent.subscribe_permissions()` before driving `session.run(prompt, cancellation_token)`. While the turn is running, match each approval to its session and tool call and use `agent.reply(request_id, reply)`. Model events are available through `session.subscribe_events()`.
3. Drop the session to release its writer. A fresh process can call `restore_session(id)` with the same workspace and data root. A second writer receives `SessionWriteLockError::InUse` while the original writer is active.

Use `AgentBuilder::new(model)` to supply instructions and register application tools alongside the workspace-bound `Read` tool. A tool takes a Serde-deserializable struct deriving `schemars::JsonSchema` (1.x) and returns a serializable value. Use `#[serde(deny_unknown_fields)]` when additional arguments should be rejected. The SDK derives the advertised schema from the input type, deserializes each call, then sends the tool name and original arguments through the permission mailbox. The callback runs after a one-time approval for that call. Its context contains the local workspace, session ID, turn ID, model-round ID, call ID, and cancellation token. Applications own authorization inside their integrations and idempotency of external writes.

```rust
#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct TicketArgs {
    ticket: String,
}

let tool = Tool::new("lookup_ticket", "Look up a support ticket",
    move |args: TicketArgs, _ctx| {
        let tickets = tickets.clone();
        async move { tickets.lookup(args.ticket).await }
    })?;
let agent = AgentBuilder::new(model)
    .instructions("Answer support questions using the ticket system.")
    .tool(tool)?
    .open(workspace, data_root)?;
```

Applications can implement `ModelProvider` and use `AgentBuilder::from_provider` to provide one streaming model attempt at a time. Recreate the builder with the desired instructions, model, and callbacks when reopening a session in a new process.

`session.run_turn(prompt, token)` returns a `TurnResult` with the session and turn IDs, the sum of reported round usage (absent when no usage was reported), and a `TurnOutcome`. A completed turn carries text. Cancellation stops further work and may follow previously completed effects. A failed turn carries its error. An unknown outcome requires checking the saved session and any external effects before retrying. `session.run` remains the text-returning shortcut.

The [runnable consumer](smoke/main.rs) includes approval handling and both model paths. Desktop and CLI supply their product tool catalogs, routing, hooks and context-management policies through their existing assembly. Stored sessions with a remote execution target require the owning host.

## Recover an interrupted tool call

After an embedded process exits, reopen the session with the original model and application tools and call `session.tool_recovery().await?`. If it returns `Some(recovery)`, keep the original turn ID. The session holds its writer lease while the application inspects and settles the interruption.

| Recovery state | Application action |
| --- | --- |
| `reconciliation_required` contains a call | Look up the operation in the external system using its session, turn, round, and tool-call IDs. Supply the confirmed result with `session.reconcile_tool_result(&call, value, is_error).await?`. Leave the turn pending if the external outcome is unknown. |
| Calls in `awaiting_approval` | Subscribe to permissions before driving recovery. Each outstanding valid call gets a new one-time approval request, even if the prior process received approval just before it exited. |
| All tool results recorded | Continue the original turn. The model receives the recorded results in call order. |

Drive `session.recover_tool_turn(&recovery.turn_id, token)` alongside the permission handler as for a new turn. It returns the original turn ID, checkpointed usage plus newly reported usage, and a typed outcome. An outstanding ambiguous call returns `TurnOutcome::OutcomeUnknown` before any callback or model request. Repeating a matching reconciliation while the round is pending is safe. Starting a fresh turn is blocked until settlement.

For a typed turn, use `session.start_typed_tool_recovery::<ReviewReport>(&recovery.turn_id, token).await`, answer any pending approvals, then call `wait()`. The SDK compares the generated schema with the original JSON Schema stored in the tool journal before continuing the batch. A different schema or a text recovery request returns `StructuredOutputError::RecoveryMismatch` and leaves the batch pending. Applications reopening a session must supply a type with the same schema and compatible deserialization behavior. Text batches retain their original journal format. Typed batches require a reader that understands journal version 2.

The SDK records dispatch before entering the callback, so an interruption in that small interval also requires reconciliation. Store the invocation identity with each external write, or pass it as the external system’s idempotency key. The originating application owns that lookup. This recovery path covers process exit during a checkpointed tool batch. Missing, inconsistent, or incompatible evidence produces a restore error. Use a product Host with the embedded recovery guard when sharing a data root. It defers opening the session until the originating application settles the turn.

## Check compatibility with the product SDK Host

After building the TypeScript SDK, run these commands in the product checkout with the consumer built above.

```sh
cargo build --locked -p openbitfun-sdk-host-app --bin openbitfun-sdk-host
node sdk/rust/smoke/run.mjs "$work/rehearsal/target/debug/export-consumer" target/debug/openbitfun-sdk-host
pnpm --dir sdk/typescript stage:host ../../target/debug/openbitfun-sdk-host
OPENBITFUN_SMOKE_RUST_CONSUMER="$work/rehearsal/target/debug/export-consumer" pnpm --dir sdk/typescript smoke:node
pnpm --dir sdk/typescript smoke:parity "$work/rehearsal/target/debug/export-consumer"
```

The crash fixtures reopen interrupted embedded sessions in a separate process, count external writes and approval requests, and check product Host access before and after settlement. The TypeScript smoke also checks a live writer conflict and transfers a completed Host session to the independent consumer for a second approved read.

The parity test runs the same scripted model against independent Rust consumer and product Host processes. It cancels a pending approval, then exercises a separate turn where the ticket write succeeds and the tool result cannot be saved. It checks the SDK outcome, persisted turn, model requests, and external ticket count before and after reopening.

The same parity test drops an SSE connection after the caller observes a text prefix. Both SDKs continue from that prefix and preserve it in the reopened transcript. Within one model round, a repeated tool-call ID yields one execution. Two distinct IDs with identical arguments yield two executions. The test checks provider-reported usage across both model requests.

Structured-output parity cases send the same JSON Schema and model responses to both SDKs. They check durable outcomes, usage, bounded correction, cancellation and truncation, and verify that a correction cannot repeat a tool side effect.
