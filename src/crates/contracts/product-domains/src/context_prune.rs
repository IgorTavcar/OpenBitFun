//! Result of a deterministic rewrite of the model-visible session context.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPruneResult {
    pub recent_turns: usize,
    pub earlier_user_messages: usize,
    pub images_replaced: usize,
    pub exceeds_window: bool,
}
