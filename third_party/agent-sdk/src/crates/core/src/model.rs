//! An application-supplied model streams one attempt. The runtime owns retries and the tool loop.
use crate::{Message, ToolDefinition, UnifiedResponse};
use anyhow::Result;
use futures::Stream;
use serde_json::Value;
use std::{pin::Pin, time::Duration};
use tokio::sync::mpsc;

/// Model deltas and an optional receiver signalling transport activity between deltas.
pub struct ModelStream {
    pub stream: Pin<Box<dyn Stream<Item = Result<UnifiedResponse>> + Send>>,
    pub raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
}

impl ModelStream {
    pub fn new(stream: impl Stream<Item = Result<UnifiedResponse>> + Send + 'static) -> Self {
        Self {
            stream: Box::pin(stream),
            raw_sse_rx: None,
        }
    }
}

/// Model transport for one streaming attempt. The runtime owns the tool loop.
#[async_trait::async_trait]
pub trait ModelProvider: Send + Sync {
    fn model_id(&self) -> &str;
    /// Opt in when the provider can send an output schema alongside ordinary tools.
    fn structured_output_with_tools(&self) -> Option<&dyn StructuredOutputProvider> {
        None
    }
    fn stream_idle_timeout(&self) -> Option<Duration> {
        None
    }
    async fn stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<ModelStream>;
}

/// Model transport for a schema-constrained turn, including its intermediate tool rounds.
#[async_trait::async_trait]
pub trait StructuredOutputProvider: Send + Sync {
    async fn stream_structured(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        output_schema: &Value,
    ) -> Result<ModelStream>;
}
