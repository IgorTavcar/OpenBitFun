# OpenBitFun Agent SDK for TypeScript

This package is a repository-internal vertical slice. It is private, reports
`not_delivered` through the Host handshake, and must not be published or
described as a Preview SDK yet.

The slice validates the intended public object model:

- one application-level `AgentClient` owns one managed native
  `openbitfun-sdk-host` process and one Host connection;
- `client.query()` uses a Host-managed transient Session;
- `client.sessions.create()` creates a durable Session whose Turns reuse the
  same connection, while `client.sessions.resume(id)` attaches it to a later
  Host process;
- `Query` is an ordered async stream with idempotent cancellation, cached final
  `Result`, and explicit close semantics;
- a prompt can be a string or ordered `text` / `local_image` parts; local image
  paths are resolved against the Session workspace and reuse Runtime image
  attachments;
- a terminal `Result` reports aggregate token usage when the provider supplied
  usage for that Turn;
- a Turn may request JSON output with `outputSchema`; its terminal `Result`
  exposes the validated value as `structuredOutput` on success;
- the same stream reports safe Tool lifecycle facts and permission requests;
  `Query.respondPermission()` supports allow once, allow always, or reject;
- protocol and process failures use `SdkError`, including outcome certainty.

Lifecycle cleanup is bounded. The Windows Host contains descendants in a
kill-on-close Job Object, while Unix managed Hosts run in an isolated process
group. A cleanup result whose outcome is unknown makes the connection
unusable and triggers Host reclamation.

Durable Sessions are persisted by the existing Agent Runtime. Closing a
Session or its client unloads it without deleting its history, so a later
client using the same workspace can resume it by ID. Existing OS-level Session
locks reject a second writer while another Host process owns that same Session;
different Sessions remain independent.

It does not start the CLI or the Node/Bun Plugin Host, and it does not implement
another Agent Runtime. The managed native Host adapts this package to the
existing `agent-runtime::sdk` API.

## Recover a native tool turn after Host exit

A durable local Session can resume a text or structured Turn from a journaled tool batch. Recreate the client with the original workspace and model. Check `await client.supportsNativeToolBatchRecovery()` for `Read` and `ExecCommand`. Set `extendedTools: true` for `Write`, `Edit`, `Delete`, `Glob`, `Grep`, `LS`, `GetFileDiff`, `AgentList`, `AgentSpawn`, `AgentFork` and `AgentWait`. Add `structuredOutput: true` when the Turn has an output schema. Every call in the batch must be supported.

A recovered `AgentWait` collects completed siblings from storage. It can resume a direct background child at its own tool checkpoint under the original session, turn and delegation policy. Permissions for resumed children arrive on the parent Query. If a child may already have dispatched a tool, the parent Session reports its exact invocation in `reconciliationRequired`. Pass that identity to the parent Session after verifying the external result. Repeat for each outstanding invocation. This path covers durable, local children with a fixed native model. A spawn interrupted before its receipt was checkpointed, or a wait interrupted while claiming results, also requires reconciliation.

```ts
if (!await client.supportsNativeToolBatchRecovery({ extendedTools: true })) {
  throw new Error("This Host does not advertise native tool batch recovery");
}
const session = await client.sessions.resume(sessionId);
let state = await session.toolRecovery();
while (state?.reconciliationRequired) {
  const call = state.reconciliationRequired;
  const confirmed = await lookupExternalOperation(call); // application-owned lookup
  if (!confirmed) return; // keep the Turn pending
  state = await session.reconcileToolResult(call, confirmed.result, confirmed.isError);
}
if (state) {
  const query = await session.recoverToolTurn(state);
  for await (const event of query) {
    if (event.type === "permission_request") {
      const decision = await askUser(event);
      await query.respondPermission(event.requestId, { decision });
    }
  }
  const result = await query.result(); // result.turnId === state.turnId
}
```

When recovering a structured Turn, pass the recovery state directly to `recoverToolTurn`.
The Host checks the journal against the original Turn's schema and correction budget,
reuses saved tool results, and includes usage observed before the crash. The final
`structuredOutput` is validated with the original schema. An interrupted tool-free
correction has already left the tool checkpoint and cannot be resumed through this API.

The Host checkpoints each result in call order before admitting the next tool. After reopening, it reuses the saved prefix and requires fresh permission for each unstarted call. Once dispatch begins, the application verifies the outcome using the session, turn, round and call IDs before supplying the result. A saved result goes directly back into the original turn. A second Host exit invalidates an older recovery generation. Query and operation IDs belong to the new connection. A live terminal process or PTY handle may also have been lost with the Host.

`toolRecovery()` returns `null` for a settled or new Session. Inconsistent evidence or an unfinished legacy Turn with no dispatch record raises an error. Inspect external effects before proceeding. Other tools, nested or externally managed agents, model-pool children and remote workspaces use their existing host recovery behavior. With older Hosts that lack discovery, the capability query returns `false`. Existing direct calls retain their previous behavior. Transport and initialization failures remain errors.

## Repository usage

Build the private SDK and `openbitfun-sdk-host`, then stage that already-built Host
into the local package. This does not install OpenBitFun or publish anything:

```bash
cargo build -p openbitfun-sdk-host-app
pnpm --dir sdk/typescript build
pnpm --dir sdk/typescript stage:host -- ../../target/debug/openbitfun-sdk-host.exe
```

Use `openbitfun-sdk-host` without `.exe` on macOS and Linux. The staging command
copies only the current platform's executable into the package build under
`dist/sdk/typescript/native/<platform>-<arch>/`.

The trusted application then supplies one process-lifetime model configuration;
the SDK finds and manages the staged native Host automatically:

```typescript
import { AgentClient } from "@openbitfun/agent-sdk";

const apiKey = await trustedSecretStore.read("openai");
await using client = await AgentClient.start({
  cwd: process.cwd(),
  model: {
    provider: "openai",
    model: "gpt-5.4",
    apiKey,
    baseUrl: "https://api.openai.com/v1",
  },
});

await using query = await client.query({
  prompt: [
    { type: "text", text: "Explain this screenshot in repository context" },
    { type: "local_image", path: "screenshots/failure.png" },
  ],
});
for await (const item of query) {
  switch (item.type) {
    case "assistant_text_delta":
      process.stdout.write(item.text);
      break;
    case "tool_event":
      console.log(item.toolName, item.status);
      break;
    case "permission_request":
      await query.respondPermission(item.requestId, { decision: "allow_once" });
      break;
  }
}
const result = await query.result();
console.log(result.usage?.totalTokens);
```

Structured output is scoped to one Query or Session Turn:

```typescript
const result = await (
  await client.query({
    prompt: "Summarize the repository",
    outputSchema: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    },
  })
).result();

console.log(result.structuredOutput);
```

The Host compiles the supplied object schema before starting a Query and maps
it to the selected OpenAI Chat, OpenAI Responses, Anthropic, or Gemini
protocol. Internal references are supported and external file or network
retrieval is disabled. The product
runtime validates the final answer before persisting success. The Host also
checks the authoritative settled text before returning `structuredOutput`.
Earlier protocol-v6 Hosts may only parse JSON. Check
`await client.getStructuredOutputCapabilities()` for `schemaValidation` and
`outputCorrections` when connecting to independently upgraded Hosts.

On `query` and `startTurn`, set `maxOutputRetries: 1` alongside `outputSchema`
to allow one correction. The default is zero. A correction stays in the same
Turn, uses the preceding answer and tool results, and cannot execute tools.
The terminal result includes usage reported across attempts. Exhaustion yields
a failed result and cancellation stops correction. The SDK checks Host support
before submitting a request with a positive correction budget.

`local_image` accepts local PNG, JPEG, GIF, and WebP paths. Image bytes and
remote URLs are intentionally outside this local Host protocol.

Use an explicit Session when the application needs continuity across client or
Host restarts. Here `options` is the same trusted `AgentClientOptions` value
shown above:

```typescript
const firstClient = await AgentClient.start(options);
const session = await firstClient.sessions.create({ sessionName: "review" });
const sessionId = session.id;
await (await session.startTurn({ prompt: "Inspect the current changes" })).result();
await firstClient.close(); // unloads the Session and exits its managed Host

const nextClient = await AgentClient.start(options);
const resumed = await nextClient.sessions.resume(sessionId);
await (await resumed.startTurn({ prompt: "Now summarize the risks" })).result();
await nextClient.close();
```

An explicit absolute `hostPath` remains available as a development override.
The SDK never searches `PATH` or an environment variable for the Host.

This repository-local package is private and unpublished. Node 24.14.1 is
locally verified for this slice. Bun uses the same ESM build but remains a
release-verification target when a Bun runner is available; neither runtime is
a bundled executable or a final minimum-version policy. `pnpm --dir sdk/typescript pack`
can produce a local tarball containing the staged Host. An application installs
that tarball as an ordinary dependency; it does not install OpenBitFun or a CLI
separately. This PR does not publish the package. A future registry release
still needs platform packages, signing, and release verification.

Browser and mobile runtimes cannot launch the local native Host. Custom
functions, general user-input callbacks, Python support, platform package
publication, signing, and downloads
remain deferred.

## Development

```bash
pnpm --dir sdk/typescript test
pnpm --dir sdk/typescript type-check
pnpm --dir sdk/typescript smoke:node
pnpm --dir sdk/typescript smoke:bun
pnpm --dir sdk/typescript smoke:consumer
```

After building the SDK and staging the native Host, `smoke:node` runs it with
an isolated data directory and a local scripted model. It checks a text query
from an empty workspace, approves a real file read, and checks that the next
model request contains the file's random contents and the matching tool call ID.
It then starts a fresh Host and resumes the persisted session.

To exercise the same session from an in-process Rust consumer, run the following
from the repository root after building the TypeScript SDK (POSIX shell).

```sh
cargo build --locked -p openbitfun-sdk-host-app --bin openbitfun-sdk-host -p openbitfun-core --example embedded_session
pnpm --dir sdk/typescript stage:host ../../target/debug/openbitfun-sdk-host
OPENBITFUN_SMOKE_RUST_CONSUMER="$PWD/target/debug/examples/embedded_session" pnpm --dir sdk/typescript smoke:node
```

In the approved-read case the Rust process first verifies that the live Host
owns the writer. After the Host exits, a fresh Rust process restores that
session, verifies its saved tool result, and approves a second file read through
the Rust SDK. The fixture checks the new random contents in the next request.

The internal TypeScript wire bindings are generated from the Rust SDK Host
protocol with `ts-rs`. Runtime validators are generated from those same
bindings, while only JSON-RPC envelope and cross-field semantic checks remain
hand-written. The generated sources are deliberately not the public API and
are not checked in.

If the Host cannot persist the result of a journaled native tool call, the Query fails with `error.code === "action_required"`, `error.outcomeCertainty === "unknown"` and `error.retryable === false`. After restoring storage access, reopen the session and reconcile the external result before resuming the turn. The [cross-SDK parity test](../rust/README.md#check-compatibility-with-the-product-sdk-host) exercises this path and cancellation during approval.

Run `pnpm --dir sdk/typescript smoke:recovery` to exercise native process exits with the staged Host. The approved-before-dispatch fixture holds the journal write back until the original Host exits. The read fixture uses file access timestamps on an atime-enabled temporary volume.
