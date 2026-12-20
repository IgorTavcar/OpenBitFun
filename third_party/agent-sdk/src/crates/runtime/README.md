# OpenBitFun Agent Runtime

Embed an agent in a Rust application with `obf-agent-runtime`. The default features include model access, tool registration, approvals, and persistent local sessions.

```toml
[dependencies]
obf-agent-runtime = "0.1"
```

Use `Agent::open(workspace, data_root, model)` with the built-in workspace reader. To register a custom tool, pass it to `AgentBuilder` before opening the agent. The workspace must be an existing directory and the data root must be an absolute path.

```rust
use obf_agent_runtime::{AgentBuilder, AIConfig, Session, Tool};
use std::path::Path;

async fn open_session(
    workspace: &Path,
    data_root: &Path,
    model: AIConfig,
    tool: Tool,
    saved_id: Option<&str>,
) -> Result<Session, Box<dyn std::error::Error>> {
    let agent = AgentBuilder::new(model).tool(tool)?.open(workspace, data_root)?;
    match saved_id {
        Some(id) => Ok(agent.restore_session(id).await?),
        None => Ok(agent.create_session("Support").await?),
    }
}
```

Save `session.id()` and drop the session before reopening it. Use the same workspace and data root, and register the tools the session needs. The [Rust SDK guide](https://github.com/OpenBitFun-AI/OpenBitFun-SDK/blob/main/sdk/rust/README.md) covers tool definitions, approvals, and running a turn.

To supply your own model, set `default-features = false` on `obf-agent-runtime` and use `AgentBuilder::from_provider(model)`. This configuration includes tool approvals and local recovery. For a port-backed host, start with `obf_agent_runtime::host::AgentRuntimeBuilder`.
