mod bootstrap_impl;
mod project_gitignore;

pub(crate) use bootstrap_impl::initialize_workspace_persona_files;
pub use bootstrap_impl::reset_workspace_persona_files_to_default;
#[cfg(feature = "agent-runtime")]
pub(crate) use bootstrap_impl::{
    build_workspace_persona_prompt, ensure_workspace_persona_files_for_prompt,
    is_workspace_bootstrap_pending,
};
pub(crate) use project_gitignore::ensure_project_gitignore;
