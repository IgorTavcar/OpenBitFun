//! The one transcript projection every client reads (logic batch 4).
//!
//! A persisted dialog turn is projected here once into typed transcript items:
//! the user's message as the user wrote it, then the turn's thinking, answer
//! text and tool calls in the order they happened. The NSH UI reads it through
//! `get_session_transcript_view`; mobile and IM bots read the legacy
//! [`ChatMessage`] shape, which is derived from the same view by
//! [`chat_messages_from_transcript`], so the two can no longer disagree about
//! ordering, hidden subagent items, empty shells or a turn's status.
//!
//! The view also answers *when a turn is settled*: `settled` is true once the
//! host has persisted a terminal status for the turn. A client keeps its live
//! stream on screen until a view read reports the streaming turn settled, so no
//! client guesses from item counts or retries on a timer.

use serde::{Deserialize, Serialize};

use super::{
    make_slim_tool_params, project_remote_plan_tool, ChatImageAttachment, ChatMessage,
    ChatMessageItem, RemoteChatHistoryRound, RemoteChatHistoryTurn, RemotePlanTool,
    RemoteToolStatus,
};

/// Tool names whose full input travels to mobile clients (they render it).
const CHAT_TOOL_INPUT_NAMES: &[&str] = &[
    "AskUserQuestion",
    "Task",
    "AgentSpawn",
    "AgentFork",
    "AgentSendInput",
    "AgentControl",
    "TodoWrite",
];

/// Tool names whose full result payload renders directly as UI and must never
/// be truncated in transcript projection.
const GENUI_TOOL_NAMES: &[&str] = &["GenerativeUI", "generative_ui", "GenUI"];

/// Upper bound for individual raw text blobs inside persisted tool results
/// projected for display. Comfortably exceeds the UI card display cap (24 KiB)
/// while preventing megabyte tool outputs from stalling IPC serialization and
/// frontend JSON parsing on collapsed history cards.
const MAX_TRANSCRIPT_TOOL_RESULT_STRING_BYTES: usize = 32_768;

/// Upper bound for cumulative string bytes inside one non-GenUI tool result
/// value, preventing wide nested objects (such as GUI accessibility trees) from
/// multiplying past the per-string cap across hundreds of fields.
const MAX_TRANSCRIPT_TOOL_RESULT_TOTAL_BYTES: usize = 32_768;

/// Maximum elements kept per array and keys kept per object inside a bounded
/// non-GenUI tool result payload.
const MAX_TOOL_RESULT_ARRAY_ITEMS: usize = 120;
const MAX_TOOL_RESULT_OBJECT_KEYS: usize = 80;

/// Raw base64 payload keys that UI tool cards never render directly (image
/// previews read `data_url`/`dataUrl`/`url`). Replacing oversized raw base64
/// values avoids shipping tens of megabytes of broken truncated base64 over IPC.
const RAW_BASE64_RESULT_KEYS: &[&str] = &[
    "data_base64",
    "image_base64",
    "screenshot_base64",
    "raw_base64",
    "base64",
];

/// Duplicate `resultForAssistant` text larger than this is omitted when
/// `result` already carries displayable content, avoiding double-shipping huge
/// tool outputs over IPC.
const MAX_REDUNDANT_RESULT_FOR_ASSISTANT_BYTES: usize = 4_096;

const MAX_TOOL_RESULT_TRAVERSAL_DEPTH: usize = 8;

/// What a summary read (`toolDetail: "summary"`) keeps of one settled call's
/// result: enough for its collapsed row (exit code, short fields, a first line).
const SUMMARY_RESULT_STRING_BYTES: usize = 256;
const SUMMARY_RESULT_TOTAL_BYTES: usize = 1_024;
const SUMMARY_RESULT_ARRAY_ITEMS: usize = 8;

/// The cursor format version; an unknown prefix is answered with a full view.
const CURSOR_PREFIX: &str = "tv1";

fn should_preserve_raw_tool_string(value: &str) -> bool {
    value.starts_with("data:") || value.contains('\u{E200}')
}

fn truncate_utf8_with_ellipsis(mut value: String, max_bytes: usize) -> String {
    if value.len() <= max_bytes || should_preserve_raw_tool_string(&value) {
        return value;
    }
    let mut end = max_bytes.min(value.len());
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value.truncate(end);
    value.push_str("\n…");
    value
}

fn is_raw_base64_key(key: &str) -> bool {
    RAW_BASE64_RESULT_KEYS
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(key))
}

fn is_session_image_reference(key: &str, value: &serde_json::Value) -> bool {
    key == "source_image_reference"
        && value.as_str().is_some_and(|path| {
            path.len() <= SUMMARY_RESULT_STRING_BYTES
                && path.starts_with("openbitfun://current-session/attachments/images/")
        })
}

fn bound_tool_result_value(
    value: serde_json::Value,
    depth: usize,
    budget: &mut usize,
) -> serde_json::Value {
    if depth >= MAX_TOOL_RESULT_TRAVERSAL_DEPTH {
        return serde_json::Value::String("…".to_string());
    }
    match value {
        serde_json::Value::String(text) => {
            if should_preserve_raw_tool_string(&text) {
                return serde_json::Value::String(text);
            }
            let cap = (*budget).min(MAX_TRANSCRIPT_TOOL_RESULT_STRING_BYTES);
            let bounded = if cap == 0 && text.len() > 64 {
                "…".to_string()
            } else {
                truncate_utf8_with_ellipsis(text, cap.max(64))
            };
            *budget = budget.saturating_sub(bounded.len());
            serde_json::Value::String(bounded)
        }
        serde_json::Value::Array(items) => {
            let total = items.len();
            let mut out = Vec::with_capacity(total.min(MAX_TOOL_RESULT_ARRAY_ITEMS + 1));
            for entry in items.into_iter().take(MAX_TOOL_RESULT_ARRAY_ITEMS) {
                out.push(bound_tool_result_value(entry, depth + 1, budget));
            }
            if total > MAX_TOOL_RESULT_ARRAY_ITEMS {
                out.push(serde_json::Value::String(format!(
                    "… ({} more items)",
                    total - MAX_TOOL_RESULT_ARRAY_ITEMS
                )));
            }
            serde_json::Value::Array(out)
        }
        serde_json::Value::Object(map) => {
            let total = map.len();
            let mut out = serde_json::Map::with_capacity(total.min(MAX_TOOL_RESULT_OBJECT_KEYS));
            for (key, entry) in map.into_iter().take(MAX_TOOL_RESULT_OBJECT_KEYS) {
                // A large accessibility tree can consume the entire text
                // budget before the screenshot's short, opaque reference.
                if depth == 0 && is_session_image_reference(&key, &entry) {
                    out.insert(key, entry);
                    continue;
                }
                if is_raw_base64_key(&key) && entry.as_str().is_some_and(|raw| raw.len() > 512) {
                    out.insert(
                        key,
                        serde_json::Value::String("[omitted binary payload]".to_string()),
                    );
                    continue;
                }
                let bounded_entry = bound_tool_result_value(entry, depth + 1, budget);
                out.insert(key, bounded_entry);
            }
            serde_json::Value::Object(out)
        }
        other => other,
    }
}

/// Shortens one result value in place for a summary read; whether it lost anything.
fn summarize_tool_result_value(
    value: &mut serde_json::Value,
    budget: &mut usize,
    root: bool,
) -> bool {
    match value {
        serde_json::Value::String(text) => {
            if should_preserve_raw_tool_string(text) {
                return false;
            }
            // A JSON document in a string is read structurally by its row (its
            // exit code, say); half of one would read as nothing.
            if text.trim_start().starts_with('{') && text.len() <= SUMMARY_RESULT_TOTAL_BYTES {
                return false;
            }
            let cap = (*budget).min(SUMMARY_RESULT_STRING_BYTES);
            let omitted = text.len() > cap.max(64);
            if omitted {
                *text = truncate_utf8_with_ellipsis(std::mem::take(text), cap.max(64));
            }
            *budget = budget.saturating_sub(text.len());
            omitted
        }
        serde_json::Value::Array(items) => {
            let mut omitted = items.len() > SUMMARY_RESULT_ARRAY_ITEMS;
            items.truncate(SUMMARY_RESULT_ARRAY_ITEMS);
            for entry in items {
                omitted |= summarize_tool_result_value(entry, budget, false);
            }
            omitted
        }
        serde_json::Value::Object(map) => {
            let mut omitted = false;
            for (key, entry) in map.iter_mut() {
                if root && is_session_image_reference(key, entry) {
                    continue;
                }
                omitted |= summarize_tool_result_value(entry, budget, false);
            }
            omitted
        }
        _ => false,
    }
}

/// Whether a call's collapsed row already draws its whole result.
fn summary_keeps_tool_result(tool: &TranscriptToolView) -> bool {
    tool.status == "running"
        || tool.plan.is_some()
        || GENUI_TOOL_NAMES.contains(&tool.name.as_str())
        || CHAT_TOOL_INPUT_NAMES.contains(&tool.name.as_str())
        // An MCP result may carry the UI resource its app view mounts.
        || tool.name.starts_with("mcp_")
}

/// What a summary read keeps of one input string. Paths, patterns and command
/// lines stay whole; edit texts, file contents and payloads become previews.
const SUMMARY_INPUT_STRING_BYTES: usize = 256;

/// Shortens a summary read's long input strings in place; whether it lost anything.
fn shorten_input_strings(value: &mut serde_json::Value, depth: usize) -> bool {
    if depth >= MAX_TOOL_RESULT_TRAVERSAL_DEPTH {
        return false;
    }
    match value {
        serde_json::Value::String(text) => {
            if text.len() <= SUMMARY_INPUT_STRING_BYTES || should_preserve_raw_tool_string(text) {
                return false;
            }
            *text = truncate_utf8_with_ellipsis(std::mem::take(text), SUMMARY_INPUT_STRING_BYTES);
            true
        }
        serde_json::Value::Array(items) => items.iter_mut().fold(false, |lost, item| {
            shorten_input_strings(item, depth + 1) | lost
        }),
        serde_json::Value::Object(map) => map.values_mut().fold(false, |lost, item| {
            shorten_input_strings(item, depth + 1) | lost
        }),
        _ => false,
    }
}

// The edit and write input keys, as the UI's `diffOf` / `writeContentOf` read them.
const DIFF_PATCH_KEYS: &[&str] = &["patch", "diff", "unifiedDiff", "unified_diff"];
const DIFF_OLD_TEXT_KEYS: &[&str] = &[
    "old_string",
    "oldString",
    "old_text",
    "oldText",
    "before",
    "search",
];
const DIFF_NEW_TEXT_KEYS: &[&str] = &[
    "new_string",
    "newString",
    "new_text",
    "newText",
    "after",
    "replace",
];
const WRITE_CONTENT_KEYS: &[&str] = &["content", "contents", "file_text", "text"];
/// Past this many UTF-16 units in total, line counts stand in for a line match.
const MAX_EXACT_DIFF_STATS_UNITS: usize = 100_000;

fn first_input_string<'a>(
    input: &'a serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
    non_blank: bool,
) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        let text = input.get(*key)?.as_str()?;
        let present = if non_blank {
            !text.trim().is_empty()
        } else {
            !text.is_empty()
        };
        present.then_some(text)
    })
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.bytes().filter(|byte| *byte == b'\n').count() + 1
    }
}

/// Counts what an edit or a write changes, exactly as the UI's `diffStatsOf`
/// does from a whole input, so a summary read can ship previews instead.
pub fn diff_stats_of(input: &serde_json::Value) -> Option<TranscriptDiffStats> {
    let input = input.as_object()?;
    if let Some(patch) = DIFF_PATCH_KEYS
        .iter()
        .find_map(|key| input.get(*key)?.as_str().filter(|text| text.contains("@@")))
    {
        let (mut added, mut removed) = (0, 0);
        for line in patch.split('\n') {
            if line.starts_with('+') && !line.starts_with("+++") {
                added += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                removed += 1;
            }
        }
        return Some(TranscriptDiffStats { added, removed });
    }
    if let (Some(old_text), Some(new_text)) = (
        first_input_string(input, DIFF_OLD_TEXT_KEYS, false),
        first_input_string(input, DIFF_NEW_TEXT_KEYS, false),
    ) {
        // UTF-8 byte length bounds the number of UTF-16 units from above.
        // Only count when necessary, and stop as soon as the limit is exceeded.
        if old_text.len() + new_text.len() > MAX_EXACT_DIFF_STATS_UNITS
            && old_text
                .encode_utf16()
                .chain(new_text.encode_utf16())
                .nth(MAX_EXACT_DIFF_STATS_UNITS)
                .is_some()
        {
            let (old_count, new_count) = (count_lines(old_text), count_lines(new_text));
            return Some(TranscriptDiffStats {
                added: new_count.saturating_sub(old_count),
                removed: old_count.saturating_sub(new_count),
            });
        }
        let mut remaining: std::collections::HashMap<&str, usize> =
            std::collections::HashMap::new();
        let mut removed = 0;
        for line in old_text.split('\n') {
            *remaining.entry(line).or_default() += 1;
            removed += 1;
        }
        let mut added = 0;
        for line in new_text.split('\n') {
            if let Some(count) = remaining.get_mut(line).filter(|count| **count > 0) {
                *count -= 1;
                removed -= 1;
            } else {
                added += 1;
            }
        }
        return Some(TranscriptDiffStats { added, removed });
    }
    first_input_string(input, WRITE_CONTENT_KEYS, true).map(|content| TranscriptDiffStats {
        added: count_lines(content),
        removed: 0,
    })
}

fn summarize_tool(tool: &mut TranscriptToolView) {
    for item in &mut tool.subagent_items {
        if let TranscriptItemView::Tool { tool, .. } = item {
            summarize_tool(tool);
        }
    }
    if summary_keeps_tool_result(tool) {
        return;
    }
    tool.diff_stats = diff_stats_of(&tool.input);
    tool.detail_omitted |= shorten_input_strings(&mut tool.input, 0);
    let mut budget = SUMMARY_RESULT_TOTAL_BYTES;
    if let Some(result) = tool.result.as_mut() {
        tool.detail_omitted |= summarize_tool_result_value(result, &mut budget, true);
    }
    let result_has_text = result_has_display_text(tool.result.as_ref());
    if let Some(text) = tool.result_for_assistant.take() {
        if should_preserve_raw_tool_string(&text) {
            tool.result_for_assistant = Some(text);
        } else if result_has_text {
            tool.detail_omitted = true;
        } else {
            tool.detail_omitted |= text.len() > SUMMARY_RESULT_STRING_BYTES;
            tool.result_for_assistant = Some(truncate_utf8_with_ellipsis(
                text,
                SUMMARY_RESULT_STRING_BYTES,
            ));
        }
    }
}

impl SessionTranscriptView {
    pub fn attach_session_metadata(
        &mut self,
        metadata: &openbitfun_services_core::session::SessionMetadata,
        viewed_turn_id: Option<&str>,
    ) {
        self.is_subagent = metadata.is_subagent();
        self.agent_type = Some(metadata.agent_type.clone());
        self.external_history = ExternalTranscriptHistory::from_metadata(metadata, viewed_turn_id);
        self.context_usage = if metadata.agent_type.starts_with("acp:") {
            metadata
                .custom_metadata
                .as_ref()
                .and_then(|custom| custom.pointer("/acpSessionOptions/contextUsage"))
                .and_then(|usage| {
                    Some(TranscriptContextUsage {
                        used: usage.get("used")?.as_u64()?,
                        max: usage.get("size")?.as_u64().filter(|size| *size > 0),
                    })
                })
        } else {
            metadata
                .current_context_usage
                .as_ref()
                .map(|usage| TranscriptContextUsage {
                    used: usage.input_tokens,
                    max: None,
                })
        };
    }

    /// Answers `toolDetail: "summary"`: settled turns keep what a collapsed row
    /// shows of each tool result, so opening a long session does not ship (and
    /// the client does not parse and hold) megabytes nobody opened. A client
    /// reads the one turn whole when a card in it is opened.
    pub fn summarize_tool_results(&mut self) {
        for turn in self.turns.iter_mut().filter(|turn| turn.settled) {
            for item in &mut turn.items {
                if let TranscriptItemView::Tool { tool, .. } = item {
                    summarize_tool(tool);
                }
            }
        }
    }
}

/// The `toolDetail` value that asks for [`SessionTranscriptView::summarize_tool_results`].
/// Any other value (and its absence) answers whole results.
pub const TRANSCRIPT_TOOL_DETAIL_SUMMARY: &str = "summary";

fn value_has_display_text(value: &serde_json::Value, depth: usize) -> bool {
    if depth > 3 {
        return false;
    }
    match value {
        serde_json::Value::String(text) => !text.trim().is_empty(),
        serde_json::Value::Object(map) => {
            [
                "output",
                "content",
                "text",
                "stdout",
                "result",
                "summary",
                "message",
                "tree_text",
            ]
            .iter()
            .any(|key| {
                map.get(*key)
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|text| !text.trim().is_empty())
            }) || map
                .values()
                .any(|entry| entry.is_object() && value_has_display_text(entry, depth + 1))
        }
        _ => false,
    }
}

fn result_has_display_text(value: Option<&serde_json::Value>) -> bool {
    value.is_some_and(|entry| value_has_display_text(entry, 0))
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptImage {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    /// The host path the attachment was taken from. Only meaningful on the
    /// host that wrote it; other clients name the image instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_path: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTokenUsage {
    pub input_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    pub total_tokens: u64,
}

/// A recovery the host offers for an interrupted turn.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurnRecovery {
    /// `interrupted` or `recovering`.
    pub status: String,
    pub execution_generation: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptUserMessage {
    pub id: String,
    /// What the user wrote, without prompt markup the host added.
    pub text: String,
    pub timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<TranscriptImage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_presentation: Option<serde_json::Value>,
}

/// Lines added and removed by one edit or write call (`TranscriptToolView::diff_stats`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptDiffStats {
    pub added: usize,
    pub removed: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptToolView {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub input: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_preview: Option<String>,
    /// `running`, `completed`, `error`, `cancelled`, ... as the host recorded it;
    /// `completed` / `running` when it recorded none.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub success: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_for_assistant: Option<String>,
    /// A summary read shortened `result` / `resultForAssistant`; reading the turn
    /// without `toolDetail` answers them whole. Only set when the client asked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub detail_omitted: bool,
    /// Lines an edit or a write adds and removes, counted from the whole input
    /// by a summary read (whose input strings are previews). Absent otherwise:
    /// a client counts from the input it holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_stats: Option<TranscriptDiffStats>,
    /// Tool dispatches inside RunCode. Older records have only the wrapper.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ptc_tool_counts: Option<std::collections::BTreeMap<String, u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<RemotePlanTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_model_display_name: Option<String>,
    /// What a subagent this call started did, in order. Never drawn as the
    /// parent's own answer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagent_items: Vec<TranscriptItemView>,
    /// The child session linked to this invocation by the runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_session_id: Option<String>,
}

/// One thing a reader sees in a turn, in the order it happened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TranscriptItemView {
    #[serde(rename_all = "camelCase")]
    Text {
        id: String,
        round_index: usize,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Thinking {
        id: String,
        round_index: usize,
        text: String,
        /// `reasoning` or `summary`, when the provider said.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_kind: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Tool {
        round_index: usize,
        tool: TranscriptToolView,
    },
}

/// Model timing of one turn, projected for the conversation footer's rate
/// metrics. Additive: older clients ignore it, and a turn whose rounds carry
/// no usable timing omits the field entirely instead of recording zeros.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurnTiming {
    /// Request start to first effective output of the turn's first model
    /// round. Later tool-driven calls are not added.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    /// Sum of the turn's model round request durations (request start to
    /// stream completion, including TTFT, excluding tool execution and
    /// permission waits). Omitted when any round lacks usable timing or
    /// retried, where the aggregate would mix all attempts' tokens with one
    /// attempt's time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_time_ms: Option<u64>,
}

/// Net file change recorded by snapshots for one dialog turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurnFileChange {
    pub file_path: String,
    pub lines_added: usize,
    pub lines_removed: usize,
    /// `create`, `modify`, `delete`, or `rename`.
    pub change_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurnView {
    pub turn_id: String,
    pub turn_index: usize,
    /// The agent that actually ran this turn, independent of later session changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    /// `user_dialog` or `manual_compaction`.
    pub kind: String,
    /// `active`, `done`, `failed` or `cancelled`.
    pub status: String,
    /// The host persisted a terminal status: the turn will not change unless it
    /// is resumed, so a client may replace its live stream with this record.
    pub settled: bool,
    pub user: TranscriptUserMessage,
    pub items: Vec<TranscriptItemView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Model timing for footer rate metrics; omitted when the turn's rounds
    /// carry no usable timing. Additive: older clients ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timing: Option<TranscriptTurnTiming>,
    pub start_time_ms: u64,
    /// When the assistant last wrote: the last round's end (or start), else the
    /// turn's start.
    pub assistant_timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<TranscriptTokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<TranscriptTurnRecovery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_delivery: Option<openbitfun_core_types::background_delivery::BackgroundDelivery>,
    /// Net file changes recorded by the turn's snapshots (empty when no files changed).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_changes: Vec<TranscriptTurnFileChange>,
    /// Immutable figures sealed with this turn. Source is opt-in for one figure.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub published_figures: Vec<TranscriptPublishedFigure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPublishedFigure {
    pub uri: String,
    /// Omitted for rejected or unavailable snapshots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inspection_deferred: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Checked data sealed with this exact revision. Omitted from summary reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bindings: Option<serde_json::Map<String, serde_json::Value>>,
    /// Advertised on the exact source read by hosts that can project later receipts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binding_refresh_supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_refresh: Option<TranscriptFigureBindingRefresh>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFigureBindingRefresh {
    pub name: String,
    pub turn_id: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFigureSourceRequest {
    #[serde(alias = "turn_id")]
    pub turn_id: String,
    pub uri: String,
    #[serde(default)]
    pub binding_refresh: Option<TranscriptFigureBindingRefreshRequest>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFigureBindingRefreshRequest {
    pub name: String,
    pub turn_id: String,
    pub turn_index: usize,
    /// A manually requested refresh must match the submitted user message.
    #[serde(default)]
    pub request_token: Option<String>,
}

impl TranscriptFigureSourceRequest {
    pub fn binding_refresh_before_index(
        &self,
        source_before_index: usize,
    ) -> Result<Option<usize>, String> {
        self.binding_refresh
            .as_ref()
            .map(|refresh| {
                refresh
                    .turn_index
                    .checked_add(1)
                    .filter(|before| *before > source_before_index)
                    .ok_or_else(|| "Figure refresh requires a later transcript turn".to_string())
            })
            .transpose()
    }
}

impl TranscriptTurnView {
    /// Whether the assistant produced anything a reader would see.
    pub fn has_assistant_content(&self) -> bool {
        self.items.iter().any(|item| match item {
            TranscriptItemView::Text { text, .. } | TranscriptItemView::Thinking { text, .. } => {
                !text.trim().is_empty()
            }
            TranscriptItemView::Tool { .. } => true,
        }) || self
            .error
            .as_deref()
            .is_some_and(|error| !error.trim().is_empty())
    }
}

/// Persisted next-input prompt suggestion attached to a transcript view read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPromptSuggestion {
    #[serde(alias = "source_turn_id")]
    pub source_turn_id: String,
    pub suggestion: String,
}

/// The session owner's last context reading, independent of the visible turn page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptContextUsage {
    pub used: u64,
    pub max: Option<u64>,
}

/// The answer to `get_session_transcript_view`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTranscriptView {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_subagent: bool,
    /// Current binding from the host, also present on an empty tail delta.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_history: Option<ExternalTranscriptHistory>,
    pub session_id: String,
    /// `full`: the turns replace what the client holds. `after`: the client keeps
    /// its turns up to and including `keptThroughIndex`, drops the rest and
    /// appends `turns`.
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_through_index: Option<usize>,
    pub turns: Vec<TranscriptTurnView>,
    /// Pass back on the next read to receive only what changed after the last
    /// settled turn. Absent until a turn has settled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// The host holds turns older than this window.
    pub has_earlier: bool,
    /// Last persisted next-input suggestion when it still applies to the latest
    /// completed turn. Additive: older clients ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_suggestion: Option<TranscriptPromptSuggestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<TranscriptContextUsage>,
}

/// Host projection of source provenance and the exact viewed fork boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ExternalTranscriptHistory {
    #[serde(rename = "source", rename_all = "camelCase")]
    Source {
        ecosystem_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_status: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        viewed_turn_id: Option<String>,
        incomplete: bool,
    },
    #[serde(rename = "branch", rename_all = "camelCase")]
    Branch {
        ecosystem_id: String,
        source_session_id: String,
    },
}

impl ExternalTranscriptHistory {
    pub fn from_metadata(
        metadata: &openbitfun_services_core::session::SessionMetadata,
        viewed_turn_id: Option<&str>,
    ) -> Option<Self> {
        let custom = metadata.custom_metadata.as_ref()?;
        if custom["externalHistoryMode"] == "follow" {
            return Some(Self::Source {
                ecosystem_id: custom["importedFrom"].as_str()?.to_owned(),
                source_status: custom["externalSourceStatus"].as_str().map(str::to_owned),
                viewed_turn_id: viewed_turn_id.map(str::to_owned),
                incomplete: custom["externalSourceIncomplete"]
                    .as_bool()
                    .unwrap_or(false),
            });
        }
        let branch = custom.get("externalBranchOf")?;
        Some(Self::Branch {
            ecosystem_id: branch["ecosystemId"].as_str()?.to_owned(),
            source_session_id: branch["sessionId"].as_str()?.to_owned(),
        })
    }
}

struct OrderedEntry {
    order_index: Option<usize>,
    sequence: usize,
    round_idx: usize,
    parent_task_tool_id: Option<String>,
    is_subagent: bool,
    item: TranscriptItemView,
}

fn tool_status(status: Option<&str>, has_result: bool) -> String {
    status
        .unwrap_or(if has_result { "completed" } else { "running" })
        .to_string()
}

/// Project history turns into typed transcript turns.
pub fn build_transcript_view(turns: Vec<RemoteChatHistoryTurn>) -> Vec<TranscriptTurnView> {
    turns.into_iter().map(transcript_turn_view).collect()
}

/// Footer rate timing of one turn's rounds. TTFT is the first model round's;
/// the aggregate model time is only summed when every round carries a positive
/// duration and none retried, mirroring the retired web UI's rate rule (timing
/// covers the accepted attempt while tokens cover all attempts). Returns
/// `None` when neither value is usable, so the view omits the field.
fn turn_timing(rounds: &[RemoteChatHistoryRound]) -> Option<TranscriptTurnTiming> {
    let ttft_ms = rounds.first().and_then(|round| round.ttft_ms);
    let mut model_time_ms: Option<u64> = None;
    if !rounds.is_empty() {
        let mut total: u64 = 0;
        let mut usable = true;
        for round in rounds {
            if round.attempt_count.unwrap_or(1) > 1 {
                usable = false;
                break;
            }
            match round.duration_ms {
                Some(duration) if duration > 0 => total = total.saturating_add(duration),
                _ => {
                    usable = false;
                    break;
                }
            }
        }
        if usable && total > 0 {
            model_time_ms = Some(total);
        }
    }
    (ttft_ms.is_some() || model_time_ms.is_some()).then(|| TranscriptTurnTiming {
        ttft_ms,
        model_time_ms,
    })
}

fn transcript_turn_view(turn: RemoteChatHistoryTurn) -> TranscriptTurnView {
    let mut ordered = Vec::new();
    let mut sequence = 0usize;
    let assistant_timestamp_ms = turn
        .rounds
        .last()
        .map(|round| round.end_time_ms.unwrap_or(round.start_time_ms))
        .unwrap_or(turn.start_time_ms);
    let effective_model = turn
        .rounds
        .iter()
        .rev()
        .find_map(|round| {
            round
                .effective_model_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
        })
        .map(ToOwned::to_owned);
    let duration_ms = turn.duration_ms.or_else(|| {
        let durations = turn
            .rounds
            .iter()
            .filter_map(|round| round.duration_ms)
            .collect::<Vec<_>>();
        (!durations.is_empty()).then(|| durations.iter().sum())
    });
    let timing = turn_timing(&turn.rounds);

    for (round_idx, round) in turn.rounds.into_iter().enumerate() {
        for item in round.thinking_items {
            if item.content.is_empty() {
                continue;
            }
            ordered.push(OrderedEntry {
                order_index: item.order_index,
                sequence,
                round_idx,
                parent_task_tool_id: item.parent_task_tool_id,
                is_subagent: item.is_subagent,
                item: TranscriptItemView::Thinking {
                    id: item.id,
                    round_index: round_idx,
                    text: item.content,
                    reasoning_kind: item.reasoning_kind,
                },
            });
            sequence += 1;
        }
        for item in round.text_items {
            if item.content.is_empty() {
                continue;
            }
            ordered.push(OrderedEntry {
                order_index: item.order_index,
                sequence,
                round_idx,
                parent_task_tool_id: item.parent_task_tool_id,
                is_subagent: item.is_subagent,
                item: TranscriptItemView::Text {
                    id: item.id,
                    round_index: round_idx,
                    text: item.content,
                },
            });
            sequence += 1;
        }
        for mut item in round.tool_items {
            let status = tool_status(item.status.as_deref(), item.has_result);
            let plan =
                project_remote_plan_tool(&item.name, Some(&item.call.input), item.result.as_ref());
            let ptc_tool_counts = if item.name == "RunCode" {
                item.result
                    .as_mut()
                    .and_then(serde_json::Value::as_object_mut)
                    .and_then(|object| object.remove("__ptc_tool_counts"))
                    .and_then(|counts| serde_json::from_value(counts).ok())
            } else {
                None
            };
            let preserve_full_result = GENUI_TOOL_NAMES.contains(&item.name.as_str());
            let bounded_result = if preserve_full_result {
                item.result
            } else {
                item.result.map(|value| {
                    let mut budget = MAX_TRANSCRIPT_TOOL_RESULT_TOTAL_BYTES;
                    bound_tool_result_value(value, 0, &mut budget)
                })
            };
            let bounded_result_for_assistant = if preserve_full_result {
                item.result_for_assistant
            } else {
                item.result_for_assistant.and_then(|text| {
                    if text.len() > MAX_REDUNDANT_RESULT_FOR_ASSISTANT_BYTES
                        && result_has_display_text(bounded_result.as_ref())
                        && !should_preserve_raw_tool_string(&text)
                    {
                        None
                    } else {
                        Some(truncate_utf8_with_ellipsis(
                            text,
                            MAX_TRANSCRIPT_TOOL_RESULT_STRING_BYTES,
                        ))
                    }
                })
            };
            ordered.push(OrderedEntry {
                order_index: item.order_index,
                sequence,
                round_idx,
                parent_task_tool_id: item.parent_task_tool_id,
                is_subagent: item.is_subagent,
                item: TranscriptItemView::Tool {
                    round_index: round_idx,
                    tool: TranscriptToolView {
                        id: item.id,
                        name: item.name,
                        input_preview: make_slim_tool_params(&item.call.input),
                        input: item.call.input,
                        status,
                        success: item.success,
                        error: item.error,
                        result: bounded_result,
                        result_for_assistant: bounded_result_for_assistant,
                        detail_omitted: false,
                        diff_stats: None,
                        ptc_tool_counts,
                        duration_ms: item.duration_ms,
                        start_ms: item.start_ms,
                        plan,
                        subagent_session_id: item.subagent_session_id,
                        subagent_model_id: item.subagent_model_id,
                        subagent_model_display_name: item.subagent_model_display_name,
                        subagent_items: Vec::new(),
                    },
                },
            });
            sequence += 1;
        }
    }

    ordered.sort_by(|a, b| {
        let round_cmp = a.round_idx.cmp(&b.round_idx);
        if round_cmp != std::cmp::Ordering::Equal {
            return round_cmp;
        }
        match (a.order_index, b.order_index) {
            (Some(a_idx), Some(b_idx)) => a_idx.cmp(&b_idx).then(a.sequence.cmp(&b.sequence)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.sequence.cmp(&b.sequence),
        }
    });

    // Subagent items belong to the call that started the subagent. One whose
    // parent call is not in this turn has nowhere to be drawn and is dropped,
    // which is what remote clients always did.
    let mut items: Vec<TranscriptItemView> = Vec::new();
    let mut children = std::collections::HashMap::<String, Vec<TranscriptItemView>>::new();
    for entry in ordered {
        if entry.is_subagent {
            if let Some(parent) = entry.parent_task_tool_id {
                children.entry(parent).or_default().push(entry.item);
            }
            continue;
        }
        items.push(entry.item);
    }
    // Match each parent once, in transcript order. A duplicate id still gives
    // its children to the first call, including children recorded before it.
    for item in &mut items {
        if children.is_empty() {
            break;
        }
        if let TranscriptItemView::Tool { tool, .. } = item {
            if let Some(nested) = children.remove(&tool.id) {
                tool.subagent_items = nested;
            }
        }
    }

    let images = if turn.user_image_refs.is_empty() {
        turn.user_images
            .into_iter()
            .map(|image| TranscriptImage {
                name: image.name,
                data_url: Some(image.data_url).filter(|url| !url.is_empty()),
                image_path: None,
            })
            .collect()
    } else {
        turn.user_image_refs
    };

    TranscriptTurnView {
        settled: !turn.is_in_progress,
        turn_id: turn.turn_id,
        turn_index: turn.turn_index,
        agent_type: turn.agent_type,
        kind: turn.kind.unwrap_or_else(|| "user_dialog".to_string()),
        status: turn.status,
        user: TranscriptUserMessage {
            id: turn.user_message_id,
            text: turn.user_display_content,
            timestamp_ms: turn.user_timestamp_ms,
            images,
            composer_presentation: turn.user_composer_presentation,
        },
        items,
        error: turn.error,
        error_detail: turn.error_detail,
        effective_model,
        duration_ms,
        timing,
        start_time_ms: turn.start_time_ms,
        assistant_timestamp_ms,
        token_usage: turn.token_usage,
        recovery: turn.recovery,
        background_delivery: turn.background_delivery,
        file_changes: Vec::new(),
        published_figures: turn.published_figures,
    }
}

fn chat_item(item: &TranscriptItemView) -> ChatMessageItem {
    match item {
        TranscriptItemView::Thinking { text, .. } => ChatMessageItem {
            item_type: "thinking".to_string(),
            steering_id: None,
            round_index: None,
            content: Some(text.clone()),
            tool: None,
            is_subagent: None,
        },
        TranscriptItemView::Text { text, .. } => ChatMessageItem {
            item_type: "text".to_string(),
            steering_id: None,
            round_index: None,
            content: Some(text.clone()),
            tool: None,
            is_subagent: None,
        },
        TranscriptItemView::Tool { tool, .. } => ChatMessageItem {
            item_type: "tool".to_string(),
            steering_id: None,
            round_index: None,
            content: None,
            tool: Some(remote_tool_status(tool)),
            is_subagent: None,
        },
    }
}

fn remote_tool_status(tool: &TranscriptToolView) -> RemoteToolStatus {
    RemoteToolStatus {
        id: tool.id.clone(),
        name: tool.name.clone(),
        status: tool.status.clone(),
        duration_ms: tool.duration_ms,
        start_ms: Some(tool.start_ms),
        input_preview: tool.input_preview.clone(),
        tool_input: CHAT_TOOL_INPUT_NAMES
            .contains(&tool.name.as_str())
            .then(|| tool.input.clone()),
        plan: tool.plan.clone(),
    }
}

/// The legacy mobile/bot shape, derived from the shared transcript view.
pub fn chat_messages_from_transcript(turns: Vec<TranscriptTurnView>) -> Vec<ChatMessage> {
    let mut result = Vec::new();
    for turn in turns {
        let delivery_metadata = turn
            .background_delivery
            .as_ref()
            .map(|delivery| serde_json::json!({"backgroundDelivery":delivery}));
        let images = turn
            .user
            .images
            .iter()
            .map(|image| ChatImageAttachment {
                name: image.name.clone(),
                data_url: image.data_url.clone().unwrap_or_default(),
            })
            .collect::<Vec<_>>();
        result.push(ChatMessage {
            id: turn.user.id.clone(),
            role: "user".to_string(),
            content: turn.user.text.clone(),
            timestamp: (turn.user.timestamp_ms / 1000).to_string(),
            metadata: delivery_metadata.clone(),
            turn_id: Some(turn.turn_id.clone()),
            turn_index: Some(turn.turn_index),
            status: turn
                .background_delivery
                .as_ref()
                .map(|_| turn.status.clone()),
            error: None,
            tools: None,
            thinking: None,
            items: None,
            images: (!images.is_empty()).then_some(images),
        });

        // A turn is persisted as soon as it starts, before the assistant has
        // produced any content. That durable turn shell is not an assistant
        // message: while the turn is running, its live state is carried by
        // `active_turn`. Materializing the empty shell here would expose the
        // same turn through both history and live state and make clients render
        // two pending replies.
        if !turn.has_assistant_message_for_chat() {
            continue;
        }

        let mut text_parts = Vec::new();
        let mut thinking_parts = Vec::new();
        let mut tools = Vec::new();
        for item in &turn.items {
            match item {
                TranscriptItemView::Text { text, .. } => text_parts.push(text.clone()),
                TranscriptItemView::Thinking { text, .. } => thinking_parts.push(text.clone()),
                TranscriptItemView::Tool { tool, .. } => tools.push(remote_tool_status(tool)),
            }
        }
        let items = turn.items.iter().map(chat_item).collect::<Vec<_>>();
        result.push(ChatMessage {
            id: format!("{}_assistant", turn.turn_id),
            role: "assistant".to_string(),
            content: text_parts.join("\n\n"),
            timestamp: (turn.assistant_timestamp_ms / 1000).to_string(),
            metadata: delivery_metadata,
            turn_id: Some(turn.turn_id),
            // Rollback targets user turns only, so the assistant projection
            // deliberately carries no storage index.
            turn_index: None,
            status: Some(turn.status),
            error: turn.error,
            tools: (!tools.is_empty()).then_some(tools),
            thinking: (!thinking_parts.is_empty()).then(|| thinking_parts.join("\n\n")),
            items: (!items.is_empty()).then_some(items),
            images: None,
        });
    }
    result
}

impl TranscriptTurnView {
    fn has_assistant_message_for_chat(&self) -> bool {
        self.has_assistant_content()
    }
}

/// A stable fingerprint of what a client holds for one turn.
fn turn_fingerprint(turn: &TranscriptTurnView) -> String {
    // FNV-1a over the facts that change when a settled turn is rewritten
    // (resumed, rolled back, recovered): its id, status, item shape and
    // recovery state.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    };
    feed(turn.turn_id.as_bytes());
    if let Some(agent) = &turn.agent_type {
        feed(agent.as_bytes());
    }
    feed(turn.status.as_bytes());
    feed(turn.items.len().to_string().as_bytes());
    for item in &turn.items {
        match item {
            TranscriptItemView::Text { id, text, .. }
            | TranscriptItemView::Thinking { id, text, .. } => {
                feed(id.as_bytes());
                feed(text.len().to_string().as_bytes());
            }
            TranscriptItemView::Tool { tool, .. } => {
                feed(tool.id.as_bytes());
                feed(tool.status.as_bytes());
            }
        }
    }
    if let Some(recovery) = &turn.recovery {
        feed(recovery.status.as_bytes());
        feed(recovery.execution_generation.to_string().as_bytes());
    }
    for figure in &turn.published_figures {
        feed(figure.uri.as_bytes());
        feed(
            figure
                .content_bytes
                .unwrap_or_default()
                .to_string()
                .as_bytes(),
        );
        feed(&[u8::from(figure.inspection_deferred)]);
    }
    format!("{hash:016x}")
}

fn cursor_for(turn: &TranscriptTurnView) -> String {
    format!(
        "{CURSOR_PREFIX}:{}:{}:{}",
        turn.turn_index,
        turn_fingerprint(turn),
        turn.turn_id
    )
}

struct ParsedCursor<'a> {
    turn_index: usize,
    fingerprint: &'a str,
    turn_id: &'a str,
}

fn parse_cursor(cursor: &str) -> Option<ParsedCursor<'_>> {
    let mut parts = cursor.splitn(4, ':');
    if parts.next()? != CURSOR_PREFIX {
        return None;
    }
    let turn_index = parts.next()?.parse().ok()?;
    let fingerprint = parts.next()?;
    let turn_id = parts.next()?;
    (!turn_id.is_empty()).then_some(ParsedCursor {
        turn_index,
        fingerprint,
        turn_id,
    })
}

/// The last turn of the settled prefix of `turns`, when `prefix_settled`.
fn last_settled_prefix(turns: &[TranscriptTurnView]) -> Option<&TranscriptTurnView> {
    turns.iter().take_while(|turn| turn.settled).last()
}

/// Build the answer to one view read. `turns` is the window the host loaded,
/// oldest first; `cursor` is what the client passed back from its last read.
pub fn session_transcript_view(
    session_id: impl Into<String>,
    mut turns: Vec<TranscriptTurnView>,
    cursor: Option<&str>,
    has_earlier: bool,
) -> SessionTranscriptView {
    let session_id = session_id.into();
    let anchor = cursor.and_then(parse_cursor).and_then(|parsed| {
        turns
            .iter()
            .position(|turn| {
                turn.turn_index == parsed.turn_index
                    && turn.turn_id == parsed.turn_id
                    && turn.settled
                    && turn_fingerprint(turn) == parsed.fingerprint
            })
            .map(|position| (position, parsed.turn_index))
    });

    match anchor {
        Some((position, kept_through_index)) => {
            // Move the suffix, including its tool payloads and attachments.
            let after = turns.split_off(position + 1);
            let next_cursor = last_settled_prefix(&after)
                .map(cursor_for)
                .or_else(|| cursor.map(ToOwned::to_owned));
            SessionTranscriptView {
                is_subagent: false,
                agent_type: None,
                external_history: None,
                session_id,
                mode: "after".to_string(),
                kept_through_index: Some(kept_through_index),
                turns: after,
                cursor: next_cursor,
                has_earlier,
                prompt_suggestion: None,
                context_usage: None,
            }
        }
        None => SessionTranscriptView {
            is_subagent: false,
            agent_type: None,
            external_history: None,
            session_id,
            mode: "full".to_string(),
            kept_through_index: None,
            cursor: last_settled_prefix(&turns).map(cursor_for),
            turns,
            has_earlier,
            prompt_suggestion: None,
            context_usage: None,
        },
    }
}

/// Build the answer to a backward history page read (`before_turn_index`).
///
/// The client prepends `turns` before its earliest held turn without touching
/// its tail cursor or re-fetching newer turns.
pub fn session_transcript_view_before(
    session_id: impl Into<String>,
    turns: Vec<TranscriptTurnView>,
    has_earlier: bool,
) -> SessionTranscriptView {
    SessionTranscriptView {
        is_subagent: false,
        agent_type: None,
        external_history: None,
        session_id: session_id.into(),
        mode: "before".to_string(),
        kept_through_index: None,
        turns,
        cursor: None,
        has_earlier,
        prompt_suggestion: None,
        context_usage: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_connect::{
        RemoteChatHistoryRound, RemoteChatHistoryTextItem, RemoteChatHistoryThinkingItem,
        RemoteChatHistoryToolCall, RemoteChatHistoryToolItem,
    };

    #[test]
    fn identifies_subagent_transcripts_independently_of_agent_mode() {
        use openbitfun_services_core::session::{SessionKind, SessionMetadata};
        let mut metadata = SessionMetadata::new(
            "s".into(),
            "child".into(),
            "Standard".into(),
            "primary".into(),
        );
        let mut view = session_transcript_view("s", vec![], None, false);
        view.attach_session_metadata(&metadata, None);
        assert!(!view.is_subagent);
        metadata.session_kind = SessionKind::Subagent;
        view.attach_session_metadata(&metadata, None);
        assert_eq!(serde_json::to_value(view).unwrap()["isSubagent"], true);
    }

    #[test]
    fn reads_context_from_native_and_acp_session_metadata_without_turns() {
        use openbitfun_services_core::session::SessionMetadata;
        let mut metadata = SessionMetadata::new(
            "s".into(),
            "test".into(),
            "Standard".into(),
            "primary".into(),
        );
        let mut view = session_transcript_view("s", vec![], None, false);
        let legacy_view = serde_json::to_value(&view).unwrap();
        assert!(legacy_view.get("contextUsage").is_none());
        assert_eq!(
            serde_json::from_value::<SessionTranscriptView>(legacy_view).unwrap(),
            view
        );

        metadata.current_context_usage = Some(
            serde_json::from_value(serde_json::json!({
                "turnId": "turn-1", "inputTokens": 1200, "outputTokens": 300, "totalTokens": 1500,
                "source": "model_request", "timestamp": 42,
            }))
            .unwrap(),
        );
        view.attach_session_metadata(&metadata, None);
        assert_eq!(
            serde_json::to_value(&view).unwrap()["contextUsage"],
            serde_json::json!({ "used": 1200, "max": null })
        );

        metadata.agent_type = "acp:agent".into();
        metadata.custom_metadata = Some(serde_json::json!({
            "acpSessionOptions": { "contextUsage": { "used": 0, "size": 4096 } }
        }));
        view.attach_session_metadata(&metadata, None);
        assert_eq!(
            serde_json::to_value(&view).unwrap()["contextUsage"],
            serde_json::json!({ "used": 0, "max": 4096 })
        );
    }

    #[test]
    fn preserves_turn_agents_separately_from_the_current_session_and_legacy_turns() {
        use openbitfun_services_core::session::SessionMetadata;
        let mut design = history_turn(1, false);
        design.agent_type = Some("acp:claude-code".into());
        let mut plan = history_turn(2, false);
        plan.agent_type = Some("acp:agy".into());
        let turns = build_transcript_view(vec![history_turn(0, false), design, plan]);
        let legacy = serde_json::to_value(&turns[0]).unwrap();
        assert!(legacy.get("agentType").is_none());
        assert_eq!(
            serde_json::from_value::<TranscriptTurnView>(legacy).unwrap(),
            turns[0]
        );

        let metadata = SessionMetadata::new(
            "s".into(),
            "test".into(),
            "acp:codex".into(),
            "primary".into(),
        );
        let mut full = session_transcript_view("s", turns.clone(), None, false);
        full.attach_session_metadata(&metadata, None);
        let json = serde_json::to_value(&full).unwrap();
        assert_eq!(json["turns"][1]["agentType"], "acp:claude-code");
        assert_eq!(json["turns"][2]["agentType"], "acp:agy");
        assert_eq!(json["agentType"], "acp:codex");

        let mut delta = session_transcript_view("s", turns, full.cursor.as_deref(), false);
        delta.attach_session_metadata(&metadata, None);
        assert!(delta.turns.is_empty());
        assert_eq!(delta.agent_type.as_deref(), Some("acp:codex"));
    }

    fn history_turn(index: usize, in_progress: bool) -> RemoteChatHistoryTurn {
        RemoteChatHistoryTurn {
            turn_id: format!("turn-{index}"),
            turn_index: index,
            user_message_id: format!("user-{index}"),
            user_display_content: format!("question {index}"),
            user_timestamp_ms: 1_000 * (index as u64 + 1),
            is_in_progress: in_progress,
            status: if in_progress { "active" } else { "done" }.to_string(),
            start_time_ms: 1_000,
            rounds: vec![RemoteChatHistoryRound {
                id: "round-0".to_string(),
                start_time_ms: 1_100,
                end_time_ms: Some(2_500),
                effective_model_name: Some("model-a".to_string()),
                duration_ms: Some(1_400),
                ttft_ms: Some(300),
                attempt_count: Some(1),
                text_items: vec![
                    RemoteChatHistoryTextItem {
                        id: "text-sub".to_string(),
                        content: "subagent words".to_string(),
                        order_index: Some(3),
                        is_subagent: true,
                        parent_task_tool_id: Some("tool-task".to_string()),
                    },
                    RemoteChatHistoryTextItem {
                        id: "text-1".to_string(),
                        content: "answer".to_string(),
                        order_index: Some(1),
                        ..Default::default()
                    },
                    RemoteChatHistoryTextItem {
                        id: "text-empty".to_string(),
                        content: String::new(),
                        order_index: Some(5),
                        ..Default::default()
                    },
                ],
                thinking_items: vec![RemoteChatHistoryThinkingItem {
                    id: "think-1".to_string(),
                    content: "pondering".to_string(),
                    order_index: Some(0),
                    reasoning_kind: Some("summary".to_string()),
                    ..Default::default()
                }],
                tool_items: vec![RemoteChatHistoryToolItem {
                    id: "tool-task".to_string(),
                    name: "Task".to_string(),
                    subagent_session_id: Some("child-session".into()),
                    call: RemoteChatHistoryToolCall {
                        id: "call-1".to_string(),
                        input: serde_json::json!({"description": "look around"}),
                    },
                    result: Some(serde_json::json!({"ok": true})),
                    has_result: true,
                    success: Some(true),
                    result_for_assistant: Some("done".to_string()),
                    duration_ms: Some(30),
                    start_ms: 1_200,
                    order_index: Some(2),
                    ..Default::default()
                }],
            }],
            ..Default::default()
        }
    }

    #[test]
    fn ptc_counts_survive_transcript_summary_and_legacy_records() {
        for counts in [None, Some(serde_json::json!({"ExecCommand": 2, "Read": 1}))] {
            let mut history = history_turn(0, false);
            let item = &mut history.rounds[0].tool_items[0];
            item.name = "RunCode".into();
            let mut result = serde_json::json!({"output": "x".repeat(4000)});
            if let Some(counts) = &counts {
                result["__ptc_tool_counts"] = counts.clone();
            }
            item.result = Some(result);
            let mut turn = build_transcript_view(vec![history]).remove(0);
            let tool = turn
                .items
                .iter_mut()
                .find_map(|item| match item {
                    TranscriptItemView::Tool { tool, .. } => Some(tool),
                    _ => None,
                })
                .unwrap();
            summarize_tool(tool);
            let wire = serde_json::to_value(&*tool).unwrap();
            assert_eq!(wire.get("ptcToolCounts"), counts.as_ref());
            assert!(wire["result"].get("__ptc_tool_counts").is_none());
            assert_eq!(
                serde_json::from_value::<TranscriptToolView>(wire).unwrap(),
                *tool
            );
        }
    }

    #[test]
    fn transcript_user_presentation_survives_projection_and_old_wire_payloads() {
        let legacy = build_transcript_view(vec![history_turn(0, false)]).remove(0);
        let legacy_wire = serde_json::to_value(&legacy.user).unwrap();
        assert!(legacy_wire.get("composerPresentation").is_none());
        assert_eq!(
            serde_json::from_value::<TranscriptUserMessage>(legacy_wire).unwrap(),
            legacy.user
        );

        let presentation = serde_json::json!({"version": 1, "segments": [{
            "kind": "context",
            "context": {"type": "session-reference", "sessionId": "reference"}
        }]});
        let mut history = history_turn(0, false);
        history.user_composer_presentation = Some(presentation.clone());
        let projected = build_transcript_view(vec![history]).remove(0);
        let wire = serde_json::to_value(&projected.user).unwrap();
        assert_eq!(wire["composerPresentation"], presentation);
        assert_eq!(
            serde_json::from_value::<TranscriptUserMessage>(wire).unwrap(),
            projected.user
        );
    }

    #[test]
    fn view_orders_items_and_nests_subagent_work_under_its_call() {
        let view = build_transcript_view(vec![history_turn(0, false)]);
        let turn = &view[0];
        assert!(turn.settled);
        assert_eq!(turn.kind, "user_dialog");
        assert_eq!(turn.effective_model.as_deref(), Some("model-a"));
        assert_eq!(turn.duration_ms, Some(1_400));
        assert_eq!(turn.items.len(), 3);
        assert!(matches!(
            &turn.items[0],
            TranscriptItemView::Thinking { reasoning_kind: Some(kind), .. } if kind == "summary"
        ));
        assert!(
            matches!(&turn.items[1], TranscriptItemView::Text { text, .. } if text == "answer")
        );
        let TranscriptItemView::Tool { tool, .. } = &turn.items[2] else {
            panic!("tool item");
        };
        assert_eq!(tool.status, "completed");
        assert_eq!(tool.success, Some(true));
        assert_eq!(tool.result_for_assistant.as_deref(), Some("done"));
        assert_eq!(tool.subagent_items.len(), 1);
        let mut wire = serde_json::to_value(tool).unwrap();
        assert_eq!(wire["subagentSessionId"], "child-session");
        wire.as_object_mut().unwrap().remove("subagentSessionId");
        let legacy: TranscriptToolView = serde_json::from_value(wire).unwrap();
        assert!(legacy.subagent_session_id.is_none());
    }

    #[test]
    fn children_keep_order_and_match_the_first_parent_only() {
        let mut turn = history_turn(0, false);
        let round = &mut turn.rounds[0];
        let mut duplicate = round.tool_items[0].clone();
        duplicate.order_index = Some(4);
        round.tool_items.push(duplicate);
        for (parent, text, order) in [
            ("tool-task", "early", 0),
            ("missing", "orphan", 5),
            ("tool-task", "late", 6),
        ] {
            round.text_items.push(RemoteChatHistoryTextItem {
                id: text.into(),
                content: text.into(),
                is_subagent: true,
                parent_task_tool_id: Some(parent.into()),
                order_index: Some(order),
            });
        }
        let view = build_transcript_view(vec![turn]);
        let items = &view[0].items;
        assert_eq!(items.len(), 4);
        let TranscriptItemView::Tool { tool, .. } = &items[2] else {
            panic!("parent")
        };
        let ids: Vec<_> = tool
            .subagent_items
            .iter()
            .map(|child| match child {
                TranscriptItemView::Text { id, .. } => id.as_str(),
                _ => panic!("text child"),
            })
            .collect();
        assert_eq!(ids, ["early", "text-sub", "late"]);
        assert!(
            matches!(&items[3], TranscriptItemView::Tool { tool, .. } if tool.subagent_items.is_empty())
        );
    }

    #[test]
    fn view_wire_shape_is_camel_case_and_tagged() {
        let view = build_transcript_view(vec![history_turn(0, false)]);
        let json = serde_json::to_value(&view[0]).unwrap();
        assert_eq!(json["turnId"], "turn-0");
        assert_eq!(json["user"]["text"], "question 0");
        assert_eq!(json["items"][0]["kind"], "thinking");
        assert_eq!(json["items"][0]["reasoningKind"], "summary");
        assert_eq!(json["items"][2]["kind"], "tool");
        assert_eq!(json["items"][2]["tool"]["resultForAssistant"], "done");
        assert_eq!(json["items"][2]["tool"]["subagentItems"][0]["kind"], "text");
        // A client that predates a field reads the view back without it.
        let parsed: TranscriptTurnView = serde_json::from_value(serde_json::json!({
            "turnId": "t", "turnIndex": 0, "kind": "user_dialog", "status": "done",
            "settled": true, "user": {"id": "u", "text": "hi", "timestampMs": 1},
            "items": [{"kind": "text", "id": "x", "roundIndex": 0, "text": "yo"}],
            "startTimeMs": 1, "assistantTimestampMs": 2
        }))
        .unwrap();
        assert_eq!(parsed.items.len(), 1);
    }

    #[test]
    fn chat_messages_derive_from_the_view_without_subagent_or_empty_items() {
        let messages =
            chat_messages_from_transcript(build_transcript_view(vec![history_turn(0, false)]));
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content, "answer");
        assert_eq!(messages[1].thinking.as_deref(), Some("pondering"));
        assert_eq!(messages[1].timestamp, "2");
        let items = messages[1].items.as_ref().unwrap();
        assert_eq!(
            items
                .iter()
                .map(|item| item.item_type.as_str())
                .collect::<Vec<_>>(),
            ["thinking", "text", "tool"]
        );
        assert_eq!(
            items[2].tool.as_ref().unwrap().tool_input.as_ref().unwrap()["description"],
            "look around"
        );
    }

    #[test]
    fn cursor_returns_only_turns_after_the_last_settled_one() {
        let first = build_transcript_view(vec![history_turn(0, false), history_turn(1, true)]);
        let full = session_transcript_view("s", first, None, false);
        assert_eq!(full.mode, "full");
        assert_eq!(full.turns.len(), 2);
        let cursor = full.cursor.clone().expect("a settled turn gives a cursor");
        assert!(cursor.starts_with("tv1:0:"));

        // Turn 1 settles: the next read carries just that turn.
        let second = build_transcript_view(vec![history_turn(0, false), history_turn(1, false)]);
        let payload = second[1].items.as_ptr();
        let delta = session_transcript_view("s", second, Some(&cursor), false);
        assert_eq!(delta.turns[0].items.as_ptr(), payload);
        assert_eq!(delta.mode, "after");
        assert_eq!(delta.kept_through_index, Some(0));
        assert_eq!(delta.turns.len(), 1);
        assert!(delta.turns[0].settled);
        assert!(delta.cursor.as_deref().unwrap().starts_with("tv1:1:"));

        // Nothing new: the cursor survives an empty answer.
        let third = build_transcript_view(vec![history_turn(0, false), history_turn(1, false)]);
        let idle = session_transcript_view("s", third, delta.cursor.as_deref(), false);
        assert_eq!(idle.mode, "after");
        assert!(idle.turns.is_empty());
        assert_eq!(idle.cursor, delta.cursor);
    }

    #[test]
    fn a_rewritten_or_unknown_cursor_answers_with_the_full_window() {
        let turns = build_transcript_view(vec![history_turn(0, false)]);
        let cursor = session_transcript_view("s", turns, None, false)
            .cursor
            .unwrap();

        // The turn was rolled back and replaced by another with the same index.
        let mut replaced = history_turn(0, false);
        replaced.turn_id = "turn-other".to_string();
        let view = session_transcript_view(
            "s",
            build_transcript_view(vec![replaced]),
            Some(&cursor),
            true,
        );
        assert_eq!(view.mode, "full");
        assert!(view.has_earlier);

        // The turn was resumed: same id, no longer settled.
        let resumed = build_transcript_view(vec![history_turn(0, true)]);
        let view = session_transcript_view("s", resumed, Some(&cursor), false);
        assert_eq!(view.mode, "full");
        assert_eq!(view.cursor, None);

        for junk in ["", "tv0:0:abc:turn-0", "tv1:x:abc:turn-0", "tv1:0:abc:"] {
            let view = session_transcript_view(
                "s",
                build_transcript_view(vec![history_turn(0, false)]),
                Some(junk),
                false,
            );
            assert_eq!(view.mode, "full", "{junk}");
        }
    }

    #[test]
    fn user_image_refs_win_over_mobile_thumbnails() {
        let mut turn = history_turn(0, false);
        turn.user_images = vec![ChatImageAttachment {
            name: "thumb.jpg".to_string(),
            data_url: "data:image/jpeg;base64,AA".to_string(),
        }];
        let view = build_transcript_view(vec![turn.clone()]);
        assert_eq!(
            view[0].user.images[0].data_url.as_deref(),
            Some("data:image/jpeg;base64,AA")
        );
        turn.user_image_refs = vec![TranscriptImage {
            name: "shot.png".to_string(),
            data_url: None,
            image_path: Some("/tmp/shot.png".to_string()),
        }];
        let view = build_transcript_view(vec![turn]);
        assert_eq!(view[0].user.images.len(), 1);
        assert_eq!(
            view[0].user.images[0].image_path.as_deref(),
            Some("/tmp/shot.png")
        );
    }

    #[test]
    fn before_page_view_uses_before_mode_and_omits_cursor() {
        let turns = build_transcript_view(vec![history_turn(4, false), history_turn(5, false)]);
        let page = session_transcript_view_before("s", turns, true);
        assert_eq!(page.mode, "before");
        assert_eq!(page.kept_through_index, None);
        assert_eq!(page.cursor, None);
        assert!(page.has_earlier);
        assert_eq!(page.turns.len(), 2);
        assert_eq!(page.turns[0].turn_index, 4);
        assert_eq!(page.turns[1].turn_index, 5);
    }

    #[test]
    fn oversized_tool_results_are_bounded_while_preserving_genui_and_visualize() {
        let mut turn = history_turn(0, false);
        let huge_output = "中".repeat(20_000); // 60 KiB multi-byte UTF-8
        let huge_redundant = "x".repeat(12_000);
        let visualize_payload = format!(
            "{}\u{E200}visualize\u{E202}{{\"path\":\"artifacts/visualizations/a.html\"}}\u{E201}",
            "y".repeat(40_000)
        );
        let huge_genui_html = format!("<div>{}</div>", "z".repeat(60_000));
        turn.rounds[0].tool_items = vec![
            RemoteChatHistoryToolItem {
                id: "tool-exec".to_string(),
                name: "ExecCommand".to_string(),
                call: RemoteChatHistoryToolCall {
                    id: "c1".to_string(),
                    input: serde_json::json!({"cmd": "cargo test"}),
                },
                result: Some(serde_json::json!({"output": huge_output, "exit_code": 0})),
                has_result: true,
                success: Some(true),
                result_for_assistant: Some(huge_redundant),
                start_ms: 1,
                ..Default::default()
            },
            RemoteChatHistoryToolItem {
                id: "tool-vis".to_string(),
                name: "Write".to_string(),
                call: RemoteChatHistoryToolCall {
                    id: "c2".to_string(),
                    input: serde_json::json!({"file_path": "artifacts/visualizations/a.html"}),
                },
                result: Some(serde_json::json!({"output": visualize_payload})),
                has_result: true,
                success: Some(true),
                start_ms: 2,
                ..Default::default()
            },
            RemoteChatHistoryToolItem {
                id: "tool-genui".to_string(),
                name: "GenerativeUI".to_string(),
                call: RemoteChatHistoryToolCall {
                    id: "c3".to_string(),
                    input: serde_json::json!({}),
                },
                result: Some(serde_json::json!({"html": huge_genui_html})),
                has_result: true,
                success: Some(true),
                start_ms: 3,
                ..Default::default()
            },
        ];

        let view = build_transcript_view(vec![turn]);
        let tools: Vec<&TranscriptToolView> = view[0]
            .items
            .iter()
            .filter_map(|item| match item {
                TranscriptItemView::Tool { tool, .. } => Some(tool),
                _ => None,
            })
            .collect();
        assert_eq!(tools.len(), 3);

        // Oversized Bash output is cleanly truncated on a UTF-8 boundary and
        // redundant large result_for_assistant is omitted.
        let exec_output = tools[0].result.as_ref().unwrap()["output"]
            .as_str()
            .unwrap();
        assert!(exec_output.len() <= MAX_TRANSCRIPT_TOOL_RESULT_STRING_BYTES + 8);
        assert!(exec_output.ends_with("\n…"));
        assert_eq!(tools[0].result.as_ref().unwrap()["exit_code"], 0);
        assert!(tools[0].result_for_assistant.is_none());

        // Visualize directive payloads and GenUI HTML payloads are preserved intact.
        let vis_output = tools[1].result.as_ref().unwrap()["output"]
            .as_str()
            .unwrap();
        assert!(vis_output.contains('\u{E200}'));
        assert!(vis_output.len() > 40_000);
        let genui_output = tools[2].result.as_ref().unwrap()["html"].as_str().unwrap();
        assert_eq!(genui_output.len(), huge_genui_html.len());
    }

    #[test]
    fn computer_use_nested_tree_base64_and_cumulative_budget_are_bounded() {
        let mut turn = history_turn(0, false);
        let huge_base64 = "A".repeat(40_000);
        let huge_tree = (0..1_200)
            .map(|i| format!("AXButton#{i} label='item-{i}'"))
            .collect::<Vec<_>>()
            .join("\n");
        let many_entries = (0..200)
            .map(|i| serde_json::json!({ "k": format!("entry-{i}"), "body": "m".repeat(400) }))
            .collect::<Vec<_>>();
        turn.rounds[0].tool_items = vec![
            RemoteChatHistoryToolItem {
                id: "tool-cu".to_string(),
                name: "ComputerUse".to_string(),
                call: RemoteChatHistoryToolCall {
                    id: "c-cu".to_string(),
                    input: serde_json::json!({ "action": "snapshot" }),
                },
                result: Some(serde_json::json!({
                    "ok": true,
                    "data_base64": huge_base64,
                    "screenshot": {
                        "mime_type": "image/png",
                        "image_base64": "B".repeat(30_000),
                    },
                    "app_state": {
                        "tree_text": huge_tree,
                    },
                    "source_image_reference": format!("openbitfun://current-session/attachments/images/{}.jpg", "a".repeat(64)),
                })),
                has_result: true,
                success: Some(true),
                result_for_assistant: Some("C".repeat(15_000)),
                start_ms: 10,
                ..Default::default()
            },
            RemoteChatHistoryToolItem {
                id: "tool-wide".to_string(),
                name: "Search".to_string(),
                call: RemoteChatHistoryToolCall {
                    id: "c-wide".to_string(),
                    input: serde_json::json!({ "query": "foo" }),
                },
                result: Some(serde_json::json!({ "matches": many_entries })),
                has_result: true,
                success: Some(true),
                start_ms: 11,
                ..Default::default()
            },
        ];

        let view = build_transcript_view(vec![turn]);
        let tools: Vec<&TranscriptToolView> = view[0]
            .items
            .iter()
            .filter_map(|item| match item {
                TranscriptItemView::Tool { tool, .. } => Some(tool),
                _ => None,
            })
            .collect();
        assert_eq!(tools.len(), 2);

        // Raw base64 screenshot payloads are replaced with compact placeholders,
        // nested app_state.tree_text is recognized as display text so redundant
        // resultForAssistant is dropped, and the whole result stays bounded.
        let cu_res = tools[0].result.as_ref().unwrap();
        let mut summary = cu_res.clone();
        assert!(summarize_tool_result_value(&mut summary, &mut 0, true));
        assert_eq!(
            summary["source_image_reference"],
            cu_res["source_image_reference"]
        );
        assert_eq!(
            cu_res["source_image_reference"],
            format!(
                "openbitfun://current-session/attachments/images/{}.jpg",
                "a".repeat(64)
            )
        );
        assert_eq!(
            cu_res["data_base64"].as_str(),
            Some("[omitted binary payload]")
        );
        assert_eq!(
            cu_res["screenshot"]["image_base64"].as_str(),
            Some("[omitted binary payload]")
        );
        assert!(tools[0].result_for_assistant.is_none());
        let cu_serialized = serde_json::to_string(cu_res).unwrap();
        assert!(cu_serialized.len() <= MAX_TRANSCRIPT_TOOL_RESULT_TOTAL_BYTES + 2_048);

        // Wide arrays are capped in length and overall serialized size.
        let wide_res = tools[1].result.as_ref().unwrap();
        let matches = wide_res["matches"].as_array().unwrap();
        assert!(matches.len() <= MAX_TOOL_RESULT_ARRAY_ITEMS + 1);
        let wide_serialized = serde_json::to_string(wide_res).unwrap();
        assert!(wide_serialized.len() <= MAX_TRANSCRIPT_TOOL_RESULT_TOTAL_BYTES + 4_096);
    }

    #[test]
    fn a_summary_read_shortens_settled_results_and_says_so() {
        let tool =
            |name: &str, status: &str, result: serde_json::Value, assistant: Option<&str>| {
                TranscriptToolView {
                    id: name.to_string(),
                    name: name.to_string(),
                    input: serde_json::json!({"new_string": "n".repeat(4_000)}),
                    input_preview: None,
                    status: status.to_string(),
                    success: Some(true),
                    error: None,
                    result: Some(result),
                    result_for_assistant: assistant.map(str::to_string),
                    detail_omitted: false,
                    diff_stats: None,
                    ptc_tool_counts: None,
                    duration_ms: None,
                    start_ms: 1,
                    plan: None,
                    subagent_session_id: None,
                    subagent_model_id: None,
                    subagent_model_display_name: None,
                    subagent_items: Vec::new(),
                }
            };
        let long = "x".repeat(20_000);
        let cjk = "\u{4E2D}".repeat(4_000);
        let turn = |settled: bool| TranscriptTurnView {
            settled,
            items: vec![
                tool(
                    "Bash",
                    "completed",
                    serde_json::json!({"output": long, "exit_code": 3}),
                    Some(&long),
                ),
                tool(
                    "Read",
                    "completed",
                    serde_json::json!({"content": cjk}),
                    None,
                ),
                tool(
                    "LS",
                    "completed",
                    serde_json::json!((0..100).collect::<Vec<u32>>()),
                    None,
                ),
                tool(
                    "GenUI",
                    "completed",
                    serde_json::json!({"html": long}),
                    None,
                ),
                tool(
                    "mcp__x__y",
                    "completed",
                    serde_json::json!({"content": long}),
                    None,
                ),
                tool(
                    "Fig",
                    "completed",
                    serde_json::json!({"output": format!("\u{E200}{long}")}),
                    None,
                ),
                tool(
                    "Short",
                    "completed",
                    serde_json::json!({"output": "ok"}),
                    None,
                ),
                tool("Now", "running", serde_json::json!({"output": long}), None),
            ]
            .into_iter()
            .map(|tool| TranscriptItemView::Tool {
                round_index: 0,
                tool,
            })
            .collect(),
            ..build_transcript_view(vec![RemoteChatHistoryTurn::default()]).remove(0)
        };
        let mut view = SessionTranscriptView {
            is_subagent: false,
            agent_type: None,
            external_history: None,
            session_id: "s".into(),
            mode: "full".into(),
            kept_through_index: None,
            turns: vec![turn(true), turn(false)],
            cursor: None,
            has_earlier: false,
            prompt_suggestion: None,
            context_usage: None,
        };
        let untouched = view.turns[1].clone();
        view.summarize_tool_results();
        assert_eq!(
            view.turns[1], untouched,
            "a turn still running is read whole"
        );
        let tools: Vec<&TranscriptToolView> = view.turns[0]
            .items
            .iter()
            .filter_map(|item| match item {
                TranscriptItemView::Tool { tool, .. } => Some(tool),
                _ => None,
            })
            .collect();
        let omitted: Vec<&str> = tools
            .iter()
            .filter(|tool| tool.detail_omitted)
            .map(|tool| tool.name.as_str())
            .collect();
        assert_eq!(omitted, ["Bash", "Read", "LS", "Fig", "Short"]);
        let bash = tools[0];
        assert_eq!(bash.result.as_ref().unwrap()["exit_code"], 3);
        assert!(
            bash.result.as_ref().unwrap()["output"]
                .as_str()
                .unwrap()
                .len()
                < 300
        );
        assert!(bash.result_for_assistant.is_none());
        assert!(
            tools[1].result.as_ref().unwrap()["content"]
                .as_str()
                .unwrap()
                .len()
                < 300
        );
        assert_eq!(
            tools[2].result.as_ref().unwrap().as_array().unwrap().len(),
            8
        );
        // Long inputs become previews; their line counts were taken first.
        assert!(bash.input["new_string"].as_str().unwrap().len() < 300);
        assert_eq!(
            bash.diff_stats, None,
            "an input without an old text is not an edit"
        );
        let json = serde_json::to_value(tools[6]).unwrap();
        assert_eq!(json["detailOmitted"], true);
        assert!(json.get("diffStats").is_none());
        // An answer from a host that never shortens reads as whole.
        let mut legacy = serde_json::to_value(bash).unwrap();
        legacy.as_object_mut().unwrap().remove("detailOmitted");
        let legacy: TranscriptToolView = serde_json::from_value(legacy).unwrap();
        assert!(!legacy.detail_omitted);
    }

    #[test]
    fn diff_stats_count_like_the_ui_from_the_whole_input() {
        let stats = |input: serde_json::Value| diff_stats_of(&input).map(|s| (s.added, s.removed));
        // A unified patch: +/- lines, file headers skipped.
        let patch = "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n";
        assert_eq!(stats(serde_json::json!({ "patch": patch })), Some((2, 1)));
        // Without hunks a "diff" key is not a patch.
        assert_eq!(stats(serde_json::json!({ "diff": "+x" })), None);
        // Before/after texts: a line multiset match, as `diffStatsOf` does.
        assert_eq!(
            stats(serde_json::json!({ "old_string": "a\nb\nb\nc", "new_string": "b\nc\nd\nd\ne" })),
            Some((3, 2))
        );
        assert_eq!(
            stats(serde_json::json!({ "oldString": "", "newString": "x" })),
            None
        );
        assert_eq!(
            stats(serde_json::json!({ "old_text": "same", "new_text": "same" })),
            Some((0, 0))
        );
        // Multi-byte inputs at the UTF-16 limit still use exact counts.
        let old = "中".repeat(50_000);
        let new = "🌱".repeat(25_000);
        assert_eq!(
            stats(serde_json::json!({ "old_text": old, "new_text": new })),
            Some((1, 1))
        );
        assert_eq!(
            stats(serde_json::json!({ "old_text": old, "new_text": new + "x" })),
            Some((0, 0))
        );
        // Over 100k UTF-16 units: line counts only.
        let big_old = "\u{4E2D}\n".repeat(30_000);
        let big_new = "\u{4E2D}\n".repeat(80_000);
        assert_eq!(
            stats(serde_json::json!({ "old_string": big_old, "new_string": big_new })),
            Some((50_000, 0))
        );
        // A write counts its content's lines; blank content counts nothing.
        assert_eq!(
            stats(serde_json::json!({ "file_path": "a", "content": "1\n2\n3" })),
            Some((3, 0))
        );
        assert_eq!(stats(serde_json::json!({ "content": "   " })), None);
        assert_eq!(stats(serde_json::json!("text")), None);
    }

    #[test]
    fn a_summary_read_counts_edits_before_it_shortens_their_input() {
        let new_text = (0..200)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let edit = TranscriptToolView {
            id: "e".into(),
            name: "Edit".into(),
            input: serde_json::json!({
                "file_path": "/repo/src/main.rs",
                "old_string": "line 0",
                "new_string": new_text,
            }),
            input_preview: None,
            status: "completed".into(),
            success: Some(true),
            error: None,
            result: None,
            result_for_assistant: None,
            detail_omitted: false,
            diff_stats: None,
            ptc_tool_counts: None,
            duration_ms: None,
            start_ms: 1,
            plan: None,
            subagent_session_id: None,
            subagent_model_id: None,
            subagent_model_display_name: None,
            subagent_items: Vec::new(),
        };
        let mut tool = edit.clone();
        summarize_tool(&mut tool);
        assert_eq!(
            tool.diff_stats,
            Some(TranscriptDiffStats {
                added: 199,
                removed: 0
            })
        );
        assert!(tool.detail_omitted);
        assert_eq!(tool.input["file_path"], "/repo/src/main.rs");
        assert_eq!(tool.input["old_string"], "line 0");
        assert!(tool.input["new_string"].as_str().unwrap().len() < 300);
        let wire = serde_json::to_value(&tool).unwrap();
        assert_eq!(
            wire["diffStats"],
            serde_json::json!({ "added": 199, "removed": 0 })
        );
        // A whole read keeps the input and leaves the counting to the client.
        assert_eq!(serde_json::to_value(&edit).unwrap().get("diffStats"), None);
    }

    #[test]
    fn subagent_metadata_survives_summary_and_legacy_deserialization() {
        let mut turn = history_turn(0, false);
        let item = &mut turn.rounds[0].tool_items[0];
        item.name = "AgentSpawn".into();
        item.subagent_session_id = Some("child-session-42".into());
        item.subagent_model_id = Some("deepseek-flash".into());
        item.subagent_model_display_name = Some("DeepSeek Flash".into());

        let mut projected = build_transcript_view(vec![turn]).remove(0);
        let tool = projected
            .items
            .iter_mut()
            .find_map(|entry| match entry {
                TranscriptItemView::Tool { tool, .. } => Some(tool),
                _ => None,
            })
            .unwrap();
        summarize_tool(tool);
        assert_eq!(
            tool.subagent_session_id.as_deref(),
            Some("child-session-42")
        );
        assert_eq!(tool.subagent_model_id.as_deref(), Some("deepseek-flash"));
        assert_eq!(
            tool.subagent_model_display_name.as_deref(),
            Some("DeepSeek Flash")
        );

        let mut wire = serde_json::to_value(&*tool).unwrap();
        assert_eq!(wire["subagentSessionId"], "child-session-42");
        assert_eq!(wire["subagentModelId"], "deepseek-flash");
        assert_eq!(wire["subagentModelDisplayName"], "DeepSeek Flash");

        // Legacy payload without subagent metadata still deserializes cleanly.
        let obj = wire.as_object_mut().unwrap();
        obj.remove("subagentSessionId");
        obj.remove("subagentModelId");
        obj.remove("subagentModelDisplayName");
        let legacy: TranscriptToolView = serde_json::from_value(wire).unwrap();
        assert_eq!(legacy.subagent_session_id, None);
        assert_eq!(legacy.subagent_model_id, None);
        assert_eq!(legacy.subagent_model_display_name, None);
    }

    fn timed_round(
        duration_ms: Option<u64>,
        ttft_ms: Option<u64>,
        attempt_count: Option<u32>,
    ) -> RemoteChatHistoryRound {
        RemoteChatHistoryRound {
            id: "round".into(),
            start_time_ms: 1_100,
            end_time_ms: Some(2_500),
            duration_ms,
            ttft_ms,
            attempt_count,
            effective_model_name: Some("model-a".into()),
            ..Default::default()
        }
    }

    #[test]
    fn turn_timing_sums_model_time_and_reads_the_first_round_ttft() {
        let mut turn = history_turn(0, false);
        turn.rounds = vec![
            timed_round(Some(1_000), Some(300), Some(1)),
            timed_round(Some(2_000), Some(120), None),
        ];
        let projected = build_transcript_view(vec![turn]).remove(0);
        assert_eq!(
            projected.timing,
            Some(TranscriptTurnTiming {
                ttft_ms: Some(300),
                model_time_ms: Some(3_000),
            }),
            "TTFT is the first model round's; the rate denominator sums every round"
        );
        let wire = serde_json::to_value(&projected).unwrap();
        assert_eq!(
            wire["timing"],
            serde_json::json!({ "ttftMs": 300, "modelTimeMs": 3000 })
        );
    }

    #[test]
    fn a_retried_round_keeps_ttft_but_omits_the_aggregate_model_time() {
        let mut turn = history_turn(0, false);
        turn.rounds = vec![
            timed_round(Some(1_000), Some(300), Some(2)),
            timed_round(Some(2_000), Some(120), Some(1)),
        ];
        let projected = build_transcript_view(vec![turn]).remove(0);
        assert_eq!(
            projected.timing,
            Some(TranscriptTurnTiming {
                ttft_ms: Some(300),
                model_time_ms: None,
            }),
            "timing covers the accepted attempt while tokens cover all attempts"
        );
    }

    #[test]
    fn missing_round_timing_is_omitted_and_legacy_payloads_deserialize() {
        let mut turn = history_turn(0, false);
        turn.rounds = vec![timed_round(None, None, None)];
        let projected = build_transcript_view(vec![turn]).remove(0);
        assert_eq!(projected.timing, None);
        let wire = serde_json::to_value(&projected).unwrap();
        assert!(
            wire.get("timing").is_none(),
            "a turn without usable timing never travels a fake zero"
        );
        // A record written before the field existed still reads.
        let restored: TranscriptTurnView = serde_json::from_value(wire).unwrap();
        assert_eq!(restored.timing, None);
        // An untimed turn with no rounds at all also omits the field.
        let empty = build_transcript_view(vec![RemoteChatHistoryTurn::default()]).remove(0);
        assert_eq!(empty.timing, None);
    }
}
