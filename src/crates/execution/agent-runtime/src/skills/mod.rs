//! Provider-neutral skill contracts and runtime decisions.
//!
//! This module owns skill DTOs, built-in catalog facts, mode default policy,
//! override resolution, markdown parsing, and assistant-visible payload
//! rendering. Product hosts still own filesystem/config IO and registry
//! scanning.

mod hooks;
#[path = "../../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/skills/roots.rs"]
mod roots;
pub use hooks::SkillHooks;
#[path = "../../../../../../third_party/agent-sdk/src/crates/runtime/src/engine/skills/types.rs"]
mod types;

pub use roots::{
    normalize_local_skill_dir_name, normalize_remote_skill_dir_name,
    resolve_user_config_skill_root, SkillRootSpec, OPENBITFUN_SKILL_SOURCE_ID,
    OPENBITFUN_SKILL_SOURCE_LABEL, OPENBITFUN_SYSTEM_SKILL_DIR, OPENBITFUN_SYSTEM_SKILL_SLOT,
    OPENBITFUN_USER_SKILL_SLOT, PROJECT_SKILL_KEY_PREFIX, PROJECT_SKILL_ROOTS,
    USER_CONFIG_SKILL_ROOTS, USER_HOME_SKILL_ROOTS, USER_SKILL_KEY_PREFIX,
};
pub use types::{
    render_loaded_skill_for_assistant, ModeSkillInfo, ModeSkillStateReason, SkillData,
    SkillImportOrigin, SkillInfo, SkillLocation, SkillParseError, SkillScanDiagnostic,
    SkillScanReport,
};
