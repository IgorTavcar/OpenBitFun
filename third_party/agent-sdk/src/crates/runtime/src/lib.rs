#![cfg_attr(feature = "providers", doc = include_str!("../README.md"))]
//! With a custom model, use `AgentBuilder::from_provider`.

mod engine;
mod local;
mod pipeline;
mod read_file;
mod services;
mod stream;
mod tool_contracts;

pub mod host;

#[doc(hidden)]
pub mod records;

mod agent;
mod embedding;
#[doc(hidden)]
pub mod recovery;
mod storage;
mod structured_output;
pub use structured_output::StructuredOutputError;
mod tool_batch;
mod turn_handle;
pub use crate::engine::dialog_turn::TurnTokenUsage;
pub use crate::engine::permission::PermissionWaitOutcome;
pub use agent::{Agent, AgentBuilder, Session, TurnOutcome, TurnResult, TypedTurnOptions};
pub use embedding::{Tool, ToolContext};
pub use obf_agent_core::ports::{PermissionReply, PermissionRequest, PermissionRequestEvent};
pub use obf_agent_core::types::ReasoningContentKind;
pub use obf_agent_core::{Message as ModelMessage, ToolDefinition, UnifiedResponse};
pub use obf_agent_core::{ModelProvider, ModelStream, StructuredOutputProvider};
#[cfg(feature = "providers")]
pub use obf_agent_providers::AIConfig;
pub use tokio_util::sync::CancellationToken;
pub use turn_handle::{ModelAttemptId, ToolInvocation, ToolOutcome, TurnEvent, TurnHandle};

#[doc(hidden)]
pub mod permissions;

pub use crate::local::session::SessionWriteLockError;

pub use recovery::{InterruptedCall, ToolRecovery};
