use crate::ports::PortResult;
use crate::types::product_search::{SessionContentSearchRequest, SessionContentSearchResponse};
use async_trait::async_trait;

/// Host-neutral entry point for searching authoritative persisted session content.
#[async_trait]
pub trait ProductSearchPort: Send + Sync {
    async fn search_session_content(
        &self,
        request: SessionContentSearchRequest,
    ) -> PortResult<SessionContentSearchResponse>;
}
