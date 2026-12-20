//! Per-turn output contracts, checked before successful settlement.
use anyhow::Result;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::engine::structured_output::OutputSchema;
pub use crate::engine::structured_output::StructuredOutputError;

pub(crate) struct OutputContract<T> {
    pub(crate) schema: Option<Value>,
    pub(crate) finish: Box<dyn Fn(String) -> Result<T> + Send + Sync>,
}

impl OutputContract<String> {
    pub(crate) fn text() -> Result<Self> {
        Ok(Self {
            schema: None,
            finish: Box::new(Ok),
        })
    }
}

impl<T: JsonSchema + DeserializeOwned> OutputContract<T> {
    pub(crate) fn typed() -> Result<Self> {
        let schema = schemars::schema_for!(T).to_value();
        let validator = OutputSchema::compile(&schema)?;
        Ok(Self {
            schema: Some(schema),
            finish: Box::new(move |text| {
                validator.parse(&text)?;
                // Decode the original JSON so Serde retains duplicate-field and raw-value semantics.
                Ok(serde_json::from_str(&text).map_err(StructuredOutputError::Decode)?)
            }),
        })
    }
}
