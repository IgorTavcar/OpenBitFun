//! Product deferred-tool loaded-spec state owner.

use crate::agentic::core::{Message, MessageContent};
use openbitfun_agent_tools::{
    collect_loaded_deferred_tool_specs, GetToolSpecLoadObservation, LoadedDeferredToolSpec,
};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProductLoadedDeferredToolSpecs {
    loaded_specs: Vec<LoadedDeferredToolSpec>,
}

impl ProductLoadedDeferredToolSpecs {
    pub(crate) fn from_messages(messages: &[Message], deferred_tools: &[String]) -> Self {
        let deferred_names = deferred_tools
            .iter()
            .map(String::as_str)
            .collect::<std::collections::HashSet<_>>();
        let mut loaded_by_name = BTreeMap::new();
        for message in messages {
            let observations = get_tool_spec_load_observations(message);
            if !observations.is_empty() {
                for spec in collect_loaded_deferred_tool_specs(
                    &observations,
                    deferred_tools,
                    crate::agentic::tools::registry::GET_TOOL_SPEC_TOOL_NAME,
                ) {
                    loaded_by_name.insert(spec.tool_name.clone(), spec);
                }
            }
            let is_ptc_run_code = matches!(
                &message.content,
                MessageContent::ToolResult { tool_name, .. } if tool_name == "RunCode"
            );
            if is_ptc_run_code {
                for spec in &message.metadata.ptc_loaded_deferred_tool_specs {
                    if deferred_names.contains(spec.tool_name.as_str()) {
                        loaded_by_name.insert(spec.tool_name.clone(), spec.clone());
                    }
                }
            }
            if let MessageContent::ToolResult {
                tool_name,
                result,
                is_error: false,
                ..
            } = &message.content
            {
                if tool_name != "RunCode" {
                    continue;
                }
                if let Some(specs) = result
                    .get("__ptc_loaded_deferred_tool_specs")
                    .cloned()
                    .and_then(|value| {
                        serde_json::from_value::<Vec<LoadedDeferredToolSpec>>(value).ok()
                    })
                {
                    for spec in specs {
                        if deferred_names.contains(spec.tool_name.as_str()) {
                            loaded_by_name.insert(spec.tool_name.clone(), spec);
                        }
                    }
                }
            }
        }

        Self {
            loaded_specs: loaded_by_name.into_values().collect(),
        }
    }

    #[cfg(test)]
    fn is_loaded(&self, tool_name: &str) -> bool {
        self.loaded_specs
            .iter()
            .any(|spec| spec.tool_name == tool_name)
    }

    pub(crate) fn into_loaded_specs(self) -> Vec<LoadedDeferredToolSpec> {
        self.loaded_specs
    }
}

pub(crate) fn collect_product_loaded_deferred_tool_specs(
    messages: &[Message],
    deferred_tools: &[String],
) -> Vec<LoadedDeferredToolSpec> {
    ProductLoadedDeferredToolSpecs::from_messages(messages, deferred_tools).into_loaded_specs()
}

fn get_tool_spec_load_observations(message: &Message) -> Vec<GetToolSpecLoadObservation<'_>> {
    let MessageContent::ToolResult {
        tool_name,
        result,
        is_error: false,
        ..
    } = &message.content
    else {
        return Vec::new();
    };
    if tool_name != crate::agentic::tools::registry::GET_TOOL_SPEC_TOOL_NAME {
        return Vec::new();
    }

    let batch = result.get("results");
    let items = match batch {
        Some(value) => value.as_array().map(Vec::as_slice).unwrap_or_default(),
        None => std::slice::from_ref(result),
    };
    items
        .iter()
        .filter(|item| {
            // A hint must not outlive the full definition after context compression.
            // Historical single results only guaranteed a name and generation.
            batch.is_none()
                || (item["status"] == "loaded"
                    && item["description"].is_string()
                    && item["input_schema"].is_object()
                    && item["spec_fingerprint"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty()))
        })
        .map(|item| GetToolSpecLoadObservation {
            spec_fingerprint: item["spec_fingerprint"].as_str(),
            tool_name,
            loaded_tool_name: item["tool_name"].as_str(),
            catalog_generation: item["catalog_generation"].as_u64(),
            is_error: false,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{collect_product_loaded_deferred_tool_specs, ProductLoadedDeferredToolSpecs};
    use crate::agentic::core::{Message, ToolCall, ToolResult};
    use crate::agentic::session::ContextCompressor;
    use openbitfun_agent_tools::{
        resolve_get_tool_spec_execution_plan, validate_deferred_tool_usage,
        GetToolSpecExecutionPlan, GET_TOOL_SPEC_TOOL_NAME,
    };
    use serde_json::json;

    fn loaded_spec(tool_name: &str) -> openbitfun_agent_tools::LoadedDeferredToolSpec {
        openbitfun_agent_tools::LoadedDeferredToolSpec {
            tool_name: tool_name.to_string(),
            catalog_generation: 42,
            spec_fingerprint: None,
        }
    }

    #[test]
    fn compaction_drops_receipt_without_blocking_deferred_execution() {
        let deferred_tools = vec!["Cron".to_string()];
        let input = json!({ "tool_name": "Cron" });
        let spec_result = Message::tool_result(ToolResult {
            tool_id: "load-cron".to_string(),
            tool_name: GET_TOOL_SPEC_TOOL_NAME.to_string(),
            effective_tool_name: None,
            result: json!({
                "tool_name": "Cron",
                "catalog_generation": 42,
                "description": "Manage scheduled jobs.",
                "input_schema": { "type": "object", "properties": { "action": { "enum": ["list"] } } },
            }),
            result_for_assistant: None,
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });
        let history = vec![
            Message::user("Check the scheduled jobs.".to_string()),
            Message::assistant_with_tools(
                String::new(),
                vec![ToolCall {
                    tool_id: "load-cron".to_string(),
                    tool_name: GET_TOOL_SPEC_TOOL_NAME.to_string(),
                    arguments: input.clone(),
                    raw_arguments: None,
                    is_error: false,
                    parse_error: None,
                    recovered_from_truncation: false,
                    repair_kind: Default::default(),
                }],
            ),
            spec_result.clone(),
        ];
        let compressor = ContextCompressor::new();

        // The same summary may be generated with or without a retained tool
        // result. Only the actual retained result is an execution receipt.
        for (recent_tokens, retains_spec) in [(0, false), (10_000, true)] {
            let plan = compressor
                .plan_compression("session", &history, 128_000, recent_tokens)
                .unwrap()
                .unwrap();
            let mut compressed = compressor
                .compress_plan_with_contract(
                    "session",
                    plan,
                    None,
                    "The Cron definition was loaded with GetToolSpec earlier.".to_string(),
                )
                .unwrap()
                .messages;
            let loaded = collect_product_loaded_deferred_tool_specs(&compressed, &deferred_tools);
            let admission = validate_deferred_tool_usage(
                "Cron",
                &deferred_tools,
                &loaded,
                42,
                None,
                GET_TOOL_SPEC_TOOL_NAME,
            );
            let names = loaded
                .iter()
                .map(|spec| spec.tool_name.clone())
                .collect::<Vec<_>>();
            let reload_plan = resolve_get_tool_spec_execution_plan(&input, &names).unwrap();

            if retains_spec {
                assert_eq!(loaded, vec![loaded_spec("Cron")]);
                assert!(admission.is_ok());
                assert!(matches!(
                    reload_plan,
                    GetToolSpecExecutionPlan::DuplicateLoad(_)
                ));
            } else {
                assert!(loaded.is_empty());
                admission.expect("a missing loaded-spec receipt must not block deferred execution");
                assert!(matches!(
                    reload_plan,
                    GetToolSpecExecutionPlan::LoadDetail { tool_name: "Cron" }
                ));

                // Reading the definition again restores the receipt and avoids a
                // redundant load, while execution was already allowed above.
                compressed.push(spec_result.clone());
                let reloaded =
                    collect_product_loaded_deferred_tool_specs(&compressed, &deferred_tools);
                validate_deferred_tool_usage(
                    "Cron",
                    &deferred_tools,
                    &reloaded,
                    42,
                    None,
                    GET_TOOL_SPEC_TOOL_NAME,
                )
                .expect("a fresh spec should remain valid after compaction");
            }
        }
    }

    #[test]
    fn batch_receipts_require_retained_definitions_and_preserve_message_order() {
        let tools = vec!["Cron".into(), "WebFetch".into(), "Read".into()];
        let message = |result, is_error| {
            Message::tool_result(ToolResult {
                tool_id: "batch".into(),
                tool_name: GET_TOOL_SPEC_TOOL_NAME.into(),
                effective_tool_name: None,
                result,
                result_for_assistant: None,
                is_error,
                duration_ms: None,
                image_attachments: None,
            })
        };
        let item = |name: &str, status: &str| {
            json!({
                "tool_name": name, "status": status, "description": "test", "input_schema": {"type": "object"},
                "catalog_generation": 42, "spec_fingerprint": "new",
            })
        };
        let data = json!({"results": [
            item("Cron", "loaded"), item("WebFetch", "loaded"), item("Hidden", "loaded"),
            {"tool_name": "Read", "status": "loaded", "catalog_generation": 42, "spec_fingerprint": "partial"}
        ]});
        let batch = message(data.clone(), false);
        let hints = message(
            json!({"results": [
                item("Cron", "already_loaded"), item("WebFetch", "already_available"),
                item("Read", "unavailable"), item("Read", "deferred_by_budget"), item("Read", "error")
            ]}),
            false,
        );
        let legacy = message(
            json!({"tool_name": "Cron", "catalog_generation": 41}),
            false,
        );
        let collect =
            |messages: &[Message]| collect_product_loaded_deferred_tool_specs(messages, &tools);
        assert!(collect(&[message(data, true), hints.clone()]).is_empty());
        let loaded = collect(&[legacy.clone(), batch.clone(), hints.clone()]);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].tool_name, "Cron");
        assert_eq!(loaded[1].tool_name, "WebFetch");
        assert!(loaded
            .iter()
            .all(|spec| spec.spec_fingerprint.as_deref() == Some("new")));
        assert_eq!(collect(&[batch.clone(), legacy])[0].catalog_generation, 41);

        let history = vec![
            Message::user("Check tools".into()),
            Message::assistant_with_tools(
                String::new(),
                vec![ToolCall {
                    tool_id: "batch".into(),
                    tool_name: GET_TOOL_SPEC_TOOL_NAME.into(),
                    arguments: json!({"tool_names": ["Cron", "WebFetch"]}),
                    raw_arguments: None,
                    is_error: false,
                    parse_error: None,
                    recovered_from_truncation: false,
                    repair_kind: Default::default(),
                }],
            ),
            batch,
        ];
        let compressor = ContextCompressor::new();
        for (recent_tokens, count) in [(0, 0), (10_000, 2)] {
            let plan = compressor
                .plan_compression("session", &history, 128_000, recent_tokens)
                .unwrap()
                .unwrap();
            let mut compressed = compressor
                .compress_plan_with_contract(
                    "session",
                    plan,
                    None,
                    "Cron and WebFetch were loaded.".into(),
                )
                .unwrap()
                .messages;
            compressed.push(hints.clone());
            assert_eq!(collect(&compressed).len(), count);
        }
    }

    #[test]
    fn product_loaded_spec_state_collects_visible_get_tool_spec_results() {
        let visible_get_tool_spec_result = Message::tool_result(ToolResult {
            tool_id: "tool-1".to_string(),
            tool_name: "GetToolSpec".to_string(),
            effective_tool_name: None,
            result: json!({
                "tool_name": "WebFetch",
                "spec_fingerprint": "tool-definition",
                "catalog_generation": 42,
            }),
            result_for_assistant: None,
            is_error: false,
            duration_ms: Some(1),
            image_attachments: None,
        });
        let hidden_get_tool_spec_result = Message::tool_result(ToolResult {
            tool_id: "tool-2".to_string(),
            tool_name: "GetToolSpec".to_string(),
            effective_tool_name: None,
            result: json!({
                "tool_name": "Read",
                "catalog_generation": 42,
            }),
            result_for_assistant: None,
            is_error: false,
            duration_ms: Some(1),
            image_attachments: None,
        });
        let failed_get_tool_spec_result = Message::tool_result(ToolResult {
            tool_id: "tool-3".to_string(),
            tool_name: "GetToolSpec".to_string(),
            effective_tool_name: None,
            result: json!({
                "tool_name": "GetFileDiff",
                "catalog_generation": 42,
            }),
            result_for_assistant: None,
            is_error: true,
            duration_ms: Some(1),
            image_attachments: None,
        });

        let loaded_specs = collect_product_loaded_deferred_tool_specs(
            &[
                visible_get_tool_spec_result,
                hidden_get_tool_spec_result,
                failed_get_tool_spec_result,
            ],
            &["WebFetch".to_string(), "GetFileDiff".to_string()],
        );

        assert_eq!(
            loaded_specs,
            vec![openbitfun_agent_tools::LoadedDeferredToolSpec {
                spec_fingerprint: Some("tool-definition".into()),
                ..loaded_spec("WebFetch")
            }]
        );
    }

    #[test]
    fn product_loaded_spec_state_dedupes_and_filters_results() {
        let loaded_specs = collect_product_loaded_deferred_tool_specs(
            &[
                Message::tool_result(ToolResult {
                    tool_id: "tool-1".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "WebFetch",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-2".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "WebFetch",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-3".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "Worktree",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-4".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "Read",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-5".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "GetFileDiff",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: true,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-6".to_string(),
                    tool_name: "GetToolSpec".to_string(),
                    effective_tool_name: None,
                    result: json!({
                        "tool_name": 42,
                    }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
                Message::tool_result(ToolResult {
                    tool_id: "tool-7".to_string(),
                    tool_name: "Read".to_string(),
                    effective_tool_name: None,
                    result: json!({
                            "tool_name": "GetFileDiff",
                    "catalog_generation": 42,
                        }),
                    result_for_assistant: None,
                    is_error: false,
                    duration_ms: Some(1),
                    image_attachments: None,
                }),
            ],
            &[
                "WebFetch".to_string(),
                "GetFileDiff".to_string(),
                "Worktree".to_string(),
            ],
        );

        assert_eq!(
            loaded_specs,
            vec![loaded_spec("WebFetch"), loaded_spec("Worktree")]
        );
    }

    #[test]
    fn product_deferred_loaded_spec_state_preserves_message_derived_lifecycle() {
        let state = ProductLoadedDeferredToolSpecs::from_messages(
            &[Message::tool_result(ToolResult {
                tool_id: "tool-1".to_string(),
                tool_name: "GetToolSpec".to_string(),
                effective_tool_name: None,
                result: json!({
                    "tool_name": "Worktree",
                "catalog_generation": 42,
                }),
                result_for_assistant: None,
                is_error: false,
                duration_ms: Some(1),
                image_attachments: None,
            })],
            &["Worktree".to_string(), "WebFetch".to_string()],
        );

        assert!(state.is_loaded("Worktree"));
        assert!(!state.is_loaded("WebFetch"));
        assert_eq!(state.into_loaded_specs(), vec![loaded_spec("Worktree")]);
    }

    #[test]
    fn product_loaded_spec_state_collects_ptc_run_code_receipts() {
        let run_code_result = Message::tool_result(ToolResult {
            tool_id: "run-code-1".to_string(),
            tool_name: "RunCode".to_string(),
            effective_tool_name: None,
            result: json!({
                "value": {"ok": true},
                "__ptc_loaded_deferred_tool_specs": [{
                    "tool_name": "mcp__threejs__show_threejs_scene",
                    "catalog_generation": 42,
                }],
            }),
            result_for_assistant: Some("{\"ok\":true}".to_string()),
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });

        let loaded = collect_product_loaded_deferred_tool_specs(
            &[run_code_result.clone()],
            &["mcp__threejs__show_threejs_scene".to_string()],
        );

        assert_eq!(
            loaded,
            vec![loaded_spec("mcp__threejs__show_threejs_scene")]
        );

        let native_result = Message::tool_result(ToolResult {
            tool_id: "native-spec-1".to_string(),
            tool_name: "GetToolSpec".to_string(),
            effective_tool_name: None,
            result: json!({
                "tool_name": "mcp__threejs__show_threejs_scene",
                "catalog_generation": 43,
            }),
            result_for_assistant: None,
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });
        // Native and PTC receipts must retain message order when refreshing
        // the same tool's catalog generation.
        for (messages, expected_generation) in [
            (vec![run_code_result.clone(), native_result.clone()], 43),
            (vec![native_result, run_code_result], 42),
        ] {
            let loaded = collect_product_loaded_deferred_tool_specs(
                &messages,
                &["mcp__threejs__show_threejs_scene".to_string()],
            );
            assert_eq!(loaded.len(), 1);
            assert_eq!(loaded[0].catalog_generation, expected_generation);
        }
    }
}
