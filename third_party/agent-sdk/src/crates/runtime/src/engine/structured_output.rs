//! Shared validation and bounded feedback for a turn's final JSON answer.
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum StructuredOutputError {
    #[error("invalid output schema: {0}")]
    InvalidSchema(String),
    #[error("model provider does not support structured output with tools")]
    UnsupportedProvider,
    #[error("the requested output schema does not match the interrupted turn")]
    RecoveryMismatch,
    #[error("structured output stream was incomplete: {0}")]
    Incomplete(String),
    #[error("model output is not JSON: {0}")]
    InvalidJson(#[source] serde_json::Error),
    #[error("model output violates the schema at {instance_path} (schema {schema_path})")]
    SchemaMismatch {
        instance_path: String,
        schema_path: String,
    },
    #[error("could not deserialize validated model output: {0}")]
    Decode(#[source] serde_json::Error),
}

/// A compiled schema. References resolve only within the supplied document.
pub struct OutputSchema(jsonschema::Validator);

impl OutputSchema {
    pub fn compile(schema: &Value) -> Result<Self, StructuredOutputError> {
        jsonschema::options()
            .offline()
            .build(schema)
            .map(Self)
            .map_err(|error| StructuredOutputError::InvalidSchema(error.to_string()))
    }

    pub fn parse(&self, text: &str) -> Result<Value, StructuredOutputError> {
        let value = serde_json::from_str(text).map_err(StructuredOutputError::InvalidJson)?;
        self.0
            .validate(&value)
            .map_err(|error| StructuredOutputError::SchemaMismatch {
                instance_path: error.instance_path().to_string(),
                schema_path: error.schema_path().to_string(),
            })?;
        Ok(value)
    }
}

impl StructuredOutputError {
    /// Spend a correction only on a complete candidate that the model can revise.
    pub fn correction(&self, remaining: &mut u32) -> Option<String> {
        if *remaining == 0
            || !matches!(
                self,
                Self::InvalidJson(_) | Self::SchemaMismatch { .. } | Self::Decode(_)
            )
        {
            return None;
        }
        *remaining -= 1;
        Some(format!("Your final answer failed output validation: {self}. Use the preceding answer and tool results to return corrected JSON matching the requested schema. Tools are unavailable."))
    }
}
