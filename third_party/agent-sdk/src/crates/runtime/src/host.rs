//! Port-backed agents for hosts that provide their own model routing, tools and execution services.
//! Most hosts start with [`AgentRuntimeBuilder`] and [`AgentSubmissionPort`].
//! The lower-level host modules expose the preview scheduler, policy and persistence interfaces.

pub use crate::engine::sdk::*;
pub use crate::engine::{
    account_routing, agents, channel_routing, checkpoint, compression_prefetch, custom_agent,
    custom_subagent, deep_review, dialog_turn, event_bus, event_queue, event_router, event_source,
    events, evidence_ledger, message, model_pool, model_round, native_hooks, permission,
    post_call_hooks, prompt, prompt_cache, prompt_markup, prompt_suggestion, remote_file_delivery,
    review_read_receipt, router_context, router_summary_queue, scheduled_job, scheduler, session,
    session_control, session_state, session_state_manager, side_question, skill_agent_snapshot,
    skills, structured_output, subagent_task, thread_goal, thread_goal_tools, turn_cancellation,
    turn_execution, user_questions,
};

/// Service registration and runtime event delivery.
pub mod services {
    pub use crate::services::*;
}

/// Tool registry, admission and batch execution for host-supplied tools.
pub mod tools {
    pub use crate::tool_contracts::*;
    pub mod pipeline {
        pub use crate::pipeline::*;
    }
    pub mod read_file {
        pub use crate::read_file::*;
    }
}

/// Local session records, workspace readers and writer locks used by native hosts.
pub mod storage {
    pub use crate::local::*;
    pub use crate::{permissions, records, recovery};
}

/// Translate a provider stream into ordered runtime events.
pub mod stream {
    pub use crate::stream::*;
}
