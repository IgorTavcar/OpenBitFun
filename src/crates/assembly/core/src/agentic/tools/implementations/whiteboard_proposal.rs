//! Propose a change to the immutable objects supplied by this whiteboard turn.
use crate::agentic::tools::framework::{
    Tool, ToolExposure, ToolRenderOptions, ToolResult, ToolUseContext,
};
#[cfg(feature = "tools-miniapp")]
use crate::miniapp::agent_context::owned_agent_context_file;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use openbitfun_product_domains::product_control::validate_operation_arguments;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub struct WhiteboardProposalTool;

fn objects(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}
fn rows(item: Value) -> Value {
    json!({"type":"array","items":item})
}

fn proposal_schema() -> Value {
    let id = json!({"type":"string","minLength":1});
    let text = json!({"type":"string"});
    let order = json!({"type":"integer","minimum":1});
    let note = objects(
        json!({"id":id,"text":text,"group":text,"order":order}),
        &["id"],
    );
    let drawing = objects(
        json!({"id":id,"text":text,"shape":{"enum":["rectangle","ellipse","diamond"]},
        "strokeColor":text,"backgroundColor":text,"from":id,"to":id}),
        &["id"],
    );
    let creates = objects(
        json!({
            "notes":rows(objects(json!({"ref":id,"text":id,"group":text,"order":order}), &["ref","text"])),
            "arrows":rows(objects(json!({"from":id,"to":id,"label":text}), &["from","to"])), "mermaid":id
        }),
        &[],
    );
    objects(
        json!({"summary":id,"boardEdits":rows(note),"drawingEdits":rows(drawing),"boardCreates":creates}),
        &["summary"],
    )
}

#[cfg(any(test, feature = "tools-miniapp"))]
fn validate(input: &Value, snapshot: &str) -> Result<(), String> {
    let rows = snapshot
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(serde_json::from_str)
        .collect::<Result<Vec<Value>, _>>()
        .map_err(|_| "Invalid whiteboard snapshot")?;
    validate_rows(input, &rows)
}

fn validate_rows(input: &Value, rows: &[Value]) -> Result<(), String> {
    validate_operation_arguments(&proposal_schema(), Some(input))?;
    let mut captured = HashMap::new();
    for obj in rows {
        let id = obj["id"].as_str().ok_or("Missing object ID")?;
        if captured.insert(id, obj).is_some() {
            return Err(format!("Duplicate object ID {id}"));
        }
    }
    let mut touched = HashSet::new();
    let mut changes = 0;
    let bindable = |obj: &Value| {
        matches!(
            obj["type"].as_str(),
            Some("note" | "rectangle" | "ellipse" | "diamond")
        )
    };
    for field in ["boardEdits", "drawingEdits"] {
        for edit in input[field].as_array().into_iter().flatten() {
            let id = edit["id"].as_str().unwrap_or_default();
            let obj = captured
                .get(id)
                .ok_or_else(|| format!("Unknown object {id}. Read the current snapshot."))?;
            let kind = obj["type"].as_str().unwrap_or_default();
            if !touched.insert(id) || edit.as_object().is_none_or(|e| e.len() < 2) {
                return Err(format!("Repeated or empty edit for {id}"));
            }
            if field == "boardEdits" && kind != "note" {
                return Err(format!("{id} is not a sticky note"));
            }
            if field == "drawingEdits" {
                let shape = matches!(kind, "rectangle" | "ellipse" | "diamond");
                if kind == "note"
                    || (!shape
                        && (edit.get("shape").is_some() || edit.get("backgroundColor").is_some()))
                    || (!shape && !matches!(kind, "arrow" | "text") && edit.get("text").is_some())
                {
                    return Err(format!("Incompatible drawing edit for {id} ({kind})"));
                }
                for color in ["backgroundColor", "strokeColor"]
                    .iter()
                    .filter_map(|k| edit[*k].as_str())
                {
                    if color != "transparent"
                        && !color.strip_prefix('#').is_some_and(|c| {
                            matches!(c.len(), 3 | 6) && c.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    {
                        return Err(format!(
                            "Invalid color {color}, use a hex color or transparent"
                        ));
                    }
                }
                if edit.get("from").is_some() || edit.get("to").is_some() {
                    let from = edit["from"].as_str().or(obj["startBinding"].as_str());
                    let to = edit["to"].as_str().or(obj["endBinding"].as_str());
                    if kind != "arrow"
                        || from == to
                        || ![from, to].iter().all(|id| {
                            id.and_then(|v| captured.get(v).copied())
                                .is_some_and(bindable)
                        })
                    {
                        return Err(format!(
                            "Select the arrow {id} and both endpoint modules or notes"
                        ));
                    }
                }
            }
            changes += 1;
        }
    }
    let creates = &input["boardCreates"];
    let mut refs: HashSet<&str> = captured.keys().copied().collect();
    for note in creates["notes"].as_array().into_iter().flatten() {
        if !refs.insert(note["ref"].as_str().unwrap_or_default()) {
            return Err("New note refs must be unique".into());
        }
        changes += 1;
    }
    for arrow in creates["arrows"].as_array().into_iter().flatten() {
        let from = arrow["from"].as_str().unwrap_or_default();
        let to = arrow["to"].as_str().unwrap_or_default();
        if from == to
            || ![from, to]
                .iter()
                .all(|id| refs.contains(*id) && captured.get(*id).copied().is_none_or(bindable))
        {
            return Err("Use two distinct captured modules or new note refs for each arrow".into());
        }
        changes += 1;
    }
    if changes == 0
        && creates["mermaid"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err("Include at least one edit or creation".into());
    }
    Ok(())
}

#[async_trait]
impl Tool for WhiteboardProposalTool {
    fn name(&self) -> &str {
        "ProposeWhiteboardChanges"
    }
    fn default_exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }
    async fn description(&self) -> OpenBitFunResult<String> {
        Ok("Stage a complete proposal for the current whiteboard. boardEdits update captured sticky notes. drawingEdits rename text or bound labels, change module shape/colors, or reconnect an existing arrow by id and from/to. boardCreates adds notes with unique refs, arrows between refs or existing modules, or an editable Mermaid flowchart. The latest successful proposal is shown for review; only the user can apply it.".into())
    }
    async fn is_available_in_context(&self, ctx: Option<&ToolUseContext>) -> bool {
        ctx.is_some_and(|ctx| {
            ctx.runtime_tool_restrictions
                .miniapp_context_scope
                .is_some()
        })
    }
    fn short_description(&self) -> String {
        "Whiteboard: Prepare edits for review.".into()
    }
    fn input_schema(&self) -> Value {
        proposal_schema()
    }
    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {"proposal": proposal_schema()},
            "required": ["proposal"]
        })
    }
    fn is_readonly(&self) -> bool {
        true
    }
    fn is_concurrency_safe(&self, _: Option<&Value>) -> bool {
        false
    }
    fn render_tool_use_message(&self, _: &Value, _: &ToolRenderOptions) -> String {
        "Prepare whiteboard proposal".into()
    }
    fn render_tool_result_message(&self, _: &Value) -> String {
        "Whiteboard proposal ready for review".into()
    }
    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        #[cfg(not(feature = "tools-miniapp"))]
        return Err(OpenBitFunError::tool(
            "Attach a whiteboard to this turn first",
        ));
        #[cfg(feature = "tools-miniapp")]
        {
            let snapshot = context
                .runtime_tool_restrictions
                .miniapp_context_scope
                .as_deref()
                .and_then(|scope| {
                    owned_agent_context_file(
                        scope,
                        "builtin-mind-map",
                        context.session_id.as_deref()?,
                        context.dialog_turn_id.as_deref()?,
                        "objects.jsonl",
                    )
                })
                .ok_or_else(|| {
                    OpenBitFunError::Tool("A current personal whiteboard turn is required".into())
                })?;
            validate(input, &snapshot).map_err(OpenBitFunError::Tool)?;
            Ok(vec![ToolResult::Result {
                data: json!({"proposal":input}),
                result_for_assistant: Some(
                    "Proposal prepared for user review. The canvas has not changed.".into(),
                ),
                image_attachments: None,
            }])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposal_is_scoped_to_the_captured_objects_and_new_refs() {
        let snapshot = "{\"id\":\"a\",\"type\":\"note\"}\n{\"id\":\"b\",\"type\":\"rectangle\"}";
        let proposal = json!({"summary":"Connect ideas","boardCreates":{"notes":[{"ref":"c","text":"Idea"}],"arrows":[{"from":"a","to":"c"}]},"drawingEdits":[{"id":"b","shape":"ellipse"}]});
        assert!(validate(&proposal, snapshot).is_ok());
        assert!(validate(&proposal, "").is_err());
        assert!(validate(&json!({"summary":"No change"}), snapshot).is_err());
        assert!(validate(
            &json!({"summary":"Bad","boardEdits":[{"id":"b","text":"wrong"}]}),
            snapshot
        )
        .is_err());
    }
}
