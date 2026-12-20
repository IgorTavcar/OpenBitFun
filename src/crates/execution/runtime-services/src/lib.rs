//! Product-facing names for the embedded SDK service registry.

#[cfg(feature = "test-support")]
pub use obf_agent_runtime::host::services::test_support;
pub use obf_agent_runtime::host::services::{
    backend_events, CapabilityAvailability, RuntimeServiceMarkerPort, RuntimeServices,
    RuntimeServicesBuilder, RuntimeServicesError, RuntimeServicesProvider, RuntimeServicesRegistry,
};
