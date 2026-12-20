//! Core service owner crate.
//!
//! This crate owns platform-agnostic service building blocks that can be
//! tested without compiling the full OpenBitFun product runtime.

#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/bounded_fs.rs"]
pub mod bounded_fs;
#[cfg(feature = "coordination-store")]
pub mod coordination_persistence;
#[cfg(feature = "credential-vault")]
pub mod credential_vault;
#[cfg(feature = "diagnostics")]
pub mod diagnostics;
#[cfg(feature = "diff")]
pub mod diff;
pub mod dispatch_contract;
#[cfg(feature = "dispatch-workspace")]
pub mod dispatch_workspace;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::exclusive_file_lease;
#[cfg(all(
    not(feature = "local-storage"),
    any(feature = "runtime-ownership", feature = "resource-capacity")
))]
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/exclusive_file_lease.rs"]
pub mod exclusive_file_lease;
#[cfg(any(
    feature = "runtime-ownership",
    all(not(feature = "local-storage"), feature = "resource-capacity")
))]
pub(crate) mod file_lock;
#[cfg(feature = "file-text-encoding")]
pub mod file_text_encoding;
#[cfg(any(feature = "filesystem", feature = "workspace-transfer"))]
pub mod file_write_lock;
#[cfg(feature = "filesystem")]
pub mod filesystem;
#[cfg(any(feature = "markdown", feature = "workspace-instructions"))]
pub mod instruction_scope;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::json_store;
#[cfg(all(not(feature = "local-storage"), feature = "json-io"))]
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/json_store.rs"]
pub mod json_store;
pub mod jsonc;
pub mod local_instructions;
#[cfg(feature = "workspace-runtime")]
pub mod local_runtime_ports;
#[cfg(feature = "process-runtime")]
pub mod managed_runtime;
#[cfg(feature = "markdown")]
pub mod markdown;
#[cfg(feature = "memory-store")]
pub mod memory_store;
#[cfg(feature = "offline-renderer")]
pub mod offline_renderer;
#[cfg(feature = "permission")]
pub use obf_agent_runtime::host::storage::permission_store;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::persistence;
#[cfg(feature = "pet-packages")]
pub mod pet_packages;
#[cfg(feature = "process-runtime")]
pub mod process_manager;
#[cfg(feature = "process-runtime")]
pub mod process_tree;
#[cfg(feature = "resource-capacity")]
pub mod resource_capacity;
#[cfg(feature = "routing-state")]
pub mod routing_state;
#[cfg(feature = "session-event-format")]
pub mod session_projection_format;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::storage_error;
#[cfg(not(feature = "local-storage"))]
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/storage_error.rs"]
pub mod storage_error;
#[cfg(feature = "workspace-icons")]
pub mod workspace_icon_assets;
#[cfg(feature = "workspace-persistence")]
pub mod workspace_persistence;
#[cfg(feature = "workspace-persistence")]
pub mod workspace_records;
#[cfg(any(
    feature = "filesystem",
    feature = "local-storage",
    feature = "product-identity"
))]
pub use openbitfun_core_types::product_identity;
#[cfg(feature = "runtime-ownership")]
pub mod runtime_ownership;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::session;
#[cfg(feature = "session-recovery")]
pub mod session_recovery;
#[cfg(feature = "session-search")]
pub mod session_search;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::session_usage;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::storage_cleanup;
#[cfg(feature = "process-runtime")]
pub mod system;
#[cfg(feature = "system-proxy")]
pub mod system_proxy;
#[cfg(feature = "tls-provider")]
pub mod tls_provider;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::token_usage;
#[cfg(feature = "workspace-runtime")]
pub mod workspace;
#[cfg(feature = "local-storage")]
pub use obf_agent_runtime::host::storage::workspace_identity;
#[cfg(all(not(feature = "local-storage"), feature = "workspace-identity"))]
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/workspace_identity.rs"]
pub mod workspace_identity;
#[cfg(feature = "workspace-instructions")]
pub mod workspace_instructions;
#[cfg(feature = "workspace-reader")]
#[path = "../../../../../third_party/agent-sdk/src/crates/runtime/src/local/workspace_reader.rs"]
pub mod workspace_reader;
pub mod workspace_text;
#[cfg(feature = "workspace-transfer")]
pub mod workspace_transfer;

#[cfg(feature = "asar")]
pub mod asar;

#[cfg(all(feature = "installed-apps", target_os = "windows"))]
pub mod installed_apps;

#[cfg(all(feature = "installed-apps", target_os = "windows"))]
pub mod installation_scope;

#[cfg(all(
    not(feature = "local-storage"),
    any(feature = "runtime-ownership", feature = "resource-capacity")
))]
mod local {
    pub(crate) use crate::file_lock;
}
