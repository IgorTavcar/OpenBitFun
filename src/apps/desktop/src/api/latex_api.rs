pub use openbitfun_core::agentic::workspace_latex::{
    self, CompileWorkspaceLatexRequest, CompileWorkspaceLatexResponse,
};

// @backend-command
pub async fn compile_workspace_latex(
    request: CompileWorkspaceLatexRequest,
) -> Result<CompileWorkspaceLatexResponse, String> {
    workspace_latex::compile_workspace_latex(request).await
}
