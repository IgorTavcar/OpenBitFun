# OpenBitFun Agent Core

Implement `ModelProvider` to stream one model attempt. Return `ModelStream` with provider-neutral `UnifiedResponse` deltas. Models that accept an output schema alongside tools can also implement `StructuredOutputProvider`.

The runtime re-exports these types for application developers. Independent adapters can depend directly on `obf-agent-core`. The `host` feature enables the native execution and service port contracts. The `ts` feature derives TypeScript wire types.

Adapters that assemble streamed tool arguments can opt into `stream-assembly` to use the shared incremental parser.
