use crate::workspace_search::{
    ContentSearchRequest, ContentSearchResult, GlobSearchRequest, GlobSearchResult,
    IndexTaskHandle, WorkspaceIndexStatus,
};

fn unsupported() -> String {
    "Flashgrep is not supported for remote workspaces".to_string()
}

/// Indexed search requires a workspace on the runtime host. Remote content
/// and file-name search use the workspace transport independently.
#[derive(Clone)]
pub struct RemoteWorkspaceSearchService;

impl RemoteWorkspaceSearchService {
    pub async fn get_index_status(&self, _root_path: &str) -> Result<WorkspaceIndexStatus, String> {
        Err(unsupported())
    }

    pub async fn build_index(&self, _root_path: &str) -> Result<IndexTaskHandle, String> {
        Err(unsupported())
    }

    pub async fn rebuild_index(&self, _root_path: &str) -> Result<IndexTaskHandle, String> {
        Err(unsupported())
    }

    pub async fn search_content(
        &self,
        _request: ContentSearchRequest,
    ) -> Result<ContentSearchResult, String> {
        Err(unsupported())
    }

    pub async fn glob(&self, _request: GlobSearchRequest) -> Result<GlobSearchResult, String> {
        Err(unsupported())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_flashgrep_operations_report_unsupported() {
        let service = RemoteWorkspaceSearchService;

        let error = service
            .get_index_status("/home/example/project")
            .await
            .expect_err("remote Flashgrep must be gated before provider IO");

        assert!(error.contains("Flashgrep is not supported for remote workspaces"));
        assert_eq!(
            service.build_index("/remote/repo").await.unwrap_err(),
            error
        );
        assert_eq!(
            service.rebuild_index("/remote/repo").await.unwrap_err(),
            error
        );
        assert_eq!(
            service
                .glob(GlobSearchRequest {
                    repo_root: "/remote/repo".into(),
                    search_path: None,
                    pattern: "**/*".into(),
                    limit: 10,
                })
                .await
                .unwrap_err(),
            error
        );
        assert_eq!(
            service
                .search_content(ContentSearchRequest {
                    repo_root: "/remote/repo".into(),
                    search_path: None,
                    pattern: "needle".into(),
                    output_mode: crate::workspace_search::ContentSearchOutputMode::Content,
                    case_sensitive: false,
                    use_regex: false,
                    whole_word: false,
                    multiline: false,
                    max_results: None,
                    globs: vec![],
                    file_types: vec![],
                    exclude_file_types: vec![],
                })
                .await
                .unwrap_err(),
            error
        );
    }
}
