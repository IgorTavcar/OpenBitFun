//! Portable contracts for persisted thread-goal tool handlers.

use crate::engine::thread_goal::goal_tool_response;
use obf_agent_core::ports::{ThreadGoal, ThreadGoalStatus};
use serde::Deserialize;
use serde_json::Value;
use std::fmt;

pub const GET_GOAL_TOOL_NAME: &str = "get_goal";
pub const CREATE_GOAL_TOOL_NAME: &str = "create_goal";
pub const UPDATE_GOAL_TOOL_NAME: &str = "update_goal";
pub const THREAD_GOAL_TOOL_NAMES: [&str; 3] = [
    GET_GOAL_TOOL_NAME,
    CREATE_GOAL_TOOL_NAME,
    UPDATE_GOAL_TOOL_NAME,
];

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct CreateGoalArgs {
    pub objective: String,
    pub token_budget: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct UpdateGoalArgs {
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoalToolResult {
    pub data: Value,
    pub result_for_assistant: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadGoalToolError(String);

impl ThreadGoalToolError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for ThreadGoalToolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ThreadGoalToolError {}

pub fn parse_create_goal_args(input: Value) -> Result<CreateGoalArgs, ThreadGoalToolError> {
    serde_json::from_value(input).map_err(|error| {
        ThreadGoalToolError::validation(format!("invalid create_goal args: {error}"))
    })
}

pub fn parse_update_goal_args(input: Value) -> Result<UpdateGoalArgs, ThreadGoalToolError> {
    serde_json::from_value(input).map_err(|error| {
        ThreadGoalToolError::validation(format!("invalid update_goal args: {error}"))
    })
}

pub fn parse_update_goal_status(raw: &str) -> Result<ThreadGoalStatus, ThreadGoalToolError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "complete" => Ok(ThreadGoalStatus::Complete),
        "blocked" => Ok(ThreadGoalStatus::Blocked),
        other => Err(ThreadGoalToolError::validation(format!(
            "update_goal status must be complete or blocked, got {other}"
        ))),
    }
}

pub fn build_goal_tool_result(
    goal: Option<ThreadGoal>,
    include_completion_report: bool,
) -> Result<GoalToolResult, ThreadGoalToolError> {
    let response = goal_tool_response(goal, include_completion_report);
    let data = serde_json::to_value(&response).map_err(|error| {
        ThreadGoalToolError::validation(format!("failed to serialize goal tool result: {error}"))
    })?;
    let result_for_assistant = match &response.goal {
        Some(goal) => {
            let status = data
                .pointer("/goal/status")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            let mut lines = vec![
                format!("Thread goal status: {status}"),
                format!("Objective: {}", goal.objective),
            ];
            if let Some(budget) = goal.token_budget {
                let remaining = response.remaining_tokens.unwrap_or(0);
                lines.push(format!(
                    "Token budget: {} used / {} total ({} remaining)",
                    goal.tokens_used, budget, remaining
                ));
            } else if goal.tokens_used > 0 {
                lines.push(format!("Tokens used: {}", goal.tokens_used));
            }
            if goal.time_used_seconds > 0 {
                lines.push(format!("Elapsed seconds: {}", goal.time_used_seconds));
            }
            if let Some(report) = &response.completion_budget_report {
                lines.push(report.clone());
            }
            lines.join("\n")
        }
        None => "No thread goal is set.".to_string(),
    };
    Ok(GoalToolResult {
        data,
        result_for_assistant,
    })
}
