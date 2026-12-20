//! Agent runtime owner contracts.
//!
//! This crate owns runtime decisions that can be built and tested without
//! depending on `openbitfun-core` concrete session or scheduler lifecycle.

pub mod account_routing;
pub mod agents;
pub mod channel_routing;
pub mod checkpoint;
pub mod compression_prefetch;
pub mod custom_agent;
pub mod custom_subagent;
pub mod deep_review;
pub mod dialog_turn;
pub mod event_bus;
pub mod event_queue;
pub mod event_router;
pub mod event_source;
pub mod events;
pub mod evidence_ledger;
pub mod message;
pub mod model_pool;
pub mod model_round;
pub mod native_hooks;
pub mod permission;
pub mod post_call_hooks;
pub mod prompt;
pub mod prompt_cache;
pub mod prompt_markup;
pub mod prompt_suggestion;
pub mod remote_file_delivery;
pub mod review_read_receipt;
pub mod router_context;
pub mod router_summary_queue;
pub(crate) mod runtime;
pub mod scheduled_job;
pub mod scheduler;
pub(crate) mod sdk;
pub mod session;
pub mod session_control;
pub mod session_state;
pub mod session_state_manager;
pub mod side_question;
pub mod skill_agent_snapshot;
pub mod skills;
pub mod subagent_task;
pub mod thread_goal;
pub mod thread_goal_tools;
pub mod turn_cancellation;
pub mod turn_execution;
pub mod user_questions;

pub mod structured_output;

#[cfg(test)]
#[path = "tests/agent_definition_contracts.rs"]
mod agent_definition_contracts;
#[cfg(test)]
#[path = "tests/agent_interaction_contracts.rs"]
mod agent_interaction_contracts;
#[cfg(test)]
#[path = "tests/agent_long_horizon_contracts.rs"]
mod agent_long_horizon_contracts;
#[cfg(test)]
#[path = "tests/agent_session_contracts.rs"]
mod agent_session_contracts;
#[cfg(test)]
#[path = "tests/native_hook_execution_contracts.rs"]
mod native_hook_execution_contracts;
#[cfg(test)]
#[path = "tests/native_hook_settings_contracts.rs"]
mod native_hook_settings_contracts;
