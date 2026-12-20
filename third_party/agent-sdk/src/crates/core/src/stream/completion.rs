use serde::{Deserialize, Serialize};

/// Provider-neutral classification of how a streamed model response ended.
///
/// The classification is deliberately conservative: only `NormalToolUse`
/// permits the opt-in, non-Write JSON repair path. A parser EOF alone does not
/// prove the response reached a normal model completion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallCompletion {
    NormalToolUse,
    NormalNoToolUse,
    OutputLimit,
    ContentFiltered,
    Failed,
    Interrupted,
    #[default]
    Unknown,
}

impl ToolCallCompletion {
    pub fn permits_normal_tool_json_repair(self) -> bool {
        matches!(self, Self::NormalToolUse)
    }
}

/// How invalid raw tool arguments were repaired before schema validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ToolArgumentRepairKind {
    #[default]
    None,
    /// The Write-specific close-only repair preserved a completed payload prefix.
    WriteTailClosure,
    /// The user explicitly enabled best-effort repair after a normal tool-use
    /// completion. This must never be presented as a max-token truncation.
    PermissiveNormalToolJsonRepair,
}

impl ToolArgumentRepairKind {
    pub fn is_none(value: &Self) -> bool {
        matches!(value, Self::None)
    }

    pub fn is_write_tail_closure(self) -> bool {
        matches!(self, Self::WriteTailClosure)
    }
}
