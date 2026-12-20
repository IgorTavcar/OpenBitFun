# AI Adapters Agent Guide

Scope: this guide applies to `src/crates/adapters/ai-adapters`.

`openbitfun-ai-adapters` owns provider-specific request/response mapping, stream
protocol parsing and provider/model selection independent of core config IO.
config IO. Keep provider quirks here, then convert stream chunks into the
provider-neutral contracts owned by `openbitfun-agent-stream`.

## Guardrails

- OpenAI Responses and Codex ChatGPT flat tool schemas are adapter
  serialization behavior. Keep core/tool manifests provider-neutral.
- `cached_content_token_count` means cache reads/hits. Keep
  `cache_creation_token_count` separate, and preserve provider-specific mappings
  such as DeepSeek prompt-cache hits and Gemini's current lack of creation
  count.
- Anthropic Messages requests carry block-level `cache_control` breakpoints
  (system head, last two messages); without them Anthropic does not cache at
  all. Keep the custom-body top-level `cache_control` override (object or
  `null`) and the "leave existing markers alone" rule; see
  `docs/architecture/model-request-cache-reuse.md`.
- Do not change shared stream or usage semantics without updating the focused
  adapter tests and downstream usage expectations.
- OpenAI Chat Completions streams request `stream_options.include_usage` by
  default, preserving explicit custom-body `false`/`null` overrides. Only an
  HTTP error explicitly rejecting `include_usage` or `stream_options` may
  trigger one compatibility resend without the rejected option. Use the error
  body as evidence across 4xx/5xx statuses, not just 400/422; preserve dedicated
  authentication and rate-limit handling. Keep other
  request content, authorization checks, and attempt traces intact. Never
  replay an accepted stream to recover usage, or invent usage when the
  provider omits it. This negotiation is per call, with no persisted provider
  capability assumption. Focused check:
  `cargo test --locked -p openbitfun-ai-adapters --lib providers::openai::chat::tests`.
- Do not move provider-neutral stream DTOs, replay policy, or tool-call
  accumulation ownership back into this crate.
- Project images on the outgoing message copy at the shared AIClient send
  boundary, including single-attempt Responses calls. Vision requests replay
  user and tool images. Bound ordinary images to 2,000 px on the long edge and
  5 MiB of base64. Preserve the coordinate grid of interactive screenshots.
  Above 25 MiB of inline images, omit the oldest until at most 15 MiB remain.
  Apply the selected model's optional image count limit to the resulting copy.
  Preserve tool-result identities, opaque tool text and durable attachments.
  A gateway HTTP 413 stops retries of the same body. An explicit model context
  error keeps its token-overflow classification.
  Verify with `cargo test --locked --manifest-path third_party/agent-sdk/Cargo.toml -p obf-agent-providers --features vision-input --lib -- client::image_budget vision_tokens oversized_http_body`.
- Normalize explicitly reported response models into the typed stream
  `response_model` observation. Responses/Codex lifecycle metadata is emitted
  before an associated error, and Chat Completions model identifiers remain
  separate from the configured request model. Never infer an observation from
  URLs, model selection or error text. Inline-think buffering must not hide it,
  and metadata alone must not satisfy TTFT or become effective output.

- Request affinity comes from `ModelRequestContext` on each call, never from a
  random ID on a cached client. Standalone OpenCode calls without runtime context
  still require `x-opencode-session`: generate one opaque identity per logical
  call and reuse it across all retries, including aggregate stream retries.
  Only the matching provider origin receives it.

- Public Zen free-model compatibility lives in `providers::opencode`, compared
  with [pi-opencode-zen](https://github.com/ZhiAo1120/pi-opencode-zen) on 2026-10-19.
  Apply the matching session/session-id headers and compatibility user agent
  after custom-header merging; exclude the legacy `x-opencode-request` header
  on this route, including custom-header spellings. Session IDs retain runtime
  conversation affinity and match the provider's decrementing-time layout.
  Preserve explicit API-key authentication, and use Zen's public key only when
  no key/custom auth is set. Go, including its free-named models, retains its
  paid route and ordinary client identity.
  Known free models require streaming and lowercase `bash`/`read` definitions;
  translate actual tools, history, named choices, and returned names at the
  adapter boundary. Missing tools are advertised as unavailable compatibility
  placeholders and any attempted call fails explicitly as `InvalidRequest`.
  Only the documented public Zen endpoints receive this policy.

  The ignored `providers::opencode::tests::live_mimo_public_connection` test
  sends a synthetic prompt and the settings connection probe over real network
  transport. Run it explicitly with `-- --ignored --nocapture`; set
  `OPENBITFUN_LIVE_OPENCODE_PROXY` only for an explicit proxy, or
  `OPENBITFUN_LIVE_OPENCODE_CONFIG` to verify an explicitly selected local
  application config's public MiMo model and proxy. The latter requires the
  selected model to have API-key auth with literal `public`; it never resolves
  OAuth or prints credentials. This proves the tested network at that time,
  not continuous availability or any remote-host scenario.

- Factory clients may also carry a host-owned `ModelRequestAuthorization` check.
  Run it after the existing transport queue and before each HTTP attempt, for
  every protocol. Adapters do not read product configuration themselves. Local
  configuration/key revocation is `InvalidRequest` without provider/status and
  must not trigger provider cooldown or failover. Verify queue-time revocation
  and revalidation before transport retries with the SSE command below.
- Model transport allows 30 seconds for connection setup, including proxy
  CONNECT and TLS. A 10-second cap rejected measured working proxy handshakes
  before any model HTTP request was sent. Keep the per-call TTFT budget around
  the complete send; a shorter configured TTFT must still cancel connection
  setup instead of waiting for this transport ceiling.

## Verification

OpenCode API-key discovery uses `https://models.opencode.ai/api.json` with a
one-hour public-only memory cache and no account headers. Preserve per-model
Chat Completions, Responses, and Messages routes and unknown manual IDs.

HTTP proxy policy (legacy disabled settings stay direct; Windows bypass rules
retain wildcard and `<local>` semantics):

```bash
cargo test --locked -p openbitfun-ai-adapters --lib client::http::tests
```

Router HTTP serialization, classifier parsing, authentication, and failures:

```bash
cargo test --locked -p openbitfun-ai-adapters --lib round_router
```

`round_router` owns the OpenAI-compatible wire protocol and returns classifier
facts. Core retains thresholds, model-slot selection, context lifecycle, traces,
and fallback; the adapter must not depend on Core config or Agent sessions.

The explicit `OpenAiRouterExtension` profile reads classifier probabilities from
`router.probabilities.simple_type`, validates them against the content prediction,
and sends only the supported non-streaming classification request. Legacy
`OpenAiLogprobs` requests remain unchanged. Loopback extension services connect
directly; other endpoints retain the configured proxy policy.

For an opt-in live classifier check, set `ROUTER_EXTENSION_TEST_URL`,
`ROUTER_EXTENSION_TEST_MODEL`, and `ROUTER_EXTENSION_TEST_SYSTEM_PROMPT` (the path
to the complete classifier system prompt), then run:

```bash
cargo test --locked -p openbitfun-ai-adapters --lib live_router_extension_profile_returns_real_classifier_usage -- --ignored
```

The normal fixtures exercise loopback HTTP and proxy behavior, not a deployed
provider, SSH, Peer Device Mode, relay, or detached dispatch.

Local Router token counting (optional `local-tokenizer`, no model downloads):

```bash
cargo test --locked -p openbitfun-ai-adapters --features local-tokenizer --lib local_tokenizer
```

```bash
cargo test -p openbitfun-agent-stream
cargo test -p openbitfun-ai-adapters
cargo test --locked -p openbitfun-ai-adapters --lib client::healthcheck::tests
cargo test --locked -p openbitfun-ai-adapters --lib providers::anthropic::request::tests
cargo test -p openbitfun-ai-adapters --lib opencode_catalog
cargo test --locked -p openbitfun-ai-adapters --lib providers::opencode::tests
cargo test -p openbitfun-ai-adapters --lib models_dev::tests
cargo test -p openbitfun-ai-adapters --features image-generation --lib client::image_generation::tests
cargo test --locked -p openbitfun-ai-adapters --lib client::sse::tests::
cargo test -p openbitfun-ai-adapters --lib providers::shared::tests
```

If stream behavior affects core integration, also run the relevant tests in
`src/crates/assembly/core/tests`.

## Magpie gateway discovery

Magpie discovery is identity plus catalog IO only, never inference or credential
file discovery. Preserve gateway-prefixed URLs, bounded reads, redirect refusal,
and distinct offline/authentication/catalog states. Hosts supply proxy settings.
Loopback discovery and model requests connect directly on the inference host;
remote URLs retain configured proxy policy. Match the effective request URL,
including custom overrides, and do not follow redirects with a direct client.
Verify with `cargo test --locked -p openbitfun-ai-adapters --lib magpie::tests`
and `cargo test --locked -p openbitfun-ai-adapters --lib client::http::tests`.
The ignored `magpie::tests::live_local_gateway_catalog` reads only the default
loopback gateway, without inference. Set `OPENBITFUN_LIVE_MAGPIE_PROXY` to verify
discovery while an explicit outbound proxy is configured. It proves local catalog access, not remote
transport or model generation.
