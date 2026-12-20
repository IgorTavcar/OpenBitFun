//! Local workspace access, permissions and session persistence.
pub mod bounded_fs;
pub mod exclusive_file_lease;
mod file_lock;
pub mod json_store;
pub mod permission_store;
pub mod persistence;
pub mod session;
pub mod session_usage;
pub mod storage_cleanup;
pub mod storage_error;
pub mod token_usage;
pub mod workspace_identity;
pub mod workspace_reader;
pub use obf_agent_core::types::product_identity;

#[cfg(test)]
#[path = "tests/exclusive_file_lease_contracts.rs"]
mod exclusive_file_lease_contracts;
#[cfg(test)]
#[path = "tests/permission_store_contracts.rs"]
mod permission_store_contracts;
#[cfg(test)]
#[path = "tests/session_contracts.rs"]
mod session_contracts;
#[cfg(test)]
#[path = "tests/session_usage_contracts.rs"]
mod session_usage_contracts;
#[cfg(test)]
#[path = "tests/session_write_lock_contracts.rs"]
mod session_write_lock_contracts;
#[cfg(test)]
#[path = "tests/storage_owner_contracts.rs"]
mod storage_owner_contracts;
