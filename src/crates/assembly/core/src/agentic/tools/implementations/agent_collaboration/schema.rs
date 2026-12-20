use super::*;

impl AgentExecutionTool {
    pub(super) fn base_schema_properties() -> Map<String, Value> {
        let mut properties = Map::new();
        properties.insert(
            "prompt".to_string(),
            json!({
                "type": "string",
                "description": "The prompt to be sent to the agent. Keep it scoped and concise."
            }),
        );
        properties.insert(
            "subagent_type".to_string(),
            json!({
                "type": "string",
                "description": "Top-level agent type for a new subagent."
            }),
        );
        properties.insert(
            "model_id".to_string(),
            json!({
                "type": "string",
                "description": "Optional model ID for action='spawn' and action='send_input'. Can be 'inherit', 'primary', 'fast', or a configured model ID."
            }),
        );
        properties
    }

    pub(super) fn regular_input_schema() -> Value {
        let mut properties = Self::base_schema_properties();
        properties.insert(
            "action".to_string(),
            json!({
                "type": "string",
                "enum": ["spawn", "send_input", "cancel"],
                "description": "The action to perform."
            }),
        );
        if let Some(subagent_type) = properties.get_mut("subagent_type") {
            subagent_type["description"] =
                json!("Optional for action='spawn'. Do not provide with fork_context=true.");
        }
        properties.insert(
            "fork_context".to_string(),
            json!({
                "type": "boolean",
                "default": false,
                "description": "Optional for action='spawn'. Defaults to false. When true, do not provide subagent_type."
            }),
        );
        properties.insert(
            "agent_id".to_string(),
            json!({
                "type": "string",
                "description": "For action='spawn', Choose a meaningful unique ID matching [a-z][a-z0-9_-]{0,31}. For action='send_input' and action='cancel', use the ID chosen when the agent was spawned."
            }),
        );
        properties.insert(
            "run_in_background".to_string(),
            json!({
                "type": "boolean",
                "description": "Optional for action='spawn' and action='send_input'. Defaults to false."
            }),
        );
        json!({
            "type": "object",
            "properties": properties,
            "required": [
                "action",
                "agent_id"
            ],
            "additionalProperties": false
        })
    }

    pub(super) fn render_description(&self, allow_model_override: bool) -> String {
        let send_model_hint = if allow_model_override {
            r#" Optionally provide `model_id` to switch the subagent model for this and later turns."#
        } else {
            r#""#
        };
        let prompt_model_field = if allow_model_override {
            r#", or `model_id`"#
        } else {
            r#""#
        };
        let model_guidance = if allow_model_override {
            r#"`model_id` usage:
- Set it only when the user requests a particular model.
- Omit it to use the subagent's configured model, which may differ from your model.
- Special values: `inherit` explicitly uses the same model as yours; `primary` and `fast` use the user's configured model slots.
- For a configured model, call ListModels first and use its returned `model_id`.

"#
        } else {
            r#""#
        };
        let continue_example = if allow_model_override {
            r#"- Continue an existing subagent with a specific model: `{ "action": "send_input", "agent_id": "parser-review", "model_id": "fast", "prompt": "Continue from your prior parser review and focus on the error recovery paths." }`"#
        } else {
            r#"- Continue an existing subagent: `{ "action": "send_input", "agent_id": "parser-review", "prompt": "Continue from your prior parser review and focus on the error recovery paths." }`"#
        };
        format!(
            r#"Run or manage a subagent that handles complex, multi-step tasks autonomously.

When to use:
- Delegate when a specialized subagent or separate context is likely to improve coverage, independence, or parallelism.
- Use direct tools instead for focused lookups, known paths, single symbols, or code that can be inspected with a few reads or searches.

Supported actions:
- `spawn`: create and run a new subagent. Choose a meaningful unique `agent_id`.
- `send_input`: continue an existing subagent. Provide its `agent_id` and a `prompt`.{send_model_hint}
- `cancel`: cancel a background subagent. Provide `agent_id`.

Two modes for action='spawn':
The two modes are mutually exclusive: do not provide `subagent_type` when `fork_context=true`.
1. With an explicit `subagent_type` (default)
  - Provide `agent_id`, `subagent_type`, and `prompt`.
  - The <available_agents> section lists the allowed agent types and their capabilities. Pass the exact `type` value from that catalog as `subagent_type`.
  - In this mode, the subagent does not share your context. Include all necessary background information in the prompt.
2. By forking the current context
  - Set `fork_context=true`, and provide `agent_id` and `prompt`. Do not provide `subagent_type`.
  - In this mode, the subagent inherits the full conversation history up to this point — all prior user messages, assistant responses, and tool results. You do not need to repeat information already covered in the conversation.

`prompt` writing guidelines:
- Do not put `action`, `subagent_type`, `agent_id`{prompt_model_field} inside the prompt string.
- Keep it under 180 lines / 16KB. For large delegations, split the work into multiple AgentSpawn calls with clear ownership.
- Pass file paths, symbols, constraints, and exact questions instead of pasting large file contents.
- Clearly tell the agent whether you expect code changes or research only (searches, file reads, web fetches, etc.), because it does not know the user's intent unless you state it.

`run_in_background` usage:
- false: Wait for the agent to finish and return its result to you.
- true: Run the agent in the background without blocking you. The response includes a `bg_task_id`; use AgentWait when you need the results.

{model_guidance}Usage notes:
- Provide a clear prompt for `spawn` and `send_input` so the agent can work autonomously and return the information you need.
- The subagent inherits your workspace. If the subagent should inspect or operate on a path outside the current workspace, say that target path and scope clearly in the prompt.
- Launch independent agents concurrently when that improves coverage or latency or when the user explicitly requests it (in parallel or via `Promise.all` in `RunCode`).
- When launching multiple non-read-only subagents in parallel, assign non-overlapping scopes and outputs so their file edits, commands, or external side effects do not conflict.
- Treat subagent outputs as useful evidence, but verify details yourself before making edits or final claims that depend on exact code.
- If an agent description mentions proactive use, consider it when relevant and use your judgment.

Examples (assume "example-reviewer" is present in the agent listing):
<examples>
- Start a new specialized subagent: `{{ "action": "spawn", "agent_id": "parser-review", "subagent_type": "example-reviewer", "prompt": "Inspect the parser flow in src/parser.rs and report risks, key functions, and any missing tests." }}`
- Start by forking the current context: `{{ "action": "spawn", "agent_id": "migration-impact", "fork_context": true, "prompt": "Using the current context, check whether the migration affects config loading. Stay read-only and report the answer with file references." }}`
{continue_example}
- Cancel a background subagent: `{{ "action": "cancel", "agent_id": "parser-review" }}`
</examples>
"#
        )
    }
}

impl AgentSpawnTool {
    pub(super) fn agent_spawn_input_schema() -> Value {
        json!({
            "type": "object",
            "x-property-order": ["agent_id", "agent_type", "prompt", "model_id"],
            "properties": {
                "agent_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_-]{0,31}$",
                    "description": "Unique lowercase ID matching `[a-z][a-z0-9_-]{0,31}`."
                },
                "agent_type": {
                    "type": "string",
                    "description": "Exact `type` from `<available_agents>`."
                },
                "prompt": {
                    "type": "string",
                    "description": "Self-contained objective, scope, constraints, and expected result."
                },
                "model_id": {
                    "type": "string",
                    "description": "Optional: `inherit`, `primary`, `fast`, or a configured model ID (via `ListModels` when available)."
                }
            },
            "required": ["agent_id", "agent_type", "prompt"],
            "additionalProperties": false
        })
    }

    pub(super) fn render_agent_spawn_description(&self, allow_model_override: bool) -> String {
        let model_guidance = if allow_model_override {
            "\n- `model_id`: set only if the user requested a specific model (`inherit`/`primary`/`fast`, or a configured model ID via `ListModels` when available); omit for the agent's default."
        } else {
            ""
        };
        format!(
            r#"Launch a new background agent sharing your workspace.
- Pick a unique `agent_id` (`[a-z][a-z0-9_-]{{0,31}}`).
- Set the exact `agent_type` from `<available_agents>` and make `prompt` self-contained (under 180 lines / 16KB): objective, scope, paths/symbols, edit vs read-only expectation, and desired output.
- Give parallel writers non-overlapping file scopes.{model_guidance}
- Returns `bg_task_id`. Collect results with `AgentWait`, send follow-ups with `AgentSendInput` (`agent_id`), and stop/remove with `AgentControl`."#
        )
    }
}

impl AgentForkTool {
    pub(super) fn agent_fork_input_schema() -> Value {
        let mut schema = AgentSpawnTool::agent_spawn_input_schema();
        schema["x-property-order"] = json!(["agent_id", "prompt", "model_id"]);
        let props = schema["properties"].as_object_mut().unwrap();
        props.remove("agent_type");
        schema["required"] = json!(["agent_id", "prompt"]);
        schema["properties"]["prompt"]["description"] = json!(
            "Objective, scope, constraints, and expected result (may reference inherited context)."
        );
        schema
    }

    pub(super) fn render_agent_fork_description(&self, allow_model_override: bool) -> String {
        let model_guidance = if allow_model_override {
            "\n- `model_id`: set only if explicitly requested (`inherit`/`primary`/`fast`, or a `ListModels` ID)."
        } else {
            ""
        };
        format!(
            r#"Launch a background agent forked with a copy of this conversation's context (runs independently after launch; later messages are not shared).
- Choose a unique `agent_id` (`[a-z][a-z0-9_-]{{0,31}}`) and state the fork's objective, scope, and expected output in `prompt` without repeating prior conversation. Give parallel writers non-overlapping scopes.{model_guidance}
- Returns `bg_task_id` for `AgentWait`; use `AgentSendInput` / `AgentControl` with `agent_id`."#
        )
    }
}

impl AgentSendInputTool {
    pub(super) fn agent_send_input_schema() -> Value {
        json!({
            "type": "object",
            "x-property-order": ["agent_id", "prompt", "model_id"],
            "properties": {
                "agent_id": {
                    "type": "string",
                    "description": "The agent ID chosen when the agent was launched."
                },
                "prompt": {
                    "type": "string",
                    "description": "The next instruction for the agent. It may build on the agent's prior conversation."
                },
                "model_id": {
                    "type": "string",
                    "description": "Optional model selection for this and later turns. Can be 'inherit', 'primary', 'fast', or a configured model ID."
                }
            },
            "required": ["agent_id", "prompt"],
            "additionalProperties": false
        })
    }

    pub(super) fn render_agent_send_input_description(&self, allow_model_override: bool) -> String {
        let model_guidance = if allow_model_override {
            "\n- `model_id`: set only if explicitly requested (`inherit`/`primary`/`fast`, or a configured model ID via `ListModels` when available)."
        } else {
            ""
        };
        format!(
            r#"Send a new instruction to an existing agent. Starts a background turn and returns immediately with a new `bg_task_id` for `AgentWait`.
- Use the `agent_id` chosen at launch; the agent retains its prior conversation, so `prompt` can refer to earlier findings and state the next objective.{model_guidance}"#
        )
    }
}
