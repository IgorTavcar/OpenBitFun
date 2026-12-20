/// Product-side extension for the negotiated workspace icon capability.
#[async_trait::async_trait]
pub trait RemoteWorkspaceIconHost: Send + Sync {
    fn supports_workspace_icons(&self) -> bool {
        false
    }
    async fn workspace_icon(
        &self,
        _workspace_id: &str,
    ) -> Result<openbitfun_core_types::workspace_icon::WorkspaceIconSnapshot, String> {
        Err("This host does not support workspace icons".into())
    }
}
