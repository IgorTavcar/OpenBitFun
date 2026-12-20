use crate::{AIClient, Message, StreamResponse, ToolDefinition};
use anyhow::Result;
use obf_agent_core::{ModelProvider, ModelStream, StructuredOutputProvider};
use serde_json::Value;
use std::time::Duration;

impl From<StreamResponse> for ModelStream {
    fn from(response: StreamResponse) -> Self {
        Self {
            stream: response.stream,
            raw_sse_rx: response.raw_sse_rx,
        }
    }
}

#[async_trait::async_trait]
impl StructuredOutputProvider for AIClient {
    async fn stream_structured(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        output_schema: &Value,
    ) -> Result<ModelStream> {
        let context = crate::ModelRequestContext {
            output_schema: Some(output_schema.clone()),
            ..Default::default()
        };
        self.send_message_stream_once_with_request_context(
            messages,
            Some(tools),
            Some(context),
            None,
        )
        .await
        .map(ModelStream::from)
    }
}

#[async_trait::async_trait]
impl ModelProvider for AIClient {
    fn structured_output_with_tools(&self) -> Option<&dyn StructuredOutputProvider> {
        self.sends_output_schema_with_tools().then_some(self)
    }
    fn model_id(&self) -> &str {
        &self.config.model
    }
    fn stream_idle_timeout(&self) -> Option<Duration> {
        AIClient::stream_idle_timeout(self)
    }
    async fn stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<ModelStream> {
        self.send_message_stream_once(messages, Some(tools), None)
            .await
            .map(ModelStream::from)
    }
}
