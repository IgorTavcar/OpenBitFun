//! Product feature facade for the embedded agent SDK.
//! Lightweight consumers compile individual SDK modules under their historical feature gates.

// SDK leaf modules refer to their siblings through crate::engine.
#[cfg(not(feature = "agent-runtime"))]
extern crate self as engine;

#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/account_routing.rs"]
#[cfg(all(not(feature = "agent-runtime"), feature = "account-routing"))]
pub mod account_routing;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::account_routing;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::agents;
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/channel_routing.rs"]
#[cfg(all(not(feature = "agent-runtime"), feature = "account-routing"))]
pub mod channel_routing;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::channel_routing;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::checkpoint;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::compression_prefetch;
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/custom_agent.rs"]
#[cfg(all(not(feature = "agent-runtime"), feature = "definition-contracts"))]
pub mod custom_agent;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::custom_agent;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::custom_subagent;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::deep_review;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::dialog_turn;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::event_bus;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::event_queue;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::event_router;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::event_source;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::events;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::evidence_ledger;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::message;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::model_pool;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::model_round;
#[cfg(all(not(feature = "agent-runtime"), feature = "native-hook-settings"))]
pub mod native_hooks;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::native_hooks;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::permission;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::post_call_hooks;
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/prompt.rs"]
#[cfg(all(not(feature = "agent-runtime"), feature = "definition-contracts"))]
pub mod prompt;
#[cfg(feature = "agent-runtime")]
pub mod runtime;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::prompt;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::prompt_cache;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::prompt_markup;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::prompt_suggestion;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::remote_file_delivery;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::review_read_receipt;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::router_context;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::router_summary_queue;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::scheduled_job;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::scheduler;
#[cfg(feature = "agent-runtime")]
pub mod sdk;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::session;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::session_control;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::session_state;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::session_state_manager;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::side_question;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::skill_agent_snapshot;
#[cfg(all(not(feature = "agent-runtime"), feature = "definition-contracts"))]
pub mod skills;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::skills;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::subagent_task;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::thread_goal;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::thread_goal_tools;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::turn_cancellation;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::turn_execution;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::user_questions;

#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/structured_output.rs"]
#[cfg(all(not(feature = "agent-runtime"), feature = "structured-output"))]
pub mod structured_output;
#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::host::structured_output;

#[cfg(feature = "agent-runtime")]
pub use obf_agent_runtime::drive_turn_rounds;
