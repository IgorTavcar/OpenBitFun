//! Resolve the owner before running the workspace compiler.
use super::WorkspaceBinding;
use crate::service::remote_ssh::workspace_state::ensure_saved_connection_services;
pub use openbitfun_services_integrations::remote_ssh::latex::{
    self, CompileWorkspaceLatexRequest, CompileWorkspaceLatexResponse,
};

pub async fn compile_workspace_latex(
    request: CompileWorkspaceLatexRequest,
) -> Result<CompileWorkspaceLatexResponse, String> {
    let workspace = WorkspaceBinding::resolve(&request.workspace_id)
        .await
        .map_err(|error| error.to_string())?;
    let remote = if workspace.is_remote() {
        let connection_id = workspace
            .connection_id()
            .ok_or("Remote workspace is disconnected.")?;
        let manager = ensure_saved_connection_services()
            .await?
            .get_ssh_manager()
            .await
            .ok_or("Remote workspace is disconnected.")?;
        Some((manager, connection_id))
    } else {
        None
    };
    latex::compile(workspace.root_path(), remote, request).await
}
