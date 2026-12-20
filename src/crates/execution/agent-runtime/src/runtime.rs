//! Port-backed SDK surface used by product assembly.

pub use obf_agent_runtime::host::{
    attach_session_event_cursor, AgentEventStream, AgentRunHandle, AgentRunRequest, AgentRuntime,
    AgentRuntimeBuilder, AgentSessionRestorePort, AgentSessionRestoreRequest,
    AgentSessionRestoreResult, RuntimeAgentRegistry, RuntimeAgentRegistryQuery, RuntimeBuildError,
    RuntimeError, RuntimeToolRegistry, SessionEventBackfill, SessionEventCursor,
    SessionEventJournal, SessionEventProjectionSnapshot, SessionEventProjectionStore,
    SessionInteractionSnapshot, SessionSelector, StoredSessionEvents, RUNTIME_EVENT_CURSOR_KEY,
    RUNTIME_EVENT_STREAM_ID_KEY,
};
