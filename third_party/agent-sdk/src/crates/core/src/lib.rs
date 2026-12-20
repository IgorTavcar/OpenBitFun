//! Model and host contracts shared by embedders and provider implementations.
pub mod events;
pub mod model;
pub mod permissions;
pub mod ports;
pub mod stream;
pub mod types;

pub use model::{ModelProvider, ModelStream, StructuredOutputProvider};
pub use stream::{UnifiedResponse, UnifiedTokenUsage, UnifiedToolCall};
pub use types::{Message, ReasoningContentKind, ToolDefinition};
