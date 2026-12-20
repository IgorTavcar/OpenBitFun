use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InterruptedCall {
    pub session_id: String,
    pub turn_id: String,
    pub round_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub arguments: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolRecovery {
    pub session_id: String,
    pub turn_id: String,
    pub round_id: String,
    /// A callback may have acted. Only an independently confirmed result may settle it.
    pub reconciliation_required: Option<InterruptedCall>,
    pub awaiting_approval: Vec<InterruptedCall>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolReconciliation {
    pub call: InterruptedCall,
    pub result: Value,
    pub is_error: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NativeToolRecovery {
    #[serde(flatten)]
    pub round: ToolRecovery,
    pub execution_generation: u32,
    /// Execution-owner facts for restoring the Host result projection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    #[cfg(feature = "host")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior_usage: Option<crate::types::DialogTurnTokenUsageData>,
}

pub const NATIVE_TOOL_RECOVERY_KEY: &str = "sdk_native_tool_recovery";
