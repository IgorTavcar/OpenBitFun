//! Provider-neutral stream events and tool argument assembly.
mod completion;
pub mod retry;
#[cfg(feature = "stream-assembly")]
pub mod tool_call_accumulator;
mod unified;

pub use completion::{ToolArgumentRepairKind, ToolCallCompletion};
pub use unified::{
    ModelResponseReplayCapture, UnifiedResponse, UnifiedTokenUsage, UnifiedToolCall,
};
