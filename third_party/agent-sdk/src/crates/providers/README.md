# OpenBitFun Agent Providers

`AIClient` implements the model traits from `obf-agent-core` for the built-in model transports. It handles provider request conversion, HTTP and WebSocket connections, TLS, proxy selection, streaming responses and model discovery.

Applications get this package through the default features of `obf-agent-runtime`. To use the client independently, construct `AIClient::new(config)` with an `AIConfig`. Optional features include `vision-input`, `image-generation` and `local-tokenizer`.
